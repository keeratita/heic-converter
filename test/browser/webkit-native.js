// The native-decode E2E page. The harness (test-playwright-webkit.mjs) owns
// request tracking and assertions; this page only runs the two operations the
// harness needs and reports them back:
//
//   probeNative()  — does this realm's createImageBitmap decode HEIC at all?
//                    (There is no HEIC-support API; trying IS the probe.)
//   convertAuto()  — convert a real fixture with nativeDecode: 'auto'.
//
// On a native-capable realm (Safari/WebKit on macOS) the conversion must
// complete WITHOUT the WASM decoder ever loading — that is the payload win
// the feature exists for, and the harness proves it by watching requests.
import { convertHeic } from '/dist/index.mjs';

const FIXTURE = '/test/fixtures/example.heic';

async function fetchFixture() {
  const res = await fetch(FIXTURE);
  if (!res.ok) throw new Error(`fixture fetch failed: ${res.status}`);
  return res.blob();
}

window.__webkitNative = {
  async probeNative() {
    let blob;
    try {
      blob = await fetchFixture();
    } catch (error) {
      // An infrastructure failure (fixture fetch, server, build), NOT a
      // capability verdict — the harness reports this distinctly so a failed
      // run never points at WebKit when the page/server/fixture is broken.
      return {
        capable: false,
        setupError: error instanceof Error ? error.message : String(error)
      };
    }
    try {
      const bitmap = await createImageBitmap(blob);
      const dims = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      return { capable: true, dims };
    } catch (error) {
      // A genuine createImageBitmap refusal: the realm lacks a native HEIC
      // decoder (or this particular file — both are capability verdicts).
      return { capable: false, reason: error instanceof Error ? error.message : String(error) };
    }
  },

  async convertAuto() {
    const blob = await fetchFixture();
    const out = await convertHeic(blob, { to: 'png', nativeDecode: 'auto' });
    // The output must be a decodable image of the fixture's shape — the same
    // discipline the sandbox suite applies (blob size alone proves nothing).
    const url = URL.createObjectURL(out);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('output image failed to load'));
        img.src = url;
      });
      return { type: out.type, size: out.size, width: img.naturalWidth, height: img.naturalHeight };
    } finally {
      URL.revokeObjectURL(url);
    }
  },
};

document.getElementById('status').textContent = 'ready';
