// js/recorder.js
//
// Browser-based class recorder used on the teacher "Live Classes" page.
//
// How it works
//   1. The teacher shares the browser TAB that has the live class open (with
//      "share tab audio" ticked). We also take their microphone and mix both
//      audio sources into one track.
//   2. The video is recorded in short parts (5 minutes by default). Each part
//      is a complete, separately playable .webm file.
//   3. Every part is uploaded straight to private storage using a short-lived
//      link from the `recordings` Edge Function (see supabase/functions).
//   4. If the teacher stops sharing, the page is told (onShareLost) so it can
//      show "Recording stopped, please share again", and the gap is logged.
//
// Needs: a laptop/desktop Chromium browser (Chrome, Edge). Phones cannot
// capture a tab. Requires the shared Supabase client `sb` (supabaseClient.js).

(function () {
  'use strict';

  const FUNCTION_NAME = 'recordings';
  const DEFAULT_PART_MS = 5 * 60 * 1000;   // length of each uploaded part
  const VIDEO_BITS_PER_SECOND = 500000;    // ~220 MB per recorded hour
  const AUDIO_BITS_PER_SECOND = 64000;
  const MIN_PART_BYTES = 2000;             // ignore empty fragments

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function pickMimeType() {
    const candidates = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];
    for (const type of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(type)) return type;
    }
    return '';
  }

  class CKHRecorder {
    static supported() {
      return !!(navigator.mediaDevices &&
        navigator.mediaDevices.getDisplayMedia &&
        navigator.mediaDevices.getUserMedia &&
        window.MediaRecorder);
    }

    /**
     * @param {object}   opts
     * @param {object}   opts.sb            shared Supabase client
     * @param {string}   opts.classId       virtual_classes.id
     * @param {number}   [opts.maxMinutes]  auto-stop after this many minutes
     * @param {number}   [opts.partMs]      part length in milliseconds
     * @param {function} [opts.onStatus]    ({type, ...}) progress updates
     * @param {function} [opts.onShareLost] called when the share stops mid-class
     * @param {function} [opts.onEnded]     called when recording finishes by itself
     */
    constructor(opts) {
      this.sb = opts.sb;
      this.classId = String(opts.classId);
      this.maxMs = (opts.maxMinutes || 90) * 60 * 1000;
      this.partMs = opts.partMs || DEFAULT_PART_MS;
      this.onStatus = opts.onStatus || function () {};
      this.onShareLost = opts.onShareLost || function () {};
      this.onEnded = opts.onEnded || function () {};

      this.recordingId = null;
      this.partIndex = 0;
      this.running = false;      // actively recording right now
      this.finished = false;     // stop() has been called
      this.startedAt = 0;
      this.uploaded = 0;
      this.failed = 0;

      this.mime = pickMimeType();
      this.current = null;
      this._partTimer = null;
      this._deadline = null;
      this._queue = Promise.resolve();
      this._token = '';
      this._display = null;
      this._mic = null;
      this._audioCtx = null;
      this._stream = null;
    }

    get elapsedSeconds() {
      return this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0;
    }

    // ---------------------------------------------------------------- API ---

    async start() {
      if (!CKHRecorder.supported()) {
        throw new Error('This browser cannot record a class. Please use Chrome or Edge on a laptop or desktop.');
      }
      await this._acquire();
      try {
        const begin = await this._call('begin', { class_id: this.classId });
        this.recordingId = begin.recording_id;
        this.partIndex = begin.next_part_index || 0;
      } catch (err) {
        this._release();
        throw err;
      }
      this.startedAt = Date.now();
      this.running = true;
      this._startPart();
      this._deadline = setTimeout(() => { this.stop('ended'); }, this.maxMs);
      this.onStatus({ type: 'started' });
    }

    // Must be called from a click (the browser asks for the share again).
    async resume() {
      if (this.finished || this.running) return;
      await this._acquire();
      this.running = true;
      this._startPart();
      this._event('share_resumed');
      this.onStatus({ type: 'resumed' });
    }

    async stop(reason) {
      if (this.finished) return;
      this.finished = true;
      this.running = false;
      clearTimeout(this._partTimer);
      clearTimeout(this._deadline);

      const last = this.current;
      if (last && last.state !== 'inactive') {
        await new Promise((resolve) => {
          last.addEventListener('stop', resolve, { once: true });
          try { last.stop(); } catch (e) { resolve(); }
        });
      }
      this._release();
      await this._queue.catch(() => {});   // wait for the final uploads
      await this._event('ended', reason && reason !== 'ended' ? reason : null);
      this.onStatus({ type: 'stopped' });
      this.onEnded();
    }

    // Called by the page when the teacher closes the tab mid-recording.
    notifyPageClosed() {
      if (!this.recordingId || !this.running || !this._token) return;
      try {
        const base = (typeof SUPABASE_URL !== 'undefined') ? SUPABASE_URL : '';
        const key = (typeof SUPABASE_ANON_KEY !== 'undefined') ? SUPABASE_ANON_KEY : '';
        if (!base) return;
        fetch(`${base}/functions/v1/${FUNCTION_NAME}`, {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + this._token,
            'apikey': key,
          },
          body: JSON.stringify({ action: 'event', recording_id: this.recordingId, event: 'page_closed' }),
        });
      } catch (e) { /* page is closing; nothing more we can do */ }
    }

    // ------------------------------------------------------- capture setup ---

    async _acquire() {
      // 1. The class tab (video + its audio).
      let display;
      try {
        display = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: 15, width: { max: 1280 }, height: { max: 720 } },
          audio: true,
          selfBrowserSurface: 'exclude',   // hide this portal tab from the list
          surfaceSwitching: 'include',
          systemAudio: 'exclude',
        });
      } catch (err) {
        throw new Error('Sharing was cancelled. Click "Start recording" again and choose the class tab.');
      }

      const videoTrack = display.getVideoTracks()[0];
      const surface = videoTrack && videoTrack.getSettings ? videoTrack.getSettings().displaySurface : '';
      if (surface && surface !== 'browser') {
        display.getTracks().forEach((t) => t.stop());
        throw new Error('Please choose the "Chrome Tab" option and select the class tab (not a window or the whole screen).');
      }
      if (!display.getAudioTracks().length) {
        display.getTracks().forEach((t) => t.stop());
        throw new Error('The class sound was not shared. In the share box, tick "Also share tab audio" and try again.');
      }

      // 2. The teacher's microphone.
      let mic;
      try {
        mic = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
        });
      } catch (err) {
        display.getTracks().forEach((t) => t.stop());
        throw new Error('Microphone access is needed so your voice is recorded. Allow the microphone and try again.');
      }

      // 3. Mix class audio + microphone into one audio track.
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') { try { await audioCtx.resume(); } catch (e) {} }
      const destination = audioCtx.createMediaStreamDestination();
      audioCtx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(destination);
      audioCtx.createMediaStreamSource(mic).connect(destination);

      this._display = display;
      this._mic = mic;
      this._audioCtx = audioCtx;
      this._stream = new MediaStream([videoTrack, ...destination.stream.getAudioTracks()]);

      videoTrack.addEventListener('ended', () => this._handleShareEnded());
      mic.getAudioTracks().forEach((t) => t.addEventListener('ended', () => {
        if (this.running) { this._event('mic_lost'); this.onStatus({ type: 'mic_lost' }); }
      }));
    }

    _release() {
      [this._display, this._mic].forEach((s) => {
        if (s) s.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
      });
      if (this._audioCtx) { try { this._audioCtx.close(); } catch (e) {} }
      this._display = this._mic = this._audioCtx = this._stream = null;
    }

    _handleShareEnded() {
      if (!this.running || this.finished) return;
      this.running = false;
      clearTimeout(this._partTimer);
      const last = this.current;
      if (last && last.state !== 'inactive') { try { last.stop(); } catch (e) {} }  // flushes the last part
      this._release();
      this._event('share_stopped');
      this.onStatus({ type: 'share_lost' });
      this.onShareLost();
    }

    // ------------------------------------------------------------ recording ---

    _startPart() {
      const index = this.partIndex++;
      const chunks = [];
      const startedAt = Date.now();
      const options = { videoBitsPerSecond: VIDEO_BITS_PER_SECOND, audioBitsPerSecond: AUDIO_BITS_PER_SECOND };
      if (this.mime) options.mimeType = this.mime;

      const recorder = new MediaRecorder(this._stream, options);
      recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: 'video/webm' });
        const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        if (blob.size >= MIN_PART_BYTES) this._enqueueUpload(index, blob, seconds);
      };
      recorder.start(1000);
      this.current = recorder;

      // Start the next part before stopping this one so no audio is lost.
      this._partTimer = setTimeout(() => {
        if (!this.running || this.finished) return;
        const old = this.current;
        this._startPart();
        if (old && old.state !== 'inactive') old.stop();
      }, this.partMs);
    }

    // -------------------------------------------------------------- upload ---

    _enqueueUpload(index, blob, seconds) {
      this._queue = this._queue.then(() => this._upload(index, blob, seconds)).catch(() => {});
    }

    async _upload(index, blob, seconds) {
      let lastError = null;
      let signed = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          if (!signed) {
            signed = await this._call('sign_part', {
              recording_id: this.recordingId, part_index: index, duration_seconds: seconds,
            });
          }
          // Supabase Storage signed-upload format (same as supabase-js uploadToSignedUrl).
          const form = new FormData();
          form.append('cacheControl', '3600');
          form.append('', blob);
          const upHeaders = { 'x-upsert': 'true' };
          if (typeof SUPABASE_ANON_KEY !== 'undefined') upHeaders['apikey'] = SUPABASE_ANON_KEY;
          const res = await fetch(signed.upload_url, { method: 'PUT', body: form, headers: upHeaders });
          if (!res.ok) throw new Error('Storage refused the upload (' + res.status + ')');
          await this._call('confirm_part', {
            part_id: signed.part_id, size_bytes: blob.size, duration_seconds: seconds,
          });
          this.uploaded++;
          this.onStatus({ type: 'part_uploaded', index, uploaded: this.uploaded });
          return;
        } catch (err) {
          lastError = err;
          await sleep(1500 * Math.pow(2, attempt));
        }
      }
      this.failed++;
      this._event('upload_failed', 'part ' + index + ': ' + (lastError && lastError.message));
      this.onStatus({ type: 'upload_failed', index, error: lastError && lastError.message });
    }

    // ------------------------------------------------------------- backend ---

    async _call(action, payload) {
      const { data, error } = await this.sb.functions.invoke(FUNCTION_NAME, {
        body: Object.assign({ action }, payload),
      });
      if (error) {
        let message = error.message || 'Request failed';
        try {
          const body = await error.context.json();
          if (body && body.message) message = body.message;
        } catch (e) { /* keep the default message */ }
        throw new Error(message);
      }
      if (data && data.success === false) throw new Error(data.message || 'Request failed');
      this._cacheToken();
      return data;
    }

    _cacheToken() {
      this.sb.auth.getSession().then((r) => {
        if (r && r.data && r.data.session) this._token = r.data.session.access_token;
      }).catch(() => {});
    }

    async _event(event, detail) {
      if (!this.recordingId) return;
      try {
        await this._call('event', { recording_id: this.recordingId, event, detail: detail || null });
      } catch (e) { /* logging must never break recording */ }
    }
  }

  window.CKHRecorder = CKHRecorder;
})();
