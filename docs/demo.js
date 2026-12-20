import { convertHeic, convertHeicInWorker, isLivp, heicFromLivp, getHeicInfo } from './dist/index.mjs';

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const fileMeta = document.getElementById('fileMeta');
const metaName = document.getElementById('metaName');
const metaSize = document.getElementById('metaSize');
const formatEl = document.getElementById('format');
const qualityWrap = document.getElementById('qualityWrap');
const qualityEl = document.getElementById('quality');
const qualityVal = document.getElementById('qualityVal');
const maxWidthEl = document.getElementById('maxWidth');
const workerEl = document.getElementById('worker');
const exifEl = document.getElementById('exif');
const decoderEl = document.getElementById('decoder');
const matteEl = document.getElementById('matte');
const matteColorEl = document.getElementById('matteColor');
const colorSpaceEl = document.getElementById('colorSpace');
const blurEl = document.getElementById('blur');
const brightnessEl = document.getElementById('brightness');
const contrastEl = document.getElementById('contrast');
const saturationEl = document.getElementById('saturation');
const blurVal = document.getElementById('blurVal');
const brightnessVal = document.getElementById('brightnessVal');
const contrastVal = document.getElementById('contrastVal');
const saturationVal = document.getElementById('saturationVal');
const matteWrap = document.getElementById('matteWrap');
const uniformSweepEl = document.getElementById('uniformSweep');
const matteBaseImg = document.getElementById('matteBaseImg');
const matteCanvas = document.getElementById('matteCanvas');
const clearMatteBtn = document.getElementById('clearMatte');
const infoPanel = document.getElementById('infoPanel');
const convertBtn = document.getElementById('convert');
const cancelBtn = document.getElementById('cancel');
const progressEl = document.getElementById('progress');
const statusEl = document.getElementById('status');
const previewHint = document.getElementById('previewHint');
const previewImg = document.getElementById('previewImg');
const focusMarker = document.getElementById('focusMarker');
const outputMeta = document.getElementById('outputMeta');
const outFormat = document.getElementById('outFormat');
const outSize = document.getElementById('outSize');
const download = document.getElementById('download');

/** @type {File | null} */
let selectedFile = null;
/** @type {Blob | File | null} — the conversion target: the selected file, or
 *  the still image extracted from a Live Photo archive. */
let conversionInput = null;
/** @type {string | null} */
let objectUrl = null;
// Monotonic run id: a new selection invalidates in-flight conversions, so
// stale results never overwrite the current UI.
let conversionId = 0;
// Live-preview state: the slider preview is a small (480 px) conversion of
// the same file through the SAME adjustments option the export uses — what
// you see is the exported result, at preview scale. Debounced so a slider
// drag does not queue a conversion per tick.
let previewUrl = null;
let previewTimer = null;
let previewId = 0;
let converting = false;
// Tap-to-focus: normalized {x, y} over the image (0..1), set by clicking the
// preview. The depth pass reads the file's depth at this point and anchors
// the sharp region there. Null = the depth pass's own default (image center).
let focusPoint = null;
// Matte state: the painted subject mask (depth blur's stand-in for the depth
// map). `hasMatte` flips on the first stroke; the base preview under the
// canvas is a small source conversion so the user can see what they mark.
let matteUrl = null;
let hasMatte = false;
let mattePainting = false;

// The depth dial speaks camera stops (the Photos app's f-stop language),
// mapped monotonically to the library's pixel radius: smaller f = shallower
// depth of field = more background blur. f16 = no blur (the dial's floor).
const DEPTH_STOPS = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16];
const DEPTH_BLUR_PX = [64, 48, 36, 24, 16, 8, 3, 0];

