import {
  convertHeic,
  convertHeicInWorker,
  createPortraitPreview,
  decodeHeic,
  decodeHeicDepth,
  decodeHeicMatte,
  getHeicInfo,
} from './dist/index.mjs';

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
const portraitModeEl = document.getElementById('portraitMode');
const portraitApertureEl = document.getElementById('portraitAperture');
const portraitApertureVal = document.getElementById('portraitApertureVal');
const portraitNoteEl = document.getElementById('portraitNote');
const portraitBokehEl = document.getElementById('portraitBokeh');
const portraitFocusAutoEl = document.getElementById('portraitFocusAuto');
const portraitFocusEl = document.getElementById('portraitFocus');
const portraitFocusVal = document.getElementById('portraitFocusVal');
const portraitSourceEl = document.getElementById('portraitSource');
const portraitSourceClearBtn = document.getElementById('portraitSourceClear');
const portraitSourceNoteEl = document.getElementById('portraitSourceNote');
const portraitLiveBtn = document.getElementById('portraitLiveBtn');
const portraitLiveCanvas = document.getElementById('portraitLiveCanvas');
const convertBtn = document.getElementById('convert');
const cancelBtn = document.getElementById('cancel');
const progressEl = document.getElementById('progress');
const statusEl = document.getElementById('status');
const previewHint = document.getElementById('previewHint');
const previewImg = document.getElementById('previewImg');
const outputMeta = document.getElementById('outputMeta');
const outFormat = document.getElementById('outFormat');
const outSize = document.getElementById('outSize');
const download = document.getElementById('download');

/** @type {File | null} */
let selectedFile = null;
/** @type {File | null} */
let portraitSourceFile = null;
/** @type {string | null} */
let objectUrl = null;
/** @type {import('./dist/index.mjs').PortraitPreviewSession | null} */
let liveSession = null;
// Monotonic run id: a new selection invalidates in-flight conversions, so
// stale results never overwrite the current UI.
let conversionId = 0;
// Portrait controls are enabled only after the selected file is confirmed to
// carry a depth auxiliary map (getHeicInfo is pure JS and needs no WASM boot).
let portraitAvailable = false;
// Avoid repeating the same inspection-failure warning on every file selection;
// reset once inspection succeeds again.
let lastInspectWarningKey = null;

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

function formatAperture(value) {
  return `f/${Number(value).toFixed(1).replace(/\.0$/, '')}`;
}

function setApertureText(value) {
  const label = formatAperture(value);
  portraitApertureVal.textContent = label;
  portraitApertureEl.setAttribute('aria-valuetext', label);
}

function disposeLivePreview() {
  if (liveSession) {
    liveSession.dispose();
    liveSession = null;
  }
  portraitLiveCanvas.style.display = 'none';
}

function setFocusText() {
  if (portraitFocusAutoEl.checked) {
    portraitFocusVal.textContent = 'Auto';
    portraitFocusEl.setAttribute('aria-valuetext', 'Auto');
    return;
  }
  const label = Number(portraitFocusEl.value).toFixed(2);
  portraitFocusVal.textContent = label;
  portraitFocusEl.setAttribute('aria-valuetext', label);
}

function renderLivePreviewIfActive() {
  if (!liveSession) return;
  liveSession.render({
    aperture: Number(portraitApertureEl.value),
    focus: portraitFocusAutoEl.checked ? undefined : Number(portraitFocusEl.value),
  });
}

function syncPortraitExtraControls(enabled) {
  const active = enabled && portraitAvailable && portraitModeEl.value === 'on';
  portraitApertureEl.disabled = !active;
  portraitBokehEl.disabled = !active;
  portraitFocusAutoEl.disabled = !active;
  portraitFocusEl.disabled = !active || portraitFocusAutoEl.checked;
  portraitSourceEl.disabled = !active;
  portraitSourceClearBtn.disabled = !active || !portraitSourceFile;
  portraitLiveBtn.disabled = !active;
}

function resetPortraitState(
  note = 'Drop an iPhone Portrait HEIC with a depth map to add depth-driven background blur.'
) {
  disposeLivePreview();
  portraitAvailable = false;
  portraitSourceFile = null;
  portraitSourceEl.value = '';
  portraitSourceNoteEl.textContent = '';
  portraitModeEl.value = 'off';
  portraitModeEl.disabled = true;
  portraitFocusAutoEl.checked = true;
  setFocusText();
  syncPortraitExtraControls(false);
  portraitNoteEl.textContent = note;
}

