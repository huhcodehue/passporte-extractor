/* Passport Photo Extractor & Pipeline Logic */
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const DET_SCALE = 2.5;          // page scale used only for face detection + editor preview
const ENHANCE_MIN_WIDTH = 900;  // enhanced photos are upscaled to at least this many px wide
const STORE_KEY = 'passportExtractor.settings.v1';
const DEFAULTS = { fmt: 'png', dpi: '400', quality: 95, numbered: true, withName: false, enhance: true };

let isModelLoaded = false;
let isCancelled = false;
let scanning = false;
let currentPdf = null;
let nextId = 1;
let extractedItems = []; // { id, pageNum, box, url, blob, ext, filename, holderName, nameChecked, selected, manual }
let pageRenders = new Map(); // pageNum -> { dataUrl, width, height }  (preview only, no big canvases kept)
let activeEditPage = null;

// DOM Elements
const modelStatus = document.getElementById('modelStatus');
const drop = document.getElementById('drop');
const fileInput = document.getElementById('file');
const dpiSelect = document.getElementById('dpi');
const qualityWrap = document.getElementById('qualityWrap');
const qualityInput = document.getElementById('quality');
const qualityOut = document.getElementById('qualityOut');
const numberedChk = document.getElementById('named');
const nameChk = document.getElementById('holderName');
const enhanceChk = document.getElementById('enhance');
const progressSec = document.getElementById('progress');
const progressText = document.getElementById('progressText');
const barFill = document.getElementById('barFill');
const cancelBtn = document.getElementById('cancel');
const notice = document.getElementById('notice');
const resultsSec = document.getElementById('results');
const resultsTitle = document.getElementById('resultsTitle');
const grid = document.getElementById('grid');
const selectAll = document.getElementById('selectAll');
const selectCount = document.getElementById('selectCount');
const downloadBtn = document.getElementById('download');
const resetBtn = document.getElementById('reset');
const pagesWrap = document.getElementById('pagesWrap');
const pagesList = document.getElementById('pages');
const toastEl = document.getElementById('toast');

// Dialog Elements
const editorDialog = document.getElementById('editor');
const edTitle = document.getElementById('edTitle');
const edImg = document.getElementById('edImg');
const edBoxes = document.getElementById('edBoxes');
const edClose = document.getElementById('edClose');
const edAdd = document.getElementById('edAdd');
const edSaveCrops = document.getElementById('edSaveCrops');

/* ---------------------------------------------------------------
 * Settings: saved automatically, restored on load, applied live
 * ------------------------------------------------------------- */
function getSettings() {
  return {
    fmt: document.querySelector('input[name="fmt"]:checked').value,
    dpi: dpiSelect.value,
    quality: parseInt(qualityInput.value, 10),
    numbered: numberedChk.checked,
    withName: nameChk.checked,
    enhance: enhanceChk.checked
  };
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(getSettings())); } catch (e) { /* storage blocked */ }
}

function applySettingsToControls(s) {
  const radio = document.querySelector(`input[name="fmt"][value="${s.fmt}"]`);
  if (radio) radio.checked = true;
  if ([...dpiSelect.options].some(o => o.value === String(s.dpi))) dpiSelect.value = String(s.dpi);
  qualityInput.value = s.quality;
  qualityOut.value = s.quality;
  numberedChk.checked = !!s.numbered;
  nameChk.checked = !!s.withName;
  enhanceChk.checked = !!s.enhance;
  qualityWrap.hidden = s.fmt !== 'jpg';
  resultsSec.classList.toggle('show-names', !!s.withName);
}

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { /* ignore */ }
  applySettingsToControls({ ...DEFAULTS, ...saved });
}
loadSettings();

let regenTimer = null;
let regenToken = 0;

function onSettingsChanged(rerender) {
  const s = getSettings();
  qualityWrap.hidden = s.fmt !== 'jpg';
  qualityOut.value = s.quality;
  resultsSec.classList.toggle('show-names', s.withName);
  saveSettings();

  applyFilenames();
  if (s.withName) ensureNames();

  if (rerender) {
    clearTimeout(regenTimer);
    regenTimer = setTimeout(regenerateAll, 450);
  }
}