function readAdjustments() {
  const adjustments = {};
  const blur = DEPTH_BLUR_PX[Number(blurEl.value)];
  // The depth dial grades from the file's own depth plane (`depthSource` left
  // unset = the library's 'auto'), so there is no matte gate any more: a
  // depth-carrying file works on the first dial move, and a file with no
  // depth image falls back to the uniform sweep (the library's no-source path).
  const brightness = Number(brightnessEl.value);
  const contrast = Number(contrastEl.value);
  const saturation = Number(saturationEl.value);
  if (blur > 0) adjustments.blur = blur;
  // Tap-to-focus: the normalized click point becomes the depth pass's focus
  // anchor (the file's depth at that point is the sharp plane).
  if (blur > 0 && focusPoint) adjustments.focus = focusPoint;
  if (brightness !== 1) adjustments.brightness = brightness;
  if (contrast !== 1) adjustments.contrast = contrast;
  if (saturation !== 1) adjustments.saturation = saturation;
  // Defaults (blur 0, multipliers 1) contribute nothing — an all-default bag
  // is omitted entirely so the render stage keeps its fast path and a default
  // preview never enters the adjustments branch.
  if (Object.keys(adjustments).length === 0) {
    return undefined;
  }
  // A painted matte is a fallback depth source when the file carries no depth
  // image, and an extra subject protection on top of the plane ramp when it
  // does — the mask rides the bag at its painted resolution (the library
  // scales it onto the target raster).
  if (hasMatte && blur > 0) {
    const mctx = matteCanvas.getContext('2d');
    const painted = mctx.getImageData(0, 0, matteCanvas.width, matteCanvas.height);
    adjustments.depthMask = {
      width: matteCanvas.width,
      height: matteCanvas.height,
      data: painted.data,
    };
  }
  // Depth source: normally leave `depthSource` unset so the render stage
  // prefers the file's OWN depth plane when the container carries one
  // (`'auto'` is the library default), falling back to the painted matte and
  // then the uniform sweep. The demo used to pin `'mask'`; with a real
  // depth-carrying file in hand, grading from the file is the point — a
  // manually painted matte then only reinforces the subject on top of the
  // plane ramp. The "uniform sweep" opt-in pins `'mask'` to skip the
  // container probe, so (with no matte) the blur stays the uniform sweep the
  // checkbox promises.
  if (uniformSweepEl.checked) {
    adjustments.depthSource = 'mask';
  }
  return adjustments;
}

function updateAdjustmentLabels() {
  blurVal.textContent = `f${DEPTH_STOPS[Number(blurEl.value)].toFixed(1)}`;
  brightnessVal.textContent = Number(brightnessEl.value).toFixed(2);
  contrastVal.textContent = Number(contrastEl.value).toFixed(2);
  saturationVal.textContent = Number(saturationEl.value).toFixed(2);
}

// Tap-to-focus: clicking the preview sets the normalized focus point; the
// depth pass reads the file's depth there and re-anchors the sharp region.
// The marker is positioned over the image's own pixels (bounding rect), so
// it tracks the focus at any fitted preview size.
function updateFocusMarker() {
  if (!focusPoint || !previewImg.naturalWidth) {
    focusMarker.hidden = true;
    return;
  }
  const containerRect = previewImg.parentElement.getBoundingClientRect();
  const imgRect = previewImg.getBoundingClientRect();
  focusMarker.hidden = false;
  focusMarker.style.left = `${imgRect.left - containerRect.left + focusPoint.x * imgRect.width}px`;
  focusMarker.style.top = `${imgRect.top - containerRect.top + focusPoint.y * imgRect.height}px`;
}