function formatConversionError(error) {
  const raw = error instanceof Error ? error.message : 'Unknown conversion error';
  const firstLine = raw.split('\n', 1)[0].trim() || 'Unknown conversion error';
  const code =
    error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const chunkLoad =
    code === 'module_load_failed' ||
    code === 'max_bytes_load_failed' ||
    code === 'worker_load_failed' ||
    /Failed to load .*chunk/i.test(firstLine);
  return chunkLoad
    ? 'A required code file could not be loaded. Reload the page if assets were incomplete, then retry.'
    : firstLine;
}

function applyPortraitInfo(info, inspectError) {
  if (inspectError != null) {
    const warningKey = inspectError.code ?? 'unknown';
    if (lastInspectWarningKey !== warningKey) {
      console.warn('[heic-converter] depth inspection failed', inspectError);
      lastInspectWarningKey = warningKey;
    }
    const loadFailure =
      inspectError.code === 'module_load_failed' || inspectError.code === 'inspect_load_failed';
    resetPortraitState(
      loadFailure
        ? 'Could not load the depth-inspection code — portrait blur is unavailable. Reload if the page assets were incomplete.'
        : 'Could not inspect this file for a depth map — portrait blur is unavailable.'
    );
    return;
  }
  lastInspectWarningKey = null;
  if (info === null) {
    resetPortraitState(
      'Could not read this file\'s depth information — portrait blur is unavailable.'
    );
    return;
  }
  if (!info.hasDepth) {
    resetPortraitState('No depth map in this file — portrait blur is unavailable.');
    return;
  }
  portraitAvailable = true;
  portraitModeEl.value = 'off';
  portraitModeEl.disabled = false;
  portraitApertureEl.disabled = true;
  const depth = info.depth;
  const details = [];
  if (depth) {
    details.push(`${depth.width}×${depth.height} depth map`);
    if (depth.bitDepth) details.push(`${depth.bitDepth}-bit`);
    if (depth.simulatedAperture) {
      details.push(`recorded ${formatAperture(depth.simulatedAperture)} on the phone`);
    }
  }
  if (info.matteTypes?.length) {
    details.push(`${info.matteTypes.length} matte(s)`);
  }
  portraitNoteEl.textContent =
    `Depth map detected${details.length ? ` (${details.join(', ')})` : ''}.`;
}

function resetOutput() {
  disposeLivePreview();
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  previewImg.style.display = 'none';
  previewImg.removeAttribute('src');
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
  convertBtn.disabled = !enabled || !selectedFile;
  formatEl.disabled = !enabled;
  qualityEl.disabled = !enabled;
  maxWidthEl.disabled = !enabled;
  workerEl.disabled = !enabled;
  portraitModeEl.disabled = !enabled || !portraitAvailable;
  syncPortraitExtraControls(enabled);
  cancelBtn.hidden = enabled;
}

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

