import { defineConfig } from 'tsup';

/**
 * The CDN/IIFE build — run sequentially AFTER the primary build
 * (`npm run build` = `tsup && tsup --config tsup.iife.config.ts && node
 * build-scripts/compress-wasm.mjs`). Separate config on purpose: the primary
 * pass owns `clean: true` + `publicDir` (the wasm copy), and this pass must
 * not fight them — `splitting: false` (esbuild only code-splits ESM; an IIFE
 * cannot emit chunk files, so every lazy module is INLINED into the single
 * artifact — measured 69.8 KB raw / 23.6 KB gz), `dts: false` (types ship
 * from the primary pass), `clean: false` (the primary pass already cleaned),
 * and no `publicDir`.
 *
 * **Wasm location — esbuild's native IIFE shim.** The committed Emscripten
 * glue resolves the binary via `new URL("heic-decoder.wasm", import.meta.url)`.
 * esbuild's IIFE output replaces `import.meta` with a load-time script-URL
 * capture: `document.currentScript` is read ONCE at bundle evaluation (valid
 * during synchronous script evaluation) and `import.meta.url` becomes
 * `currentScript.src` with a `new URL("<entry>", document.baseURI)` fallback
 * (verified in the artifact — no unresolved `import.meta` survives). The
 * sibling-file layout (`dist/index.iife.js` + `dist/heic-decoder.wasm`, the
 * jsDelivr/unpkg shape) therefore resolves with ZERO configuration. Custom
 * hosting overrides via decoder injection (`new
 * HeicConverter.LibheifDecoder({ locateFile })` / `wasmBinary`) — documented
 * in the README; no new public option.
 *
 * The glue's Node branch (`ENVIRONMENT_IS_NODE`, `createRequire`,
 * `require("node:fs")`, `import("module")` — esbuild rewrote `node:module`)
 * is inert in browsers: the guard reads `globalThis.process?.versions?.node`
 * and `process` is undefined there. The eval-scan stays clean (the CSP
 * story holds: no `eval(`/`new Function(` — `-s DYNAMIC_EXECUTION=0` in the
 * WASM build is the guarantee; `bundle.test.ts` scans this artifact too).
 *
 * Scope: MAIN-THREAD API only. The worker entry points still require a
 * module worker script — a worker cannot import the package's ESM worker
 * script from this single file (the README states the caveat).
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['iife'],
  globalName: 'HeicConverter',
  outExtension: () => ({ js: '.iife.js' }),
  splitting: false,
  dts: false,
  clean: false,
  // The primary build already cleaned dist/ and copied the wasm beside it.
  minify: 'terser',
  terserOptions: { compress: { passes: 3 }, mangle: { eval: false } },
  treeshake: true,
  // The wasm binary is fetched by URL at runtime — never inlined.
  external: ['heic-decoder.wasm'],
  sourcemap: false,
});