document.querySelectorAll('input[name="fmt"]').forEach(r => r.addEventListener('change', () => onSettingsChanged(true)));
dpiSelect.addEventListener('change', () => onSettingsChanged(true));
qualityInput.addEventListener('input', () => onSettingsChanged(true));
enhanceChk.addEventListener('change', () => onSettingsChanged(true));
numberedChk.addEventListener('change', () => onSettingsChanged(false));
nameChk.addEventListener('change', () => onSettingsChanged(false));

// Re-render every existing photo with the current format / DPI / quality / enhance settings
async function regenerateAll() {
  if (scanning || !currentPdf || extractedItems.length === 0) return;
  const token = ++regenToken;
  showToast('Applying new settings to scanned photos...');
  for (const item of [...extractedItems]) {
    if (token !== regenToken) return; // a newer change superseded this run
    try { await renderItem(item); } catch (e) { console.error(e); }
    updateCard(item);
  }
  applyFilenames();
  if (token === regenToken) showToast('Photos updated with the new settings.');
}

/* ---------------------------------------------------------------
 * 1. Initialize Neural Face Engine
 * ------------------------------------------------------------- */
async function initEngine() {
  try {
    const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/';
    await faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL);
    isModelLoaded = true;
    modelStatus.className = 'badge-status ready';
    modelStatus.textContent = '● Detector Ready';
  } catch (err) {
    console.error('Model initialization error:', err);
    modelStatus.textContent = '✕ Engine Offline';
  }
}
initEngine();

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

/* ---------------------------------------------------------------
 * 2. Drag & Drop Handling
 * ------------------------------------------------------------- */
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => { drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (e.dataTransfer.files.length > 0 && e.dataTransfer.files[0].type === 'application/pdf') {
    handleFile(e.dataTransfer.files[0]);
  }
});
fileInput.addEventListener('change', (e) => {
  if (e.target.files.length > 0) handleFile(e.target.files[0]);
});

function clearItems() {
  extractedItems.forEach(i => i.url && URL.revokeObjectURL(i.url));
  extractedItems = [];
  nextId = 1;
  grid.innerHTML = '';
}

/* ---------------------------------------------------------------
 * 3. Main Scanning Pipeline
 * ------------------------------------------------------------- */
async function handleFile(file) {
  if (!isModelLoaded) {
    alert('Neural detection models are still loading. Please give it a few moments.');
    return;
  }

  regenToken++; // cancel any pending re-render
  clearItems();
  pageRenders.clear();
  pagesList.innerHTML = '';
  pagesWrap.hidden = true;
  notice.hidden = true;
  isCancelled = false;
  scanning = true;

  progressSec.hidden = false;
  resultsSec.hidden = true;
  barFill.style.width = '0%';

  try {
    const buffer = await file.arrayBuffer();
    currentPdf = await pdfjsLib.getDocument({ data: buffer }).promise;
    const totalPages = currentPdf.numPages;
    const pagesWithNoFaces = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      if (isCancelled) break;

      barFill.style.width = `${Math.round(((pageNum - 1) / totalPages) * 100)}%`;
      progressText.textContent = `Scanning Page ${pageNum} of ${totalPages}...`;

      const page = await currentPdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: DET_SCALE });

      // Moderate-size canvas used ONLY to find faces
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;

      pageRenders.set(pageNum, {
        dataUrl: canvas.toDataURL('image/jpeg', 0.85),
        width: canvas.width,
        height: canvas.height
      });

      const detections = await faceapi.detectAllFaces(
        canvas,
        new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 })
      );

      const boxes = detections.map(det => calculatePassportCrop(det.box, canvas.width, canvas.height));
      canvas.width = canvas.height = 0; // free memory

      if (boxes.length === 0) {
        pagesWithNoFaces.push(pageNum);
      } else {
        for (const box of boxes) {
          if (isCancelled) break;
          await addPassportItem(pageNum, box);
        }
      }
    }

    barFill.style.width = '100%';
    progressSec.hidden = true;
    resultsSec.hidden = false;
    updateResultsUI();

    if (pagesWithNoFaces.length > 0) {
      pagesWrap.hidden = false;
      pagesWithNoFaces.forEach(pg => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.textContent = `Page ${pg}`;
        btn.onclick = () => openEditor(pg);
        li.appendChild(btn);
        pagesList.appendChild(li);
      });
    }

    showToast(`Scan complete: ${extractedItems.length} passports ready.`);
    if (getSettings().withName) ensureNames();
  } catch (err) {
    console.error(err);
    notice.hidden = false;
    notice.textContent = 'Error scanning file: ' + err.message;
    progressSec.hidden = true;
  } finally {
    scanning = false;
  }
}

