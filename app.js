/* Passport Photo Extractor & Pipeline Logic */
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

let isModelLoaded = false;
let isCancelled = false;
let currentPdf = null;
let extractedItems = []; // { id, pageNum, box, canvas, dataUrl, filename, blob, selected, manual }
let pageRenders = new Map(); // pageNum -> { canvas, dataUrl, width, height }
let activeEditPage = null;
let activeBoxIndex = null;

// DOM Elements
const modelStatus = document.getElementById('modelStatus');
const drop = document.getElementById('drop');
const fileInput = document.getElementById('file');
const dpiSelect = document.getElementById('dpi');
const qualityWrap = document.getElementById('qualityWrap');
const qualityInput = document.getElementById('quality');
const qualityOut = document.getElementById('qualityOut');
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

// 1. Initialize Neural Face Engine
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

// Quality slider toggle for JPG
document.querySelectorAll('input[name="fmt"]').forEach(radio => {
  radio.addEventListener('change', (e) => {
    qualityWrap.hidden = e.target.value !== 'jpg';
  });
});
qualityInput.addEventListener('input', () => {
  qualityOut.value = qualityInput.value;
});

// Toast notification helper
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  setTimeout(() => { toastEl.hidden = true; }, 3200);
}

// 2. Drag & Drop Handling
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => { drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (e.dataTransfer.files.length > 0 && e.dataTransfer.files[0].type === "application/pdf") {
    handleFile(e.dataTransfer.files[0]);
  }
});
fileInput.addEventListener('change', (e) => {
  if (e.target.files.length > 0) handleFile(e.target.files[0]);
});

// 3. Main Scanning Pipeline
async function handleFile(file) {
  if (!isModelLoaded) {
    alert("Neural detection models are still loading. Please give it a few moments.");
    return;
  }

  // Clear previous runs
  extractedItems = [];
  pageRenders.clear();
  grid.innerHTML = '';
  pagesList.innerHTML = '';
  pagesWrap.hidden = true;
  notice.hidden = true;
  isCancelled = false;

  progressSec.hidden = false;
  resultsSec.hidden = true;
  barFill.style.width = '0%';

  try {
    const buffer = await file.arrayBuffer();
    currentPdf = await pdfjsLib.getDocument({ data: buffer }).promise;
    const totalPages = currentPdf.numPages;
    const scale = parseFloat(dpiSelect.value);
    const format = document.querySelector('input[name="fmt"]:checked').value === 'png' ? 'image/png' : 'image/jpeg';
    const quality = parseFloat(qualityInput.value) / 100;
    const pagesWithNoFaces = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      if (isCancelled) break;

      const pct = Math.round(((pageNum - 1) / totalPages) * 100);
      barFill.style.width = `${pct}%`;
      progressText.textContent = `Scanning Page ${pageNum} of ${totalPages}...`;

      const page = await currentPdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: scale });

      // Render high-res offscreen canvas
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: viewport }).promise;

      // Cache preview data for manual adjuster
      const pageDataUrl = canvas.toDataURL('image/jpeg', 0.85);
      pageRenders.set(pageNum, { canvas, dataUrl: pageDataUrl, width: canvas.width, height: canvas.height });

      // Detect human faces
      const detections = await faceapi.detectAllFaces(
        canvas,
        new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 })
      );

      if (detections.length === 0) {
        pagesWithNoFaces.push(pageNum);
      } else {
        detections.forEach((det, i) => {
          const box = calculatePassportCrop(det.box, canvas.width, canvas.height);
          addPassportItem(pageNum, box, canvas, format, quality);
        });
      }
    }

    barFill.style.width = '100%';
    progressSec.hidden = true;
    resultsSec.hidden = false;
    updateResultsUI();

    // Render unassigned pages for manual markup
    if (pagesWithNoFaces.length > 0) {
      pagesWrap.hidden = false;
      pagesList.innerHTML = '';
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
  } catch (err) {
    console.error(err);
    notice.hidden = false;
    notice.textContent = "Error scanning file: " + err.message;
    progressSec.hidden = true;
  }
}

