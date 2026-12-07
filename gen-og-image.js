// One-off: render the WhatsApp/OG preview card (1200x630) and save the PNG.
// ckh-nobg.png is actually a JPEG with a white background baked in, so the
// crest is cropped to its non-white bounding box and shown inside a white
// disc - the same "white circle + crest" treatment .dash-user-avatar uses.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'assets', 'og-ckh-interview-v1.png');

const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600;700&display=swap" rel="stylesheet">
</head><body style="margin:0">
<canvas id="cv" width="1200" height="630"></canvas>
<script>
async function main() {
  await document.fonts.ready;
  const cv = document.getElementById('cv');
  const ctx = cv.getContext('2d');

  // Navy background
  ctx.fillStyle = '#071b3a';
  ctx.fillRect(0, 0, 1200, 630);

  // Load crest and crop to the non-white emblem bounding box
  const img = new Image();
  img.src = 'ckh-nobg.png';
  await img.decode();
  const S = 2;
  const cw = Math.ceil(img.naturalWidth / S), ch = Math.ceil(img.naturalHeight / S);
  const tmp = document.createElement('canvas');
  tmp.width = cw; tmp.height = ch;
  const tx = tmp.getContext('2d');
  tx.drawImage(img, 0, 0, cw, ch);
  const d = tx.getImageData(0, 0, cw, ch).data;
  const isWhite = i => d[i] > 242 && d[i+1] > 242 && d[i+2] > 242;
  let x0 = cw, x1 = -1, y0 = ch, y1 = -1;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (!isWhite((y * cw + x) * 4)) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  // small padding so antialiased edges are not clipped
  const pad = 8;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(cw - 1, x1 + pad); y1 = Math.min(ch - 1, y1 + pad);
  const crop = document.createElement('canvas');
  crop.width = (x1 - x0 + 1) * S; crop.height = (y1 - y0 + 1) * S;
  const cx2 = crop.getContext('2d');
  cx2.drawImage(img, x0 * S, y0 * S, crop.width, crop.height, 0, 0, crop.width, crop.height);

  // White disc (matches the avatar treatment)
  const discR = 175, discX = 600, discY = 238;
  ctx.beginPath(); ctx.arc(discX, discY, discR, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff'; ctx.fill();

  // Crest inside the disc, sized so the emblem nearly fills it
  const crestH = discR * 1.55;
  const crestW = crestH * (crop.width / crop.height);
  ctx.drawImage(crop, discX - crestW / 2, discY - crestH / 2, crestW, crestH);

  // Thin gold ring on the disc edge
  ctx.beginPath(); ctx.arc(discX, discY, discR, 0, Math.PI * 2);
  ctx.lineWidth = 5; ctx.strokeStyle = '#c9a13a'; ctx.stroke();

  // Name
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 54px Fraunces, Georgia, serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('CKH International School', 600, 505);

  // Small gold rule + motto
  ctx.fillStyle = '#c9a13a';
  ctx.fillRect(510, 548, 180, 3);
  ctx.font = '600 21px Fraunces, Georgia, serif';
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.fillText('I N S P I R E   L E A R N   L E A D', 600, 585);

  window.__png = cv.toDataURL('image/png');
}
main().catch(e => { window.__err = String(e); });
</script></body></html>`;

(async () => {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const tmp = path.join(__dirname, '_og-preview.html');
  fs.writeFileSync(tmp, html);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  page.on('console', m => { if (m.type() === 'error') console.log('console:', m.text()); });
  await page.goto('http://localhost:8123/_og-preview.html');
  await page.waitForFunction(() => window.__png || window.__err, null, { timeout: 15000 });
  const err = await page.evaluate(() => window.__err || null);
  if (err) throw new Error(err);
  const dataUrl = await page.evaluate(() => window.__png);
  await browser.close();
  fs.unlinkSync(tmp);
  const b64 = dataUrl.split(',')[1];
  fs.writeFileSync(OUT, Buffer.from(b64, 'base64'));
  const size = fs.statSync(OUT).size;
  console.log('wrote', OUT, size, 'bytes', size < 300 * 1024 ? '(under 300KB)' : '(OVER 300KB!)');
})().catch(e => { console.error(e); process.exit(1); });