/* ---------------------------------------------------------------
 * 4. Geometry Normalization for Passport Photos (35x45mm proportion)
 * ------------------------------------------------------------- */
function calculatePassportCrop(faceBox, maxW, maxH) {
  const fW = faceBox.width;
  const fH = faceBox.height;
  const centerX = faceBox.x + fW / 2;
  const centerY = faceBox.y + fH * 0.45;

  let cropHeight = fH * 2.15;
  let cropWidth = cropHeight * (3.5 / 4.5);

  let x = centerX - (cropWidth / 2);
  let y = centerY - (cropHeight * 0.42);

  x = Math.max(0, Math.min(x, maxW - cropWidth));
  y = Math.max(0, Math.min(y, maxH - cropHeight));
  cropWidth = Math.min(cropWidth, maxW - x);
  cropHeight = Math.min(cropHeight, maxH - y);

  return { x, y, width: cropWidth, height: cropHeight };
}

/* ---------------------------------------------------------------
 * 5. HD crop rendering
 *    The crop is re-rendered straight from the PDF at the chosen DPI
 *    (instead of cutting a pixel region out of a low-res page bitmap),
 *    then optionally upscaled + sharpened.
 *    Box coordinates are in DET_SCALE page pixels.
 * ------------------------------------------------------------- */
async function renderItem(item) {
  const s = getSettings();
  const page = await currentPdf.getPage(item.pageNum);
  const outScale = parseFloat(s.dpi) / 72;   // PDF units are 1/72 inch
  const k = outScale / DET_SCALE;

  const w = Math.max(1, Math.round(item.box.width * k));
  const h = Math.max(1, Math.round(item.box.height * k));
  let canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);

  const viewport = page.getViewport({ scale: outScale, offsetX: -item.box.x * k, offsetY: -item.box.y * k });
  await page.render({ canvasContext: ctx, viewport }).promise;

  if (s.enhance) canvas = enhanceCanvas(canvas);

  const mime = s.fmt === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise(res => canvas.toBlob(res, mime, s.quality / 100));
  if (item.url) URL.revokeObjectURL(item.url);
  item.blob = blob;
  item.url = URL.createObjectURL(blob);
  item.ext = s.fmt === 'png' ? 'png' : 'jpg';
}

// Step-wise upscale (better quality than one big jump) + unsharp mask
function enhanceCanvas(src) {
  let cur = src;
  if (cur.width < ENHANCE_MIN_WIDTH) {
    const targetW = ENHANCE_MIN_WIDTH;
    const targetH = Math.round(cur.height * targetW / cur.width);
    while (cur.width * 2 < targetW) cur = resizeCanvas(cur, cur.width * 2, cur.height * 2);
    cur = resizeCanvas(cur, targetW, targetH);
  }
  unsharpMask(cur, cur.width > 1400 ? 2 : 1, 0.9, 3);
  return cur;
}

function resizeCanvas(src, w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  return c;
}