// 4. Geometry Normalization for Passport Photos (35x45mm proportion)
function calculatePassportCrop(faceBox, maxW, maxH) {
  const fW = faceBox.width;
  const fH = faceBox.height;
  const centerX = faceBox.x + fW / 2;
  const centerY = faceBox.y + fH * 0.45;

  let cropHeight = fH * 2.15;
  let cropWidth = cropHeight * (3.5 / 4.5);

  let x = centerX - (cropWidth / 2);
  let y = centerY - (cropHeight * 0.42);

  // Boundary clipping
  x = Math.max(0, Math.min(x, maxW - cropWidth));
  y = Math.max(0, Math.min(y, maxH - cropHeight));
  cropWidth = Math.min(cropWidth, maxW - x);
  cropHeight = Math.min(cropHeight, maxH - y);

  return { x, y, width: cropWidth, height: cropHeight };
}

// 5. Crop Generation and Item Registration
function addPassportItem(pageNum, box, sourceCanvas, format, quality, isManual = false) {
  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = box.width;
  cropCanvas.height = box.height;
  const ctx = cropCanvas.getContext('2d');

  ctx.drawImage(
    sourceCanvas,
    box.x, box.y, box.width, box.height,
    0, 0, box.width, box.height
  );

  const ext = format === 'image/png' ? 'png' : 'jpg';
  const dataUrl = cropCanvas.toDataURL(format, quality);

  cropCanvas.toBlob((blob) => {
    const item = {
      id: extractedItems.length + 1,
      pageNum,
      box,
      dataUrl,
      blob,
      filename: `passport_p${pageNum}_${extractedItems.length + 1}.${ext}`,
      selected: true,
      manual: isManual
    };
    extractedItems.push(item);
    renderCard(item);
    updateResultsUI();
  }, format, quality);
}

// 6. Card Rendering with Attached Theme
function renderCard(item) {
  const li = document.createElement('li');
  li.className = 'card';
  li.id = `card-${item.id}`;

  li.innerHTML = `
    <div class="thumb">
      <label class="pick">
        <input type="checkbox" ${item.selected ? 'checked' : ''} data-id="${item.id}">
      </label>
      <img src="${item.dataUrl}" alt="${item.filename}">
    </div>
    <div class="card-body">
      <div>
        <h4 class="card-title">${item.filename}</h4>
        <span class="badge ${item.manual ? 'manual' : 'ok'}">${item.manual ? 'Manual Crop' : 'Auto Detected'} (Pg ${item.pageNum})</span>
      </div>
      <div class="card-actions">
        <button type="button" class="ghost btn-adjust" data-page="${item.pageNum}">Adjust</button>
        <button type="button" class="primary btn-dl" data-id="${item.id}">Download</button>
      </div>
    </div>
  `;

  // Checkbox selection
  li.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
    item.selected = e.target.checked;
    updateResultsUI();
  });

  // Download individual photo
  li.querySelector('.btn-dl').addEventListener('click', () => {
    saveAs(item.blob, item.filename);
  });

  // Open adjustment editor
  li.querySelector('.btn-adjust').addEventListener('click', () => {
    openEditor(item.pageNum);
  });

  grid.appendChild(li);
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
  extractedItems = [];
  grid.innerHTML = '';
  resultsSec.hidden = true;
  pagesWrap.hidden = true;
  fileInput.value = '';
});

// 7. Bulk Zip Export
downloadBtn.addEventListener('click', async () => {
  const selected = extractedItems.filter(i => i.selected);
  if (selected.length === 0) return;

  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Creating ZIP...';

  const zip = new JSZip();
  const folder = zip.folder("passports");

  selected.forEach(item => {
    folder.file(item.filename, item.blob);
  });

  const content = await zip.generateAsync({ type: 'blob' });
  saveAs(content, 'extracted_passports.zip');

  downloadBtn.disabled = false;
  downloadBtn.textContent = 'Download Selected (.ZIP)';
  showToast('ZIP file downloaded successfully.');
});