async function setFile(file) {
  // Invalidate in-flight conversions even when this file is rejected — a
  // stale completion must never repopulate cleared UI.
  conversionId++;
  const id = conversionId;

  const reject = (message) => {
    // Clear any previous selection so the UI cannot keep acting on a stale file.
    selectedFile = null;
    fileMeta.hidden = true;
    convertBtn.disabled = true;
    fileInput.value = ''; // allow re-selecting the same file later
    resetOutput();
    resetPortraitState();
    setStatus(message, 'error');
  };

  const name = file.name.toLowerCase();
  const isHeic = name.endsWith('.heic') || name.endsWith('.heif');
  if (!isHeic) {
    reject('Please select a .heic or .heif file.');
    return;
  }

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

  selectedFile = file;
  metaName.textContent = file.name;
  metaSize.textContent = formatBytes(file.size);
  fileMeta.hidden = false;
  resetOutput();
  convertBtn.disabled = true;
  resetPortraitState('Checking for a depth map…');
  setStatus('Reading file…');

  let info = null;
  let inspectError = null;
  try {
    info = await getHeicInfo(file);
  } catch (error) {
    inspectError = error;
  }
  if (id !== conversionId) {
    return; // superseded while the depth map was being inspected
  }
  applyPortraitInfo(info, inspectError);
  setControlsEnabled(true);
  setStatus('File ready. Choose output settings and convert.');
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

portraitModeEl.addEventListener('change', () => {
  if (portraitModeEl.value !== 'on') {
    disposeLivePreview();
  }
  syncPortraitExtraControls(true);
});

portraitApertureEl.addEventListener('input', () => {
  setApertureText(portraitApertureEl.value);
  renderLivePreviewIfActive();
});

portraitFocusAutoEl.addEventListener('change', () => {
  setFocusText();
  syncPortraitExtraControls(true);
  renderLivePreviewIfActive();
});

portraitFocusEl.addEventListener('input', () => {
  setFocusText();
  renderLivePreviewIfActive();
});

portraitSourceEl.addEventListener('change', () => {
  disposeLivePreview();
  portraitSourceFile = portraitSourceEl.files?.[0] ?? null;
  portraitSourceNoteEl.textContent = portraitSourceFile
    ? `Using unblurred source: ${portraitSourceFile.name}`
    : '';
  syncPortraitExtraControls(true);
});

portraitSourceClearBtn.addEventListener('click', () => {
  disposeLivePreview();
  portraitSourceFile = null;
  portraitSourceEl.value = '';
  portraitSourceNoteEl.textContent = '';
  syncPortraitExtraControls(true);
});

portraitLiveBtn.addEventListener('click', async () => {
  if (!selectedFile || !portraitAvailable || portraitModeEl.value !== 'on') return;
  const id = ++conversionId;
  disposeLivePreview();
  setControlsEnabled(false);
  setStatus('Preparing live preview...');
  try {
    const primaryFile = portraitSourceFile ?? selectedFile;
    const [image, depth, matte] = await Promise.all([
      decodeHeic(primaryFile),
      decodeHeicDepth(selectedFile),
      decodeHeicMatte(selectedFile),
    ]);
    if (id !== conversionId) return;
    if (!depth) {
      setStatus('Live preview unavailable: file has no depth map.', 'error');
      return;
    }
    const session = await createPortraitPreview(image, depth, {
      matte: matte ?? undefined,
      canvas: portraitLiveCanvas,
    });
    if (id !== conversionId) {
      session.dispose();
      return;
    }
    liveSession = session;
    previewHint.hidden = true;
    previewImg.style.display = 'none';
    portraitLiveCanvas.style.display = 'block';
    renderLivePreviewIfActive();
    setStatus(
      `Live preview active (${session.renderer}${session.hasMatte ? ' + matte' : ''}). Drag aperture/focus sliders.`,
      'ok'
    );
  } catch (error) {
    if (id !== conversionId) return;
    console.error('[heic-converter] live preview failed', error);
    setStatus(`Live preview failed: ${formatConversionError(error)}`, 'error');
  } finally {
    if (id === conversionId) {
      setControlsEnabled(true);
    }
  }
});

convertBtn.addEventListener('click', async () => {
  if (!selectedFile) return;

  const id = ++conversionId;
  resetOutput();
  setControlsEnabled(false);
  setStatus('Converting...', '');

  const format = formatEl.value;
  const quality = Number(qualityEl.value);
  const maxWidth = Number(maxWidthEl.value);
  const useWorker = workerEl.value === 'worker';
  const usePortrait = portraitAvailable && portraitModeEl.value === 'on';
  const portraitOptions = usePortrait
    ? {
        aperture: Number(portraitApertureEl.value),
        ...(portraitFocusAutoEl.checked ? {} : { focus: Number(portraitFocusEl.value) }),
        ...(portraitSourceFile ? { source: portraitSourceFile } : {}),
        ...(portraitBokehEl.value === 'disc' ? { bokeh: 'disc' } : {}),
      }
    : undefined;

  const options = {
    to: format,
    quality,
    ...(maxWidth > 0 ? { maxWidth } : {}),
    ...(portraitOptions ? { portrait: portraitOptions } : {}),
    onProgress: (percent) => {
      // A stale conversion must not keep writing to the progress bar.
      if (id !== conversionId) {
        return;
      }
      progressEl.style.width = `${Math.max(0, Math.min(100, percent)).toFixed(0)}%`;
    },
  };

  try {
    const result = useWorker
      ? await convertHeicInWorker(selectedFile, {
          workerUrl: new URL('./worker.js', import.meta.url),
          workerType: 'module',
          ...options,
        })
      : await convertHeic(selectedFile, options);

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
    setStatus(`Conversion failed: ${formatConversionError(error)}`, 'error');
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

setStatus('Select a HEIC file to begin.');
