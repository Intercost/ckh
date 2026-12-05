# Class recording - setup (route A: browser recording to Cloudflare R2)

## How it works
1. Teacher clicks **Start Class**. The class opens in a new tab and a box asks them to
   share that tab (with tab audio) and their microphone.
2. The browser records in 5-minute parts and uploads each part straight to a private
   R2 bucket using short-lived links from the `recordings` Edge Function.
3. The class only opens to students (the Join button) once recording has started.
4. If the teacher stops sharing, the teacher page shows "Recording stopped - share again"
   and the gap is logged. Admins see it under **Class Recordings**.
5. Recordings are deleted automatically after `RETENTION_DAYS` unless an admin presses **Keep**.

## One-time setup

### 1. Create the R2 bucket (Cloudflare dashboard)
- R2 > Create bucket, name `ckh-recordings`. Leave it private (no public access, no custom domain).
- R2 > Manage API tokens > Create API token, permission **Object Read & Write**, limited to that bucket.
  Copy the **Access Key ID**, **Secret Access Key** and your **Account ID**.
- Bucket > Settings > CORS policy, paste (replace the origins with your real site):

```json
[
  {
    "AllowedOrigins": ["https://YOUR-SITE.com", "http://localhost:5500"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

Do NOT add a lifecycle rule. The Edge Function does the deleting so that the **Keep** button works.

### 2. Database
Supabase > SQL editor > run `migration_17_class_recordings.sql`.

### 3. Edge Function secrets and deploy
```
supabase secrets set R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=ckh-recordings RETENTION_DAYS=7
supabase secrets set RECORDING_START_DATE=2026-12-07
supabase functions deploy recordings
```
- `RECORDING_START_DATE` (optional): classes started before this date are not listed as "not recorded".
- `ALLOWED_ORIGINS` must already include your live site (the same secret `manage-teacher-account` uses).
- Never put the R2 keys in the website files; they only live in Supabase secrets.

### 4. Publish the site files
New: `js/recorder.js`, `admin/recordings.html`.
Changed: `teacher/live.html`, and the menu in every `admin/*.html` page.

## Test before real use
1. Schedule a 30-minute class as a teacher (Chrome or Edge, laptop).
2. Click **Start Class**, then **Start recording**, choose **Chrome Tab**, pick the class tab, tick **Also share tab audio**.
3. Talk for 6+ minutes. The bar at the bottom should show "2 saved" after the first part uploads.
4. Stop sharing from the browser's "Stop sharing" button: the red "Recording stopped" screen should appear.
   Click **Share again**.
5. As admin open **Class Recordings**: the class is listed with a gap, and **Watch** plays the parts in order.
6. Press **Keep**, then **Unkeep**, then **Delete** and confirm the files disappear from the R2 bucket.

## Known limits (be upfront with the team)
- A teacher can still avoid recording: the class tab is separate, so we cannot force sharing or hide the
  class. We can only block students from joining unrecorded classes via the portal and flag gaps.
- Laptops/desktops with Chrome or Edge only. Phones and Firefox cannot do this.
- If a teacher closes the portal page, the part being recorded at that moment (up to 5 minutes) is lost.
- Recordings play part by part (each is a separate file) and may not allow dragging the timeline within a part.
- Make sure the Teacher Agreement and learner terms mention recording, who can view it and how long it is kept.