previewImg.addEventListener('click', (event) => {
  if (!previewImg.naturalWidth) {
    return;
  }
  const rect = previewImg.getBoundingClientRect();
  focusPoint = {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
  updateFocusMarker();
  schedulePreview();
});
previewImg.addEventListener('load', updateFocusMarker);
window.addEventListener('resize', updateFocusMarker);

// The subject box outlines the painted matte's bounds — the Photos app's
// subject rectangle, derived from the mask rather than detected (detection
// needs ML or capture-time depth; neither exists here). Sampled every 2 px:
// the matte canvas is small and this runs once per stroke.
function updateSubjectBox() {
  const box = document.getElementById('matteSubjectBox');
  const width = matteCanvas.width;
  const height = matteCanvas.height;
  if (!hasMatte || width === 0 || height === 0) {
    box.hidden = true;
    return;
  }
  const painted = matteCanvas.getContext('2d').getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      if (painted[(y * width + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.style.left = `${minX}px`;
  box.style.top = `${minY}px`;
  box.style.width = `${maxX - minX + 1}px`;
  box.style.height = `${maxY - minY + 1}px`;
}

function schedulePreview() {
  if (converting || !selectedFile || !conversionInput) {
    return;
  }
  const adjustments = readAdjustments();
  // Back to defaults: with a preview on screen, refresh it to the plain
  // conversion instead of leaving the last adjusted frame stale (dial at f16
  // must visibly restore the sharp image). No preview yet → the Convert
  // button is the plain path's home.
  if (!adjustments && !previewUrl) {
    return;
  }
  clearTimeout(previewTimer);
  const id = ++previewId;
  previewTimer = setTimeout(async () => {
    if (id !== previewId || converting || !conversionInput) {
      return;
    }
    try {
      const blob = await convertHeic(conversionInput, {
        to: 'jpeg',
        quality: 0.72,
        maxWidth: 480,
        ...(adjustments ? { adjustments } : {}),
      });
      if (id !== previewId || converting) {
        return;
      }
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
      previewUrl = URL.createObjectURL(blob);
      previewHint.hidden = true;
      previewImg.style.display = 'block';
      previewImg.src = previewUrl;
      outputMeta.hidden = false;
      outFormat.textContent = 'JPEG (live preview 480 px)';
      outSize.textContent = formatBytes(blob.size);
    } catch {
      // The preview is informational: a failed preview never blocks anything.
    }
  }, 350);
}

// The old "no depth source" hint is gone: the dial now grades from the file's
// own depth plane, so there is no matte-gated empty state to explain.

uniformSweepEl.addEventListener('change', () => {
  schedulePreview();
});

// Paints the editable center-ellipse subject matte (the "Starting guess").
// Returns false when the matte canvas is not sized yet (the base preview has
// not loaded), so the caller can skip the paint.
// A guess, not detection — subject segmentation needs ML or capture-time
// depth, neither of which exists in an exported HEIC.
function paintStartingGuessMatte() {
  if (matteCanvas.width === 0 || matteCanvas.height === 0) {
    return false;
  }
  const mctx = matteCanvas.getContext('2d');
  mctx.clearRect(0, 0, matteCanvas.width, matteCanvas.height);
  mctx.fillStyle = 'rgba(255, 255, 255, 1)';
  mctx.beginPath();
  mctx.ellipse(
    matteCanvas.width / 2,
    matteCanvas.height / 2,
    matteCanvas.width * 0.38,
    matteCanvas.height * 0.45,
    0,
    0,
    Math.PI * 2
  );
  mctx.fill();
  hasMatte = true;
  return true;
}

for (const el of [blurEl, brightnessEl, contrastEl, saturationEl]) {
  el.addEventListener('input', () => {
    updateAdjustmentLabels();
    schedulePreview();
  });
}

// The matte panel's base preview: a small source conversion so the user can
// see what they are marking. The canvas overlays the img 1:1, so painted
// coordinates ARE the mask's own pixels (the library scales the mask onto
// the target raster).
function loadMatteBase(input) {
  matteWrap.hidden = false;
  clearMattePaint();
  const id = conversionId;
  convertHeic(input, { to: 'jpeg', quality: 0.7, maxWidth: 480 })
    .then((blob) => {
      if (id !== conversionId) {
        return;
      }
      if (matteUrl) {
        URL.revokeObjectURL(matteUrl);
      }
      matteUrl = URL.createObjectURL(blob);
      matteBaseImg.src = matteUrl;
      matteBaseImg.onload = () => {
        if (id !== conversionId) {
          return;
        }
        matteBaseImg.style.display = 'block';
        matteCanvas.width = matteBaseImg.clientWidth;
        matteCanvas.height = matteBaseImg.clientHeight;
      };
    })
    .catch(() => {
      if (id !== conversionId) {
        return;
      }
      // The matte panel is auxiliary: a failed base preview leaves it hidden.
      matteWrap.hidden = true;
    });
}

function clearMattePaint() {
  hasMatte = false;
  const mctx = matteCanvas.getContext('2d');
  mctx.clearRect(0, 0, matteCanvas.width, matteCanvas.height);
  updateSubjectBox();
}

function paintAt(event) {
  const rect = matteCanvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * matteCanvas.width;
  const y = ((event.clientY - rect.top) / rect.height) * matteCanvas.height;
  const mctx = matteCanvas.getContext('2d');
  mctx.fillStyle = 'rgba(255, 255, 255, 1)';
  mctx.beginPath();
  mctx.arc(x, y, 24, 0, Math.PI * 2);
  mctx.fill();
  hasMatte = true;
}

matteCanvas.addEventListener('pointerdown', (event) => {
  mattePainting = true;
  matteCanvas.setPointerCapture(event.pointerId);
  paintAt(event);
});
matteCanvas.addEventListener('pointermove', (event) => {
  if (mattePainting) {
    paintAt(event);
  }
});
matteCanvas.addEventListener('pointerup', () => {
  mattePainting = false;
  updateSubjectBox();
  // Painting the matte changes the depth source — the preview must follow.
  schedulePreview();
});
// Starting guess: one click paints the editable center-ellipse matte (the
// fallback depth source when the file carries none); painting refines it,
// Clear resets.
const guessMatteBtn = document.getElementById('guessMatte');
guessMatteBtn.addEventListener('click', () => {
  if (!paintStartingGuessMatte()) {
    return;
  }
  updateSubjectBox();
  schedulePreview();
});

clearMatteBtn.addEventListener('click', () => {
  clearMattePaint();
  updateSubjectBox();
  // Clearing removes the painted matte: a file with its own depth plane keeps
  // grading from it; one without falls back to the uniform sweep.
  schedulePreview();
});

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function setStatus(message, type = '') {
  statusEl.className = `status ${type}`.trim();
  statusEl.textContent = message;
}

function resetOutput() {
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  // Invalidate any pending/running live preview so a new file or conversion
  // never leaves a stale 480 px preview in the slot.
  previewId++;
  clearTimeout(previewTimer);
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
  previewImg.style.display = 'none';
  previewImg.removeAttribute('src');
  // A new file gets a fresh focus: the tap marker resets to hidden (the
  // depth pass then anchors at its own default, the image center).
  focusPoint = null;
  focusMarker.hidden = true;
  previewHint.hidden = false;
  outputMeta.hidden = true;
  download.classList.remove('enabled');
  download.removeAttribute('download');
  download.setAttribute('aria-disabled', 'true');
  download.setAttribute('href', '#');
  progressEl.style.width = '0%';
}

// Lock the form (and show Cancel) while a conversion is in flight.
function setControlsEnabled(enabled) {
  converting = !enabled;
  convertBtn.disabled = !enabled || !selectedFile;
  formatEl.disabled = !enabled;
  qualityEl.disabled = !enabled;
  maxWidthEl.disabled = !enabled;
  workerEl.disabled = !enabled;
  exifEl.disabled = !enabled;
  decoderEl.disabled = !enabled;
  matteEl.disabled = !enabled;
  // The swatch is only meaningful while the matte is checked.
  matteColorEl.disabled = !enabled || !matteEl.checked;
  colorSpaceEl.disabled = !enabled;
  blurEl.disabled = !enabled;
  brightnessEl.disabled = !enabled;
  contrastEl.disabled = !enabled;
  saturationEl.disabled = !enabled;
  cancelBtn.hidden = enabled;
}

matteEl.addEventListener('change', () => {
  matteColorEl.disabled = !matteEl.checked || convertBtn.disabled;
});

// Brands identifying a HEIF/HEIC container's `ftyp` box (ISO-BMFF): the
// HEVC-based family plus the generic containers the decoder build handles.
const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevm', 'hevs', 'mif1', 'msf1'];

// Content-level sniff: a `.heic` file name alone is not enough.
async function looksLikeHeicContainer(file) {
  if (file.size < 12) {
    return false;
  }
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const fourcc = (offset) => String.fromCharCode(...head.subarray(offset, offset + 4));
  if (fourcc(4) !== 'ftyp') {
    return false;
  }
  // Scan the `ftyp` box: major brand at offset 8, compatible brands until
  // the box end.
  const boxLength = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0;
  const end = Math.min(head.length, boxLength < 12 ? head.length : boxLength);
  for (let offset = 8; offset + 4 <= end; offset += 4) {
    if (HEIF_BRANDS.includes(fourcc(offset))) {
      return true;
    }
  }
  return false;
}

// Renders the peek panel. Values come from the file (Exif strings included),
// so every cell is built with text nodes — never innerHTML.
function renderInfoPanel(rows) {
  infoPanel.textContent = '';
  const title = document.createElement('div');
  title.className = 'info-title';
  title.textContent = 'Container info — read without booting the decoder';
  infoPanel.appendChild(title);
  for (const [label, value] of rows) {
    const cell = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = `${label}: `;
    cell.appendChild(strong);
    cell.appendChild(document.createTextNode(value));
    infoPanel.appendChild(cell);
  }
  infoPanel.hidden = false;
}

// Container peek (the N3 metadata surface): the lazy inspector chunk reports
// dimensions, orientation policy, transform presence, image count, gain-map
// presence, brand, and the Exif summary — no decoder boot. Fail-safe by
// contract: a failed chunk fetch or an unparsable container reports less or
// nothing, and the peek must never block the conversion UI.
async function peekContainer(input, extraRows) {
  const id = conversionId;
  let info;
  try {
    info = await getHeicInfo(input);
  } catch {
    return; // informational only — the conversion path is untouched
  }
  if (id !== conversionId) {
    return; // superseded while the inspector chunk was loading
  }
  const rows = [...extraRows];
  rows.push(['Dimensions', `${info.width} × ${info.height}`]);
  rows.push(['Brand', info.brand]);
  rows.push([
    'Orientation',
    info.orientation !== undefined && info.orientation !== 1
      ? `${info.orientation} (pending)`
      : info.hasTransform
        ? 'applied at decode'
        : 'upright',
  ]);
  rows.push(['Transform (irot/imir)', info.hasTransform ? 'present' : 'none']);
  rows.push(['Image items', String(info.imageCount)]);
  rows.push(['Gain map', info.hasGainMap ? 'declared (base layer renders)' : 'none']);
  const exif = info.exif;
  if (exif) {
    const camera = [exif.make, exif.model].filter(Boolean).join(' ');
    if (camera) rows.push(['Camera', camera]);
    const exposure = [];
    if (exif.fNumber !== undefined) exposure.push(`f/${exif.fNumber}`);
    if (exif.iso !== undefined) exposure.push(`ISO ${exif.iso}`);
    if (exif.focalLength !== undefined) exposure.push(`${exif.focalLength} mm`);
    if (exif.dateTimeOriginal) exposure.push(exif.dateTimeOriginal);
    if (exif.lensModel) exposure.push(exif.lensModel);
    rows.push(['Exif', exposure.length > 0 ? exposure.join(' · ') : 'present (no summarized fields)']);
    rows.push(['GPS', exif.hasGps ? 'present' : 'none']);
  }
  renderInfoPanel(rows);
}

async function setFile(file) {
  // Invalidate in-flight conversions even when this file is rejected — a
  // stale completion must never repopulate cleared UI.
  conversionId++;
  const id = conversionId;

  const reject = (message) => {
    // Clear any previous selection so the UI cannot keep acting on a stale file.
    selectedFile = null;
    conversionInput = null;
    fileMeta.hidden = true;
    infoPanel.hidden = true;
    matteWrap.hidden = true;
    if (matteUrl) {
      URL.revokeObjectURL(matteUrl);
      matteUrl = null;
    }
    convertBtn.disabled = true;
    fileInput.value = ''; // allow re-selecting the same file later
    resetOutput();
    setStatus(message, 'error');
  };

  const name = file.name.toLowerCase();
  const isHeicName = name.endsWith('.heic') || name.endsWith('.heif');
  const isLivpName = name.endsWith('.livp');
  if (!isHeicName && !isLivpName) {
    reject('Please select a .heic, .heif, or .livp file.');
    return;
  }

  // The conversion target + any Live Photo facts for the peek panel.
  let input = file;
  let extraRows = [];
  let readyNote = '';

  if (isLivpName) {
    // `isLivp` is the library's structural verdict over a validated central
    // directory — a name is not enough, and malformed archives come back false
    // rather than throwing.
    const livp = await isLivp(file).catch(() => false);
    if (id !== conversionId) {
      return; // superseded while the archive was being read
    }
    if (!livp) {
      reject('That file is not a Live Photo archive (.livp).');
      return;
    }
    let parts;
    try {
      parts = await heicFromLivp(file);
    } catch (error) {
      if (id !== conversionId) {
        return;
      }
      const message = error instanceof Error ? error.message : 'unknown error';
      reject(`Live Photo extraction failed: ${message}`);
      return;
    }
    if (id !== conversionId) {
      return;
    }
    input = parts.heic;
    extraRows.push(['Live Photo', parts.mov ? 'still + video unwrapped' : 'still unwrapped (no video entry)']);
    if (parts.contentIdentifier) {
      extraRows.push(['Content identifier', parts.contentIdentifier]);
    }
    readyNote = 'Live Photo still extracted. ';
  } else {
    let looksLikeHeic;
    try {
      looksLikeHeic = await looksLikeHeicContainer(file);
    } catch {
      looksLikeHeic = false;
    }
    if (id !== conversionId) {
      return; // superseded while the header was being read
    }
    if (!looksLikeHeic) {
      reject('That file does not look like a HEIC/HEIF image (no HEIF ftyp header).');
      return;
    }
  }

  selectedFile = file;
  conversionInput = input;
  metaName.textContent = file.name;
  metaSize.textContent = formatBytes(file.size);
  fileMeta.hidden = false;
  resetOutput();
  setControlsEnabled(true);
  setStatus(`File ready. ${readyNote}Choose output settings and convert.`);
  peekContainer(input, extraRows);
  loadMatteBase(input);
}

// Clicks are handled natively by the `<label for="fileInput">` wrapper — a
// JS click handler would double-open the picker, and `role=button` clicks
// alone are untrusted gestures on WebKit.
dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
});

dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('dragging');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('dragging');
});

dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  const file = event.dataTransfer?.files?.[0];
  if (file) setFile(file);
});

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) setFile(file);
});

formatEl.addEventListener('change', () => {
  qualityWrap.hidden = !['jpeg', 'webp', 'avif'].includes(formatEl.value);
});

qualityEl.addEventListener('input', () => {
  qualityVal.textContent = `${Math.round(Number(qualityEl.value) * 100)}%`;
});

convertBtn.addEventListener('click', async () => {
  if (!selectedFile || !conversionInput) return;

  const id = ++conversionId;
  resetOutput();
  setControlsEnabled(false);
  setStatus('Converting...', '');

  const format = formatEl.value;
  const quality = Number(qualityEl.value);
  const maxWidth = Number(maxWidthEl.value);
  const useWorker = workerEl.value === 'worker';

  const options = {
    to: format,
    quality,
    ...(maxWidth > 0 ? { maxWidth } : {}),
    onProgress: (percent) => {
      // A stale conversion must not keep writing to the progress bar.
      if (id !== conversionId) {
        return;
      }
      progressEl.style.width = `${Math.max(0, Math.min(100, percent)).toFixed(0)}%`;
    },
  };

  // EXIF privacy: the select maps onto `preserveExif` — 'safe' strips GPS and
  // the standard device-identifier tags before injection (fail-closed: an
  // unverifiable strip withholds the block and warns once).
  if (exifEl.value === 'keep') {
    options.preserveExif = true;
  } else if (exifEl.value === 'safe') {
    options.preserveExif = 'safe';
  }
  // N7 escape hatch: 'auto' is the native-first default (omitted); pinning
  // libheif also restores incremental progress reporting.
  if (decoderEl.value === 'libheif') {
    options.nativeDecode = false;
  }
  // N6 render options: the matte composites the raster over the color before
  // encode; P3 tags the canvas wider (engages only when selected — the sRGB
  // default is omitted).
  if (matteEl.checked) {
    options.background = matteColorEl.value;
  }
  if (colorSpaceEl.value === 'display-p3') {
    options.colorSpace = 'display-p3';
  }
  // The sliders tune the SAME option the live preview ran through — the
  // export carries exactly what the preview showed.
  const adjustments = readAdjustments();
  if (adjustments) {
    options.adjustments = adjustments;
  }

  try {
    const result = useWorker
      ? await convertHeicInWorker(conversionInput, {
          workerUrl: new URL('./worker.js', import.meta.url),
          workerType: 'module',
          ...options,
        })
      : await convertHeic(conversionInput, options);

    // Ignore completions from stale conversions (file/settings changed mid-flight).
    if (id !== conversionId) {
      return;
    }

    objectUrl = URL.createObjectURL(result);

    previewHint.hidden = true;
    previewImg.style.display = 'block';
    previewImg.src = objectUrl;

    outputMeta.hidden = false;
    outFormat.textContent = (result.type.split('/')[1] || format).toUpperCase();
    outSize.textContent = formatBytes(result.size);

    const extMap = {
      jpeg: 'jpg',
      jpg: 'jpg',
      png: 'png',
      svg: 'svg',
      webp: 'webp',
      avif: 'avif',
    };
    const ext = extMap[format] || format;
    const baseName = selectedFile.name.replace(/\.[^/.]+$/, '') || 'converted';
    download.href = objectUrl;
    download.download = `${baseName}.${ext}`;
    download.classList.add('enabled');
    download.removeAttribute('aria-disabled');

    setStatus('Conversion complete.', 'ok');
    progressEl.style.width = '100%';
  } catch (error) {
    if (id !== conversionId) {
      return;
    }
    // Keep the full error (including cause chain) for debugging — it stays
    // local to the page.
    console.error('[heic-converter] conversion failed', error);
    const message =
      error instanceof Error ? error.message : 'Unknown conversion error';
    setStatus(`Conversion failed: ${message}`, 'error');
    progressEl.style.width = '0%';
  } finally {
    if (id === conversionId) {
      setControlsEnabled(true);
    }
  }
});

cancelBtn.addEventListener('click', () => {
  // Cooperative cancellation: bumping `conversionId` makes the in-flight
  // run's progress and result ignored when it settles — a WASM decode
  // cannot abort mid-run, so it finishes harmlessly in the background.
  conversionId++;
  progressEl.style.width = '0%';
  setControlsEnabled(true);
  setStatus('Conversion cancelled.', '');
});

setStatus('Select a HEIC or Live Photo file to begin.');