function unsharpMask(canvas, radius, amount, threshold) {
  const w = canvas.width, h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  const tmp = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    const orig = new Float32Array(n);
    for (let i = 0; i < n; i++) orig[i] = d[i * 4 + ch];
    let blur = orig;
    for (let pass = 0; pass < 3; pass++) {       // 3 box blurs ≈ gaussian
      boxBlurH(blur, tmp, w, h, radius);
      blur = boxBlurV(tmp, w, h, radius);
    }
    for (let i = 0; i < n; i++) {
      const diff = orig[i] - blur[i];
      if (Math.abs(diff) > threshold) {
        const v = orig[i] + amount * diff;
        d[i * 4 + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

function boxBlurH(src, dst, w, h, r) {
  const div = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += src[row + Math.min(w - 1, Math.max(0, i))];
    for (let x = 0; x < w; x++) {
      dst[row + x] = sum / div;
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
}

function boxBlurV(src, w, h, r) {
  const out = new Float32Array(w * h);
  const div = 2 * r + 1;
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += src[Math.min(h - 1, Math.max(0, i)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / div;
      sum += src[Math.min(h - 1, y + r + 1) * w + x] - src[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

async function addPassportItem(pageNum, box, isManual = false) {
  const item = {
    id: nextId++,
    pageNum,
    box,
    url: null,
    blob: null,
    ext: 'png',
    filename: '',
    holderName: '',
    nameChecked: false,
    selected: true,
    manual: isManual
  };
  await renderItem(item);
  extractedItems.push(item);
  applyFilenames();
  renderCard(item);
  updateResultsUI();
  if (!scanning && getSettings().withName) ensureNames();
  return item;
}

/* ---------------------------------------------------------------
 * 6. File naming
 * ------------------------------------------------------------- */
function sanitizeName(name) {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().replace(/\s+/g, '_').slice(0, 60);
}

function applyFilenames() {
  const s = getSettings();
  const used = new Map();
  extractedItems.forEach((item, idx) => {
    const name = s.withName && item.holderName ? sanitizeName(item.holderName) : '';
    const seq = `p${item.pageNum}_${idx + 1}`;
    let base;
    if (name && s.numbered) base = `${name}_${seq}`;
    else if (name) base = name;
    else if (s.numbered) base = `passport_${seq}`;
    else base = 'passport';

    const key = base.toLowerCase();
    const count = (used.get(key) || 0) + 1;
    used.set(key, count);
    item.filename = (count > 1 ? `${base}_${count}` : base) + '.' + item.ext;
    updateCardText(item);
  });
}

/* ---------------------------------------------------------------
 * 7. Holder name detection (PDF text layer first, OCR fallback)
 * ------------------------------------------------------------- */
let namesTask = null;

function ensureNames() {
  if (scanning) return namesTask;
  if (namesTask) return namesTask;
  namesTask = (async () => {
    try {
      let didWork = true;
      while (didWork) {
        didWork = false;
        for (const item of [...extractedItems]) {
          if (item.nameChecked || !getSettings().withName) continue;
          didWork = true;
          item.nameChecked = true;
          updateCardText(item, true);
          try {
            const found = await detectName(item);
            if (found && !item.holderName) item.holderName = found;
          } catch (e) { console.error('Name detection failed', e); }
          applyFilenames();
          updateCardText(item);
        }
      }
    } finally {
      namesTask = null;
    }
  })();
  return namesTask;
}

async function detectName(item) {
  const page = await currentPdf.getPage(item.pageNum);
  const vp = page.getViewport({ scale: DET_SCALE });
  const { box } = item;
  const reg = {
    x0: Math.max(0, box.x - 0.25 * box.width),
    x1: Math.min(vp.width, box.x + box.width * 4),
    y0: Math.max(0, box.y - 0.2 * box.height),
    y1: Math.min(vp.height, box.y + box.height * 1.5)
  };

  // a) embedded text layer
  let lines = [];
  try {
    const tc = await page.getTextContent();
    const words = [];
    for (const t of tc.items) {
      if (!t.str || !t.str.trim()) continue;
      const [x, y] = pdfjsLib.Util.applyTransform([t.transform[4], t.transform[5]], vp.transform);
      if (x >= reg.x0 && x <= reg.x1 && y >= reg.y0 && y <= reg.y1) {
        words.push({ str: t.str.trim(), x, y, h: Math.max(6, Math.abs(t.height) * DET_SCALE) });
      }
    }
    words.sort((a, b) => a.y - b.y || a.x - b.x);
    let cur = null;
    for (const w of words) {
      if (cur && Math.abs(w.y - cur.y) < cur.h * 0.6) {
        cur.parts.push(w);
      } else {
        cur = { y: w.y, h: w.h, parts: [w] };
        lines.push(cur);
      }
    }
    lines = lines.map(l => l.parts.sort((a, b) => a.x - b.x).map(p => p.str).join(' '));
  } catch (e) { lines = []; }

  let name = parseName(lines);
  if (name) return name;

  // b) scanned PDF with no usable text -> OCR the area around the photo
  const letters = lines.join('').replace(/[^A-Za-z]/g, '').length;
  if (letters < 8) {
    const ocrLines = await ocrRegion(page, reg);
    name = parseName(ocrLines);
  }
  return name;
}

async function ocrRegion(page, reg) {
  const worker = await getOcrWorker();
  if (!worker) return [];
  const ocrScale = 3.5;
  const k = ocrScale / DET_SCALE;
  const w = Math.max(1, Math.round((reg.x1 - reg.x0) * k));
  const h = Math.max(1, Math.round((reg.y1 - reg.y0) * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  const vp = page.getViewport({ scale: ocrScale, offsetX: -reg.x0 * k, offsetY: -reg.y0 * k });
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const { data } = await worker.recognize(c);
  return data.text.split('\n').map(l => l.trim()).filter(Boolean);
}

let ocrWorkerPromise = null;
function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      try {
        if (!window.Tesseract) {
          await new Promise((res, rej) => {
            const sc = document.createElement('script');
            sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
            sc.onload = res;
            sc.onerror = () => rej(new Error('OCR library failed to load'));
            document.head.appendChild(sc);
          });
        }
        return await Tesseract.createWorker('eng');
      } catch (e) {
        console.error(e);
        ocrWorkerPromise = null;
        return null;
      }
    })();
  }
  return ocrWorkerPromise;
}

const NAME_CHARS = /^[A-Za-zÀ-ÿ'’.\- ]+$/;
const NOT_A_NAME = /\b(passport|date|birth|place|sex|nationality|issue|expiry|expiration|authority|signature|type|code|number|no|republic|state|country|surname|names?|height|page|photo|holder|issuing)\b/i;
const FOREIGN_LABELS = /^(nom|noms|pr[eé]noms?|apellidos|nombres?)$/i;

function cleanName(s) {
  return s.replace(/[^A-Za-zÀ-ÿ'’.\- ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function titleCase(s) {
  s = s.trim();
  if (s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s'’\-])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
}

function parseName(lines) {
  if (!lines.length) return '';

  // 1) Passport MRZ line: P<CCCSURNAME<<GIVEN<NAMES<<<
  for (const l of lines) {
    const s = l.replace(/\s+/g, '').toUpperCase();
    const m = s.match(/P[<«][A-Z]{3}([A-Z]+(?:<[A-Z]+)*?)<<([A-Z]+(?:<+[A-Z]+)*)/);
    if (m) return titleCase(`${m[2].replace(/</g, ' ')} ${m[1].replace(/</g, ' ')}`);
  }

  // 2) Labelled fields
  const find = (re) => {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(re);
      if (!m) continue;
      let v = cleanName(m[1] || '');
      if (v.length < 2 || FOREIGN_LABELS.test(v)) v = cleanName(lines[i + 1] || '');
      if (v.length >= 2 && !FOREIGN_LABELS.test(v) && !NOT_A_NAME.test(v)) return v;
    }
    return '';
  };
  const sur = find(/^(?:surname|last\s*name|family\s*name)\b[^A-Za-z]*(.*)$/i);
  const giv = find(/^(?:given\s*names?|first\s*names?|other\s*names?|forenames?)\b[^A-Za-z]*(.*)$/i);
  if (sur || giv) return titleCase(`${giv} ${sur}`.trim());

  const full = lines.map(l => l.match(/^(?:full\s+)?name\s*[:\-–]\s*(.+)$/i)).find(Boolean);
  if (full) {
    const v = cleanName(full[1]);
    if (v.length >= 2) return titleCase(v);
  }

  // 3) Best-guess: a plain line of 2-4 alphabetic words
  for (const l of lines) {
    const t = l.trim();
    if (!NAME_CHARS.test(t) || NOT_A_NAME.test(t)) continue;
    const ws = cleanName(t).split(' ');
    if (ws.length >= 2 && ws.length <= 4 && ws.every(w => w.length >= 2)) return titleCase(ws.join(' '));
  }
  return '';
}

/* ---------------------------------------------------------------
 * 8. Card rendering
 * ------------------------------------------------------------- */
let renameTimer = null;

function renderCard(item) {
  const li = document.createElement('li');
  li.className = 'card';
  li.id = `card-${item.id}`;

  li.innerHTML = `
    <div class="thumb">
      <label class="pick">
        <input type="checkbox" ${item.selected ? 'checked' : ''} data-id="${item.id}">
      </label>
      <img src="${item.url}" alt="">
    </div>
    <div class="card-body">
      <div>
        <h4 class="card-title"></h4>
        <span class="badge ${item.manual ? 'manual' : 'ok'}">${item.manual ? 'Manual Crop' : 'Auto Detected'} (Pg ${item.pageNum})</span>
      </div>
      <div class="name-row">
        <input type="text" class="name-input" placeholder="Holder name" aria-label="Holder name">
      </div>
      <div class="card-actions">
        <button type="button" class="ghost btn-adjust" data-page="${item.pageNum}">Adjust</button>
        <button type="button" class="primary btn-dl" data-id="${item.id}">Download</button>
      </div>
    </div>
  `;

  li.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
    item.selected = e.target.checked;
    updateResultsUI();
  });

  li.querySelector('.name-input').addEventListener('input', (e) => {
    item.holderName = e.target.value;
    item.nameChecked = true;
    clearTimeout(renameTimer);
    renameTimer = setTimeout(applyFilenames, 250);
  });

  li.querySelector('.btn-dl').addEventListener('click', () => {
    applyFilenames();
    saveAs(item.blob, item.filename);
  });

  li.querySelector('.btn-adjust').addEventListener('click', () => openEditor(item.pageNum));

  grid.appendChild(li);
  updateCardText(item);
}

function updateCardText(item, reading = false) {
  const li = document.getElementById(`card-${item.id}`);
  if (!li) return;
  li.querySelector('.card-title').textContent = item.filename;
  li.querySelector('img').alt = item.filename;
  const input = li.querySelector('.name-input');
  if (document.activeElement !== input) input.value = item.holderName || '';
  input.placeholder = reading ? 'Reading name...' : 'Holder name (type to set)';
}

function updateCard(item) {
  const li = document.getElementById(`card-${item.id}`);
  if (li && item.url) li.querySelector('img').src = item.url;
}

function updateResultsUI() {
  const count = extractedItems.filter(i => i.selected).length;
  selectCount.textContent = count;
  downloadBtn.disabled = count === 0;
  resultsTitle.textContent = `Passports Found (${extractedItems.length})`;
}

cancelBtn.addEventListener('click', () => {
  isCancelled = true;
  progressText.textContent = 'Stopping process...';
});

selectAll.addEventListener('change', (e) => {
  const checked = e.target.checked;
  extractedItems.forEach(item => {
    item.selected = checked;
    const cb = document.querySelector(`#card-${item.id} input[type="checkbox"]`);
    if (cb) cb.checked = checked;
  });
  updateResultsUI();
});

resetBtn.addEventListener('click', () => {
  regenToken++;
  clearItems();
  resultsSec.hidden = true;
  pagesWrap.hidden = true;
  fileInput.value = '';
});

/* ---------------------------------------------------------------
 * 9. Bulk Zip Export
 * ------------------------------------------------------------- */
downloadBtn.addEventListener('click', async () => {
  const selected = extractedItems.filter(i => i.selected);
  if (selected.length === 0) return;

  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Creating ZIP...';

  if (getSettings().withName) await ensureNames();
  applyFilenames();

  const zip = new JSZip();
  const folder = zip.folder('passports');
  selected.forEach(item => folder.file(item.filename, item.blob));

  const content = await zip.generateAsync({ type: 'blob' });
  saveAs(content, 'extracted_passports.zip');

  downloadBtn.disabled = false;
  downloadBtn.textContent = 'Download Selected (.ZIP)';
  showToast('ZIP file downloaded successfully.');
});

/* ---------------------------------------------------------------
 * 10. Editor and Bounding Box Adjustment Modal
 * ------------------------------------------------------------- */
function openEditor(pageNum) {
  activeEditPage = pageNum;
  const pageData = pageRenders.get(pageNum);
  if (!pageData) return;

  edTitle.textContent = `Page ${pageNum} – Crop Calibration`;
  edImg.onload = () => {
    renderEditorBoxes();
    if (!editorDialog.open) editorDialog.showModal();
  };
  edImg.src = pageData.dataUrl;
}

function renderEditorBoxes() {
  edBoxes.innerHTML = '';
  const pageData = pageRenders.get(activeEditPage);
  const scale = edImg.clientWidth / pageData.width;

  extractedItems.filter(i => i.pageNum === activeEditPage).forEach((item) => {
    const boxEl = document.createElement('div');
    boxEl.className = 'fbox';
    boxEl.style.left = `${item.box.x * scale}px`;
    boxEl.style.top = `${item.box.y * scale}px`;
    boxEl.style.width = `${item.box.width * scale}px`;
    boxEl.style.height = `${item.box.height * scale}px`;

    boxEl.innerHTML = `
      <div class="lab">
        <span>#${item.id}</span>
        <button type="button" class="del-box">×</button>
      </div>
      <div class="h nw" data-dir="nw"></div>
      <div class="h ne" data-dir="ne"></div>
      <div class="h sw" data-dir="sw"></div>
      <div class="h se" data-dir="se"></div>
    `;

    boxEl.querySelector('.del-box').onclick = (e) => {
      e.stopPropagation();
      if (item.url) URL.revokeObjectURL(item.url);
      extractedItems = extractedItems.filter(x => x.id !== item.id);
      document.getElementById(`card-${item.id}`)?.remove();
      renderEditorBoxes();
      applyFilenames();
      updateResultsUI();
    };

    attachBoxDrag(boxEl, item, scale);
    edBoxes.appendChild(boxEl);
  });
}

function attachBoxDrag(el, item, scale) {
  let startX, startY, origX, origY, origW, origH;

  el.onpointerdown = (e) => {
    if (e.target.classList.contains('h')) return;
    e.preventDefault();
    startX = e.clientX;
    startY = e.clientY;
    origX = item.box.x;
    origY = item.box.y;

    document.onpointermove = (ev) => {
      item.box.x = Math.max(0, origX + (ev.clientX - startX) / scale);
      item.box.y = Math.max(0, origY + (ev.clientY - startY) / scale);
      el.style.left = `${item.box.x * scale}px`;
      el.style.top = `${item.box.y * scale}px`;
    };
    document.onpointerup = () => { document.onpointermove = null; document.onpointerup = null; };
  };

  el.querySelectorAll('.h').forEach(handle => {
    handle.onpointerdown = (e) => {
      e.stopPropagation();
      e.preventDefault();
      startX = e.clientX;
      startY = e.clientY;
      origW = item.box.width;
      origH = item.box.height;
      origX = item.box.x;
      origY = item.box.y;
      const dir = handle.dataset.dir;

      document.onpointermove = (ev) => {
        const dx = (ev.clientX - startX) / scale;

        if (dir === 'se') {
          item.box.width = Math.max(40, origW + dx);
          item.box.height = item.box.width * (4.5 / 3.5);
        } else if (dir === 'nw') {
          const newW = Math.max(40, origW - dx);
          item.box.x = origX + (origW - newW);
          item.box.width = newW;
          item.box.height = item.box.width * (4.5 / 3.5);
        }
        el.style.left = `${item.box.x * scale}px`;
        el.style.top = `${item.box.y * scale}px`;
        el.style.width = `${item.box.width * scale}px`;
        el.style.height = `${item.box.height * scale}px`;
      };
      document.onpointerup = () => { document.onpointermove = null; document.onpointerup = null; };
    };
  });
}

edAdd.addEventListener('click', async () => {
  const pageData = pageRenders.get(activeEditPage);
  if (!pageData) return;

  const defaultW = pageData.width * 0.25;
  const defaultH = defaultW * (4.5 / 3.5);
  const newBox = {
    x: (pageData.width - defaultW) / 2,
    y: (pageData.height - defaultH) / 2,
    width: defaultW,
    height: defaultH
  };
  await addPassportItem(activeEditPage, newBox, true);
  renderEditorBoxes();
});

edSaveCrops.addEventListener('click', async () => {
  const pageItems = extractedItems.filter(i => i.pageNum === activeEditPage);
  edSaveCrops.disabled = true;
  for (const item of pageItems) {
    await renderItem(item);
    updateCard(item);
    item.nameChecked = false; // photo moved: re-read the name
  }
  edSaveCrops.disabled = false;
  applyFilenames();
  editorDialog.close();
  showToast('Crops re-rendered with new boundaries.');
  if (getSettings().withName) ensureNames();
});

edClose.addEventListener('click', () => editorDialog.close());