// 8. Editor and Bounding Box Adjustment Modal
function openEditor(pageNum) {
  activeEditPage = pageNum;
  const pageData = pageRenders.get(pageNum);
  if (!pageData) return;

  edTitle.textContent = `Page ${pageNum} – Crop Calibration`;
  edImg.src = pageData.dataUrl;

  edImg.onload = () => {
    renderEditorBoxes();
    editorDialog.showModal();
  };
}

function renderEditorBoxes() {
  edBoxes.innerHTML = '';
  const pageData = pageRenders.get(activeEditPage);
  const scale = edImg.clientWidth / pageData.width;

  const pageItems = extractedItems.filter(i => i.pageNum === activeEditPage);

  pageItems.forEach((item, index) => {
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

    // Delete box
    boxEl.querySelector('.del-box').onclick = (e) => {
      e.stopPropagation();
      extractedItems = extractedItems.filter(x => x.id !== item.id);
      document.getElementById(`card-${item.id}`)?.remove();
      renderEditorBoxes();
      updateResultsUI();
    };

    // Attach dragging & resizing logic
    attachBoxDrag(boxEl, item, scale);
    edBoxes.appendChild(boxEl);
  });
}

function attachBoxDrag(el, item, scale) {
  let startX, startY, origX, origY, origW, origH;

  el.onpointerdown = (e) => {
    if (e.target.classList.contains('h')) return; // handled by handle
    e.preventDefault();
    startX = e.clientX;
    startY = e.clientY;
    origX = item.box.x;
    origY = item.box.y;

    document.onpointermove = (ev) => {
      const dx = (ev.clientX - startX) / scale;
      const dy = (ev.clientY - startY) / scale;
      item.box.x = Math.max(0, origX + dx);
      item.box.y = Math.max(0, origY + dy);
      el.style.left = `${item.box.x * scale}px`;
      el.style.top = `${item.box.y * scale}px`;
    };

    document.onpointerup = () => {
      document.onpointermove = null;
      document.onpointerup = null;
    };
  };

  // Resize handle interactions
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
        const dy = (ev.clientY - startY) / scale;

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

      document.onpointerup = () => {
        document.onpointermove = null;
        document.onpointerup = null;
      };
    };
  });
}

// Add manual crop on current page
edAdd.addEventListener('click', () => {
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

  const format = document.querySelector('input[name="fmt"]:checked').value === 'png' ? 'image/png' : 'image/jpeg';
  const quality = parseFloat(qualityInput.value) / 100;
  addPassportItem(activeEditPage, newBox, pageData.canvas, format, quality, true);
  setTimeout(renderEditorBoxes, 100);
});

// Update & re-render edited crops
edSaveCrops.addEventListener('click', () => {
  const pageData = pageRenders.get(activeEditPage);
  const pageItems = extractedItems.filter(i => i.pageNum === activeEditPage);
  const format = document.querySelector('input[name="fmt"]:checked').value === 'png' ? 'image/png' : 'image/jpeg';
  const quality = parseFloat(qualityInput.value) / 100;

  pageItems.forEach(item => {
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = item.box.width;
    cropCanvas.height = item.box.height;
    const ctx = cropCanvas.getContext('2d');
    ctx.drawImage(
      pageData.canvas,
      item.box.x, item.box.y, item.box.width, item.box.height,
      0, 0, item.box.width, item.box.height
    );

    item.dataUrl = cropCanvas.toDataURL(format, quality);
    cropCanvas.toBlob(b => { item.blob = b; }, format, quality);

    // Refresh thumbnail inside DOM card
    const cardImg = document.querySelector(`#card-${item.id} img`);
    if (cardImg) cardImg.src = item.dataUrl;
  });

  editorDialog.close();
  showToast('Crops re-rendered with new boundaries.');
});

edClose.addEventListener('click', () => editorDialog.close());
