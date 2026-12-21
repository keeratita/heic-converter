/**
 * IIFE/CDN E2E driver (loaded by iife.html — the page's inline-script-free
 * shape keeps the sandbox CSP's `script-src 'self'` honest).
 *
 * 1. Zero-config: `HeicConverter.convertHeic` with no decoder options — the
 *    artifact must resolve `heic-decoder.wasm` as its sibling via esbuild's
 *    load-time `document.currentScript` capture.
 * 2. Decoder-injection override: `new HeicConverter.LibheifDecoder({ locateFile })`
 *    — the documented custom-hosting escape hatch.
 * 3. Wasm-proof leg: `nativeDecode: false` forces the libheif WASM path using
 *    the sibling binary.
 * 4. Portrait renderer leg: portrait options exercise the inlined renderer
 *    chunk (f/16 stored vs f/1.4 blurred differ).
 */
/* global HeicConverter */
(async () => {
  const out = document.getElementById('out');
  const lines = [];
  const finish = (error) => {
    out.textContent = lines.join('\n');
    if (error) {
      out.dataset.error = String((error && error.message) || error);
    } else {
      out.dataset.done = 'true';
    }
  };

  try {
    if (typeof HeicConverter === 'undefined' || typeof HeicConverter.convertHeic !== 'function') {
      throw new Error('HeicConverter global missing or incomplete');
    }

    const response = await fetch('/test/fixtures/example.heic');
    if (!response.ok) throw new Error(`fixture fetch failed: ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());

    // 1. Zero-config conversion.
    const zeroConfig = await HeicConverter.convertHeic(bytes, { to: 'jpeg' });
    if (zeroConfig.type !== 'image/jpeg' || zeroConfig.size === 0) {
      throw new Error(`zero-config conversion produced ${zeroConfig.type} size=${zeroConfig.size}`);
    }
    lines.push(`zero-config ok type=${zeroConfig.type} size=${zeroConfig.size}`);

    // 2. Decoder-injection override (custom hosting recipe).
    const decoder = new HeicConverter.LibheifDecoder({
      locateFile: () => '/dist/heic-decoder.wasm',
    });
    try {
      const injected = await HeicConverter.convertHeic(bytes, { to: 'png', decoder });
      if (injected.type !== 'image/png' || injected.size === 0) {
        throw new Error(`injection conversion produced ${injected.type} size=${injected.size}`);
      }
      lines.push(`injection ok type=${injected.type} size=${injected.size}`);
    } finally {
      decoder.free();
    }

    // 3. Wasm-proof leg: pin `nativeDecode: false` so the libheif path runs
    //    deterministically and the sibling `heic-decoder.wasm` MUST be fetched
    //    — the Node-side harness tracks the request URLs and asserts the
    //    sibling resolution. (The zero-config leg above only proves wasm
    //    resolution on realms without a native HEIC decoder; on a native-
    //    capable realm it completes without touching the WASM.)
    const forced = await HeicConverter.convertHeic(bytes, {
      to: 'jpeg',
      nativeDecode: false,
    });
    if (forced.type !== 'image/jpeg' || forced.size === 0) {
      throw new Error(`wasm-proof conversion produced ${forced.type} size=${forced.size}`);
    }
    lines.push(`wasm-proof ok type=${forced.type} size=${forced.size}`);
    out.dataset.wasmLegDone = 'true';

    // 4. Portrait renderer leg: the IIFE inlines the lazy renderer chunk, so
    //    a depth-bearing fixture must convert with portrait options too.
    const portraitResponse = await fetch('/test/fixtures/portrait-depth.heic');
    if (!portraitResponse.ok) {
      throw new Error(`portrait fixture fetch failed: ${portraitResponse.status}`);
    }
    const portraitBytes = new Uint8Array(await portraitResponse.arrayBuffer());
    const stored = await HeicConverter.convertHeic(portraitBytes, {
      to: 'png',
      nativeDecode: false,
      portrait: { aperture: 16 },
    });
    const blurred = await HeicConverter.convertHeic(portraitBytes, {
      to: 'png',
      nativeDecode: false,
      portrait: { aperture: 1.4 },
    });
    if (stored.type !== 'image/png' || blurred.type !== 'image/png' || stored.size === 0 || blurred.size === 0) {
      throw new Error(`portrait IIFE conversion produced ${stored.type}/${stored.size} and ${blurred.type}/${blurred.size}`);
    }
    const storedBytes = new Uint8Array(await stored.arrayBuffer());
    const blurredBytes = new Uint8Array(await blurred.arrayBuffer());
    if (storedBytes.length === blurredBytes.length && storedBytes.every((b, i) => b === blurredBytes[i])) {
      throw new Error('portrait IIFE conversion: f/16 and f/1.4 outputs are identical');
    }
    lines.push(`portrait ok stored=${stored.size} blurred=${blurred.size}`);

    finish(null);
  } catch (error) {
    finish(error);
  }
})();
