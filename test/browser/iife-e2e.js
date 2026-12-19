/**
 * IIFE/CDN E2E driver (loaded by iife.html — the page's inline-script-free
 * shape keeps the sandbox CSP's `script-src 'self'` honest).
 *
 * 1. Zero-config: `HeicConverter.convertHeic` with no decoder options — the
 *    artifact must resolve `heic-decoder.wasm` as its sibling via esbuild's
 *    load-time `document.currentScript` capture.
 * 2. Decoder-injection override: `new HeicConverter.LibheifDecoder({ locateFile })`
 *    — the documented custom-hosting escape hatch.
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

    finish(null);
  } catch (error) {
    finish(error);
  }
})();
