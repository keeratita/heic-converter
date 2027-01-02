# @keeratita/heic-converter

A modern, lightweight TypeScript library to convert `.heic` and `.heif` images to standard web formats (JPEG, PNG, WebP, AVIF, SVG) client-side in the browser or on the backend in Node.js.

Designed specifically for environments with strict **Content Security Policy (CSP)** rules, it is built with WebAssembly compiled **without** dynamic code execution (`eval()` or `new Function()`).

---

## Features

- **CSP Compliant**: Emscripten glue code is compiled with `-s DYNAMIC_EXECUTION=0`. Safe to run without `'unsafe-eval'`.
- **Dependency Injection Architecture**: Swap the decoder module easily by implementing a simple `IHeicDecoder` interface.
- **Optimized Performance**: A fresh decoder instance is created and released per conversion — memory is reclaimed promptly and concurrent conversions never share mutable WASM state. `convertMany({ reuseDecoders: true })` amortizes WASM init across batch items.
- **Isomorphic / Universal**: Runs in Node.js (decoding) and browser (decoding & canvas-based encoding).
- **No Bloat**: Zero external production dependencies. Small footprint.
- **Format Support**: Convert to `jpeg` (with quality configuration), `png`, `webp`, `avif`, and `svg` (the encoded raster wrapped in an SVG document). AVIF degrades gracefully with a clear `format_unsupported` error where the canvas cannot encode it.
- **Resize & Crop**: Downscale with `maxWidth`/`maxHeight` or apply a uniform `scale` factor; cut any region with `crop` (in display pixels, composed with orientation).
- **EXIF-Orientation Aware**: Images stored rotated with an EXIF orientation flag come out upright, matching what viewers display. Opt out with `applyOrientation: false`.
- **Metadata Preservation**: `preserveExif: true` keeps the source EXIF block in JPEG (APP1) and PNG (`eXIf`) output; raw-decode consumers get the block via `DecodedImage.exif`. `preserveExif: 'safe'` is the privacy preset — same injection with GPS coordinates and the standard EXIF owner/serial/unique-id identifiers stripped.
- **EXIF Editing & Privacy Stripping**: `exif` rewrites common camera tags in place (f-number, exposure time, ISO, focal length, timestamps, camera/lens names) and strips GPS or standard EXIF identifier tags before the block is injected into JPEG/PNG output.
- **Batch Conversion**: Convert many images at once with bounded concurrency via `convertMany` — with per-item results (`continueOnError`) and pooled decoders (`reuseDecoders`) for large batches.
- **Raw Pixel Decoding**: `decodeHeic()` returns the `DecodedImage` (RGBA pixels, raw EXIF block, pending orientation) with no encode stage — one-shot lifecycle management for pipelines that want pixels rather than files (WebGL, custom encoders, Node-side toolchains). `decodeHeicAll()` returns every top-level image of a container (burst-shaped HEIC collections), primary first. `decodeHeicMatte()` decodes Apple's portrait effects matte or a named semantic auxiliary matte (`DecodedMatte | null`).
- **Portrait Depth, Matte & Aperture Blur**: `decodeHeicDepth()` decodes the depth/disparity auxiliary channel of iPhone Portrait HEICs to raw samples plus scale/representation metadata (`DecodedDepth | null`), in browsers and Node.js; `decodeHeicMatte()` decodes the portrait effects matte or a named semantic matte. `convertHeic(..., { portrait: { aperture, focus?, source?, bokeh? } })` adds depth-driven background blur with a target aperture of f/1.4–16 (`16` = stored raster) using the lazy pure-JS pyramid renderer or optional CSP-safe WebGL Vogel-disc `bokeh: 'disc'` chunk (falling back to pyramid), protected by Apple's portrait-effects matte when present. `portrait.source` supplies the paired unblurred original for bidirectional blur from sharp (`f/16`) to shallow (`f/1.4`), and `portrait.focus` selects the normalized nearness plane; `createPortraitPreview(image, depth, …)` returns a reusable interactive preview session. Without `source`, the stored primary already contains baked Portrait blur — the option only **adds** blur relative to it. `getHeicInfo()` reports `hasDepth`, a fail-safe depth summary (`HeicDepthSummary`), and linked Apple matte URIs (`matteTypes`) without booting WASM.
- **Web Worker Helpers**: Offload single conversions (`convertHeicInWorker`) or whole batches (`convertManyInWorker`) to Web Workers to keep the UI thread responsive — live workers are reused across batch items, not booted per file.
- **Native Decode by Default**: conversions decode with the platform's HEIC stack (`createImageBitmap` on Safari/iOS, Edge, Windows) first — skipping the ~240 KB gzipped WASM payload and its glue chunk on HEIC-capable hosts, where it is also ~4× faster; hosts without native HEIC support fall back to libheif automatically (one failed native attempt per conversion — measured 0.1–0.3 ms typically, up to ~3 ms on a 24.5 MP image of ~673 ms total). `nativeDecode: false` pins libheif explicitly; any truthy `preserveExif` (incl. `'safe'`), `applyOrientation: false`, or `portrait` pins it too. Native decoding reports progress at completion only — tile-level progress remains a libheif feature.
- **Output Shapes & Cancellation**: Return Blobs, base64 data URLs, or ArrayBuffers (`output`), and cancel in-flight work with an `AbortSignal` (`signal`) — worker conversions terminate immediately.
- **Container Inspection**: `isHeic()` answers whether input bytes are a HEIC/HEIF container from the magic-byte `ftyp` scan, and `getHeicInfo()` reads coded dimensions, orientation policy, transform presence, image count, gain-map presence (the Apple UDR marker on new iPhones), depth-channel presence and summary (dimensions, bit depth, XMP scale/`SimulatedAperture`), auxiliary matte-type URIs (`matteTypes`), and the Exif metadata summary (make/model, exposure parameters, a GPS-presence verdict) via a whole-buffer signature scan — both without booting the WebAssembly decoder.
- **Live Photos**: `isLivp()` / `heicFromLivp()` unpack `.livp` archives (the ZIP Apple uses for a Live Photo's still + video) in memory — structural verdict, streaming extraction caps, and the MOV's `contentIdentifier` for pairing files that AirDrop/email re-exported under new names.
- **Target-Size Encoding**: `maxBytes` searches encoder quality within a bounded budget so output fits an upload cap; lossy formats only, best-effort when the budget is unreachable.

---

## New iPhone compatibility

As of December 2026, the decoder is built from pinned upstream sources: libheif 1.23.7 and libde265 1.1.3, cross-compiled with Emscripten 7.0.5 in CI. The `wasm-provenance` CI job rebuilds the decoder from the pinned submodules and diffs SHA-256 hashes against the committed artifacts, so the shipped bytes are verifiable against the sources they were built from.

This is verified, not asserted: a real 24.5 MP photo from an iPhone 17 Pro Max — a tiled HEVC grid with a `tmap` gain map and Apple HDR auxiliary items — decodes in ~0.7 s on a laptop and is pinned byte-for-byte in the test corpus as `test/fixtures/iphone17-pro-max-udr.heic`, with a golden row recording the exact decoded-RGBA sha256.

One honest caveat: `getHeicInfo()` reports such containers via `hasGainMap`, but the conversion path renders the **SDR base layer** — libheif 1.23.7's C API exposes no gain-map surface, so HDR highlights are not tone-mapped. The flag tells you what the file carries; the output is what the decoder can honestly produce.

In general, HEIC decode failures on recent iPhone photos are usually an outdated decoder build rather than an unsupported format. This library rebuilds against upstream, so current iPhone containers decode without waiting on a dependency bump.

---

## Choosing a HEIC library

The HEIC-on-the-web space was paved by the libraries below. This table exists to help you pick, not to crown a winner.

| Library | Bundled libheif (last npm release) | First-decode payload | CSP-safe without `unsafe-eval` | Web Worker helpers | Node.js | TypeScript types | Runtime dependencies |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `@keeratita/heic-converter` | 1.23.7 (+ libde265 1.1.3), own pinned build — current as of 2026-12 | ≈ 260 KB gz on the libheif fallback (~2.9 KB raw / 1.17 KB gz eager JS + ~15.9 KB lazy runtime JS + 3.28 KB glue + 239.8 KB wasm); ≈ 17.9 KB gz on the first conversion on native-capable hosts | Yes — no `eval()`/`new Function()` generated | Yes — `convertHeicInWorker`, `convertManyInWorker` | Yes — raw RGBA decode via `LibheifDecoder` | Yes — ships `.d.ts` typings | Zero |
| `heic2any` | ~1.17 (last release: March 2023) | ~600 KB wasm class bundle (order of magnitude) | CSP issues reported | None built in | — | — | — |
| `heic-to` | 1.22.2 (last release: October 2026) | ~647 KB brotli (gzip not measured) | CSP issues reported | None built in | — | — | — |
| `heic-convert` | libheif-js-based (last release: November 2023) | Not measured — rides on libheif-js | Not evaluated | — | Yes — Node-focused | Requested (#13) | — |
| `heic-decode` | decode-only over libheif-js (last release: July 2025) | Not measured — inherits libheif-js | Not evaluated | — | — | — | — |
| `libheif-js` | Tracks upstream — 1.23.7 (last release: December 2026) | Not measured here — upstream Emscripten build | CSP issues reported | — | — | — | — |

Good fit when…:

- `@keeratita/heic-converter`: you need strict-CSP safety, zero runtime dependencies, batch and worker helpers, and current iPhone containers in one package.
- `heic2any`: simple single conversions on projects already pinned to it.
- `heic-to`: projects already built on its browser API and its bundled libheif 1.22.2.
- `heic-convert`: Node-focused server-side conversion in projects already using it.
- `heic-decode`: minimal decode-only usage.
- `libheif-js`: when you want to track upstream libheif releases directly.

External figures are as of 2026-12, npm registry. Cells marked "—" were not evaluated in the 2026-12 research; where a payload figure is an order of magnitude or a non-gzip unit, the cell says so. Data dated 2026-12 from public registries; a PR correcting a wrong cell is always welcome.

---

## Installation

```bash
npm install @keeratita/heic-converter
```

---

## Live Demo (GitHub Pages)

Try the browser demo here:

https://keeratita.github.io/heic-converter/

The demo is auto-deployed from the `main` branch by the GitHub Actions workflow in `.github/workflows/demo-pages.yml`. It inspects HEIC metadata via `getHeicInfo()` (including `hasDepth`, depth summary, and `matteTypes`) and exposes the portrait controls — `aperture`, `focus`, an optional unblurred `source`, `bokeh`, matte protection, and live preview — alongside format/quality/resize/worker options.

---

## Usage

### 1. Browser: Simple Conversion

In the browser, you can pass a `File` or `Blob` and get a converted `Blob` back:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

// Convert input File/Blob to JPEG
const input = document.querySelector<HTMLInputElement>('#fileInput')!.files!.item(0)!;
const jpegBlob = await convertHeic(input, {
  to: 'jpeg',
  quality: 0.9,
});

// Create preview URL
const preview = document.querySelector('img');
if (preview) {
  preview.src = URL.createObjectURL(jpegBlob);
}
```

### 2. Browser: WebP Output

WebP offers excellent compression with quality configuration:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const webpBlob = await convertHeic(heicBlob, {
  to: 'webp',
  quality: 0.8,
});
```

### 3. Browser: SVG Output

SVG wraps the raster image as an embedded lossless PNG inside an SVG container:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const svgBlob = await convertHeic(heicBlob, {
  to: 'svg',
});
```

### 4. Browser: Serving and Locating WASM (Custom Assets Path)

By default, the library tries to fetch `heic-decoder.wasm` relative to the current module script path (`import.meta.url`).

If your bundler places files in a custom assets folder or CDN, you can configure the default decoder or inject a custom one:

```typescript
import { convertHeic, LibheifDecoder } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

// Create decoder with custom asset paths
const decoder = new LibheifDecoder({
  locateFile: (path, prefix) => `https://cdn.example.com/assets/${path}`,
});

// Pass the custom decoder in options
const pngBlob = await convertHeic(heicBlob, {
  to: 'png',
  decoder: decoder,
});
```

Alternatively, if you prefer to load the WASM binary manually as an `ArrayBuffer` (e.g. from an API or local bundle):

```typescript
import { convertHeic, LibheifDecoder } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const wasmResponse = await fetch('/assets/heic-decoder.wasm');
const wasmBinary = await wasmResponse.arrayBuffer();

const decoder = new LibheifDecoder({ wasmBinary });

const jpegBlob = await convertHeic(heicBlob, {
  to: 'jpeg',
  decoder: decoder,
});
```

#### Files you must serve

`dist/` is no longer a single file. The JS is code-split, so a hand-hosted deploy (copying files into an assets folder or a CDN, with no bundler rewriting specifiers) needs **all** of these, under the chunk names the build produced:

| File | Needed for |
| --- | --- |
| `index.mjs` / `index.js` | the entry (ESM / CJS) — eager facade only |
| `chunk-*.mjs` / `chunk-*.js` | the lazy shared runtime (`Messages`, validation, canvas/render, strategy, progress, batch) |
| `convert-*.mjs` / `convert-*.js` | `convertHeic`, `convertMany`, `convertHeicInWorker`, `convertManyInWorker` |
| `inspect-*.mjs` / `inspect-*.js` | `isHeic` / `getHeicInfo` |
| `livp-*.mjs` / `livp-*.js` | `isLivp` / `heicFromLivp` |
| `decode-*.mjs` / `decode-*.js` | `decodeHeic` / `decodeHeicDepth` / `decodeHeicMatte` / `decodeHeicAll` |
| `wrapper-*.mjs` / `wrapper-*.js` | `new LibheifDecoder(...)` (first async use) |
| `heic-decoder-*.mjs` / `heic-decoder-*.js` | the Emscripten glue, fetched on first decode |
| `heic-decoder.wasm` (+ `.gz` / `.br`) | the decoder binary |
| `worker-*.mjs` / `worker-*.js` | `convertHeicInWorker` / `convertManyInWorker` |
| `exif-*.mjs` / `exif-*.js` | `preserveExif: true` / `'safe'` or `exif` |
| `native-*.mjs` / `native-*.js` | the first conversion (native-first default) or `nativeDecode: true` / `'auto'` |
| `inspect-walker-*.mjs` / `inspect-walker-*.js` | `getHeicInfo` (after `inspect-*`) |
| `livp-walker-*.mjs` / `livp-walker-*.js` | `isLivp` / `heicFromLivp` (after `livp-*`) |
| `encode-budget-*.mjs` / `encode-budget-*.js` | `maxBytes` |
| `portrait-*.mjs` / `portrait-*.js` | `portrait: { aperture, focus?, source?, bokeh? }` (pure-JS depth-blur renderer) and `createPortraitPreview` fallback |
| `portrait-webgl-*.mjs` / `portrait-webgl-*.js` | `portrait.bokeh: 'disc'` and `createPortraitPreview` (WebGL Vogel-disc renderer) |

- Chunk names are **content-hashed and hard-referenced by the built chunks**, so a partial upload — or a `dist/` mixed across releases — 404s instead of degrading quietly. Deploy the whole directory per release. A failed implementation-chunk fetch rejects with `module_load_failed` (original failure on `cause`); the feature chunks keep their own load codes (`worker_load_failed`, `inspect_load_failed`, `livp_load_failed`, `max_bytes_load_failed`), while a failed Portrait renderer chunk fetch maps to `module_load_failed` naming `dist/portrait-*.mjs`.
- Serve chunks as `text/javascript`. A wrong MIME type surfaces as `worker_load_failed` from the worker APIs, and as `preserveExif` silently dropping metadata (it warns once).
- `heic-decoder.wasm` and the glue chunk come from **one** `emcc` invocation and are ABI-coupled. If you host the binary separately (`locateFile`, an artifact mirror, an immutable `/assets/heic-decoder.wasm`), re-upload *and* cache-bust it together with the glue, or instantiation fails with `decoder_init_failed`.

A bundler handles all of this: the dynamic imports are literal specifiers, so your bundler rewrites and emits the chunks for you.

#### Using a bundler (Vite, webpack, Rollup, esbuild)

The main entry is a small lazy loader: the Emscripten glue ships as a dynamic-import chunk and the `.wasm` binary is **not** inlined — you must make sure `dist/heic-decoder.wasm` is served and resolvable at runtime. Bundlers that rewrite asset URLs usually handle this automatically because the glue resolves the binary relative to its own chunk. If yours doesn't, copy the binary into your assets (the `@keeratita/heic-converter/wasm` subpath export resolves to the file itself, handy as a copy source) and point the decoder at it:

```typescript
import { convertHeic, LibheifDecoder } from '@keeratita/heic-converter';

declare const heicBlob: Blob;

// Serve a copy of @keeratita/heic-converter/dist/heic-decoder.wasm there.
const blob = await convertHeic(heicBlob, {
  decoder: new LibheifDecoder({ locateFile: () => '/assets/heic-decoder.wasm' }),
});
```

Fetching a `.gz`/`.br` variant URL directly will not work — see the compression note below.

#### Reducing the download size

The WASM binary (~645 KB, ~240 KB gzipped; ~193 KB brotli) dominates the payload; everything else is small and lazy. The entry is a **facade**: what every consumer pays up front is ~2.9 KB minified / ~1.17 KB gzipped (ESM; CJS ~3.0 KB / ~1.14 KB gz) — roughly 10× smaller than the former 31 KB / 11.5 KB gz eager graph (raw ~10.8×, gzip ~9.8× on this build). The implementation modules (`convert-*`, `inspect-*`, `livp-*`, `decode-*`, `wrapper-*`), the lazy shared runtime, the Emscripten glue, the native-decode strategy, the Web Worker transport, the EXIF injectors/editors, the container walkers, the Portrait blur renderer, and the `maxBytes` budget search are separate chunks fetched only when the matching API or option is first used. `isHeic()` fetches only the small `inspect-*` module on first call; `getHeicInfo()` adds `inspect-walker-*`; `convertHeic`/`convertMany` load `convert-*` plus the shared runtime and then the native strategy chunk, libheif glue, or EXIF/budget chunks only as that conversion needs them. `test/unit/bundle.test.ts` fails the build if one of those boundaries moves or the eager raw/gzip budgets (3,350 / 1,200 bytes) grow, so the numbers live in the tests rather than here. The decoder binary itself is unchanged by this split — 10× fewer bytes up front is a JavaScript win, not a WASM one.

On HEIC-capable hosts (Safari/iOS, Edge, Windows) the default conversion skips the WASM binary entirely — the platform decodes. Pages that instantiate decoders repeatedly (or re-instantiate after `free()`) can instead compile the WASM once and share it via `moduleOverrides.instantiateWasm` — see the recipe in [API.md](API.md#libheifdecoderoptions).

`npm run build` also emits pre-compressed copies — `dist/heic-decoder.wasm.gz` (~240 KB) and `dist/heic-decoder.wasm.br` (~193 KB) — and verifies each one decompresses back to the binary, so a corrupt sidecar cannot reach a CDN. Most static hosts and CDNs (GitHub Pages, Netlify, Vercel, Cloudflare) already compress `application/wasm` automatically when the browser sends `Accept-Encoding`; verify with:

```bash
curl -sI -H 'Accept-Encoding: br' https://your-site/heic-decoder.wasm | grep -i content-encoding
```

If your server does not compress automatically, serve the pre-compressed files with the matching `Content-Encoding` header (nginx: `gzip_static on;` / `brotli_static on;`). Do **not** point `locateFile` at a `.br`/`.gz` URL — the browser only decompresses responses tagged with `Content-Encoding`.

For long-lived caching, serve the WASM with `Cache-Control: public, max-age=31536000, immutable` and rename it per release (e.g. `heic-decoder-1.2.3.wasm` via `locateFile`) so clients pick up upgrades — and treat the binary and its glue chunk as one unit when you do, per the note above. GitHub Pages caps asset cache lifetime at 600s; put a CDN in front if that matters.

### 5. Node.js: Decoding Raw Pixel Data

Since Node.js lacks the native browser Canvas API, `convertHeic` (which relies on Canvas to encode raster formats) will throw an error on the backend.

However, you can use the `LibheifDecoder` in Node.js to retrieve the raw RGBA pixels and then encode them using libraries like `sharp` or `pngjs`:

```typescript
import fs from 'fs';
import { LibheifDecoder } from '@keeratita/heic-converter';
import sharp from 'sharp'; // external node image library

async function convertNode() {
  const heicData = new Uint8Array(fs.readFileSync('input.heic'));

  // Passing wasmBinary explicitly avoids relying on default path resolution
  // inside the package; fs.readFileSync returns a Buffer, which the option
  // accepts (it takes ArrayBuffer or any ArrayBufferView).
  const decoder = new LibheifDecoder({
    wasmBinary: fs.readFileSync(
      'node_modules/@keeratita/heic-converter/dist/heic-decoder.wasm',
    ),
  });
  await decoder.initialize();

  // Decodes to { width, height, data: Uint8ClampedArray (RGBA), orientation?, exif? }.
  // data is an independent copy — safe to use after decoder.free().
  // orientation 2-8 means the stored pixels need a rotation/flip for display
  // (convertHeic applies it automatically; raw-decode consumers must do it
  // themselves — rotate the buffer, or set the orientation tag in `exif`
  // before handing it to sharp so viewers apply it).
  // exif is the source EXIF block ("Exif\0\0" + TIFF) when the file carries
  // one — pass it to sharp.withMetadata({ exif }) to keep camera metadata.
  const { width, height, data, exif } = await decoder.decode(heicData);

  // Process raw pixels using sharp
  let pipeline = sharp(Buffer.from(data), {
    raw: { width, height, channels: 4 },
  });
  if (exif) {
    pipeline = pipeline.withMetadata({ exif: Buffer.from(exif) });
  }
  await pipeline.toFormat('jpeg').toFile('output.jpg');

  // Clean up WASM memory
  decoder.free();
}
```

One-shot alternative: `decodeHeic()` runs the same lifecycle for you (an owned decoder is initialized, decoded, and freed before the promise settles; an injected one is never freed). In Node, inject the `LibheifDecoder` configured with `wasmBinary` as above — `await decodeHeic(heicData, { decoder })` — and encode the returned `DecodedImage` with the same `sharp` pipeline.

### 6. Progress Tracking (e.g. for Large Images)

For large images, you can pass an `onProgress` callback to track the conversion progress (0% to 100%):

```typescript
import { convertHeic } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const jpegBlob = await convertHeic(heicBlob, {
  to: 'jpeg',
  onProgress: (percent) => {
    console.log(`Conversion progress: ${Math.round(percent)}%`);
    // Update progress bar UI
  }
});
```

> [!NOTE]
> The callback contract is enforced by the library: `percent` is always a finite number clamped to `0`–`100`. The `0` and intermediate values come from the **libheif path** — on native-capable hosts the default native strategy reports progress at completion only (a single `100`; `nativeDecode: false` restores incremental tile progress). The final `100` is always withheld until the whole conversion succeeded. If your callback throws, the conversion fails with a `progress_callback_failed` error naming your message — the failure is attributed to the callback instead of crashing the WASM module.

> [!TIP]
> Since the WebAssembly module runs on the main browser thread, the UI thread will be occupied during conversion. For maximum responsiveness when converting large images, it is highly recommended to run this library inside a standard JS **Web Worker** and communicate progress back to the main thread.

### 7. Resizing Images

Downscale to fit within maximum dimensions (aspect ratio is preserved, images smaller than the bounds are never upscaled):

```typescript
import { convertHeic } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const thumbnailBlob = await convertHeic(heicBlob, {
  to: 'jpeg',
  maxWidth: 800,
  maxHeight: 600,
});
```

Or apply a uniform scale factor (can also upscale):

```typescript
const halfSizeBlob = await convertHeic(heicBlob, {
  to: 'webp',
  scale: 0.5,
});
```

> [!NOTE]
> Target dimensions are validated before any decoding work: `scale`, `maxWidth`, and `maxHeight` must be positive finite numbers (otherwise an `invalid_resize` error is thrown), and the resulting target size must not exceed **16384 px** on either side — the canvas/WASM ceiling shared with the decoder's own security limits.

### 8. Orientation (EXIF) Handling

Some HEIC files are stored rotated, with the intended display rotation recorded in the EXIF orientation tag (274). Browsers, Photos, and most image viewers apply that rotation when displaying — so `convertHeic` uprights the output for you during rendering:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

// Upright according to the source's EXIF orientation (default: applyOrientation: true)
const jpeg = await convertHeic(heicFile);

// Keep the exact stored-pixel geometry instead (the pre-0.5 behavior):
const unrotated = await convertHeic(heicFile, { applyOrientation: false });
```

How it works:

- HEIF's native display-transform boxes (`irot`/`imir`) are applied by the decoder itself during `decode()` — `convertHeic` never stacks a second rotation on top, so Apple-style files are never double-rotated.
- When a file carries only the EXIF tag (the class written by tools that just rewrite metadata), `convertHeic` applies the rotation/flip via a canvas transform.
- `LibheifDecoder.decode()` returns the raw **stored** pixels and reports a pending rotation via the optional `orientation` field (EXIF semantics `1`–`8`; absent or `1` means nothing is pending). If you encode the pixels yourself (e.g. Node.js + `sharp`), apply the rotation yourself.
- A non-boolean `applyOrientation` value is refused up front with an `invalid_input` error.

### 9. Cropping

Cut a rectangle out of the image during conversion. Crop coordinates are in **post-orientation display pixels** — the geometry the image is shown in (after any EXIF/irot correction), which is what "top-left corner" means to a user. The crop is applied before `scale`/`maxWidth`/`maxHeight`, which then downscale the cropped region:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const thumbnail = await convertHeic(heicBlob, {
  to: 'jpeg',
  crop: { x: 200, y: 100, width: 640, height: 480 }, // x/y default to 0
  maxWidth: 320, // downscale the crop, not the whole image
});
```

Cropping semantics:

- `width`/`height` are required positive integers; `x`/`y` are optional non-negative integers. Malformed values fail with `invalid_crop` **before** any decoding; a rectangle that exceeds the image fails with `invalid_crop` naming the actual display size.
- Crop, orientation, and resize compose into a single canvas transform — no intermediate copies.
- With `applyOrientation: false`, crop coordinates address the **stored** pixels instead (geometry as decoded).

### 10. Output Shapes (Blob, data URL, ArrayBuffer)

By default conversions return a `Blob`. Choose another representation with `output` — the return type follows the option:

```typescript
const dataUrl = await convertHeic(heicBlob, { to: 'png', output: 'dataUrl' });
// string: "data:image/png;base64,…" — ready for <img src>

const bytes = await convertHeic(heicBlob, { to: 'webp', output: 'arrayBuffer' });
// ArrayBuffer — for uploads (fetch body), WebCodecs, custom pipelines

const blob = await convertHeic(heicBlob, { to: 'jpeg' }); // default Blob
```

`output` applies to `convertMany` and `convertManyInWorker` too (in the worker case the chosen representation travels back through the worker protocol — `arrayBuffer` results arrive as a structured-clone copy, never a base64 round-trip; a custom worker script can additionally transfer the buffer with `postMessage(msg, [msg.blob])`). Invalid values fail with `invalid_input`.

### 11. Canceling a Conversion (AbortSignal)

Pass an `AbortSignal` to cancel pending work. Cancellation is checked at stage boundaries (after input read, before/after decode, before encode), so a queued or in-flight conversion stops promptly and fails with the `aborted` code:

```typescript
import { convertHeic, convertHeicInWorker } from '@keeratita/heic-converter';

const controller = new AbortController();
setTimeout(() => controller.abort(), 2000); // give up after 2s

await convertHeic(heicBlob, { signal: controller.signal }); // fails with code 'aborted'
await convertMany(files, { signal: controller.signal }); // aborts remaining items
await convertHeicInWorker(heicBlob, { workerUrl, signal: controller.signal }); // terminates the worker
```

> [!NOTE]
> - Worker-based conversions abort **immediately**: the worker is terminated, since it runs off the main thread.
> - The synchronous WASM `decode()` on the main thread cannot be preempted mid-call — cancellation takes effect at the next boundary after it finishes.
> - In `convertMany`, an aborted batch fails with `aborted` (cancellation is the outcome you asked for, and it wins over item-failure aggregation). With `continueOnError`, already-started items record `aborted` errors per item.

### 12. Batch Conversion

Convert many images at once with bounded concurrency (default `4`). Results are returned in input order; if any conversion fails, the promise fails as soon as the failure is known with an error that identifies the failing item:

```typescript
import { convertMany } from '@keeratita/heic-converter';

declare const heicFiles: File[]; // your HEIC files/blobs

const blobs = await convertMany(heicFiles, {
  to: 'png',
  concurrency: 3,
  onProgress: (index, percent) => {
    console.log(`Image ${index}: ${Math.round(percent)}%`);
  },
});
```

Batch semantics worth knowing:

- The promise fails with the **first failure in time** (not the lowest index). All items are still allowed to finish; decoders of in-flight items are released when they settle.
- The failure is a `batch_item_failed` error carrying structured fields: `itemIndex` (0-based index of the first failing item), `itemTotal`, `failedCount` (total items that failed), and `cause` (the underlying error). The message names the failing item and, when several items failed, summarizes the count and the other errors.
- `onProgress` fires `(index, percent)` as items run. Sub-100 percentages are live and may also arrive for items that ultimately fail; the `100` event fires only for items that succeed.
- `concurrency` must be an integer between 1 and 64 (each runner boots a full WASM decoder, so runaway values are refused, not clamped); the default is `4`.

**Keeping going after failures** — with `continueOnError: true` the batch never fails for item failures. Every item runs, and you get a result entry per item in input order:

```typescript
const results = await convertMany(files, { to: 'png', continueOnError: true });
// Array<{ index: number; ok: true; result: Blob } | { index: number; ok: false; error: Error }>

const failures = results.filter((r) => !r.ok);
if (failures.length > 0) {
  console.warn(`${failures.length} file(s) failed`, failures.map((f) => f.index));
}
```

Up-front validation mistakes (bad format, bad `concurrency`, …) still fail normally — a typo is a caller bug, not an item failure.

**Pooling decoders for big batches** — by default each item gets its own decoder instance (created, WASM-initialized, freed per item). For batches much larger than the concurrency, `reuseDecoders: true` hands each batch runner one pooled instance that is reused across items — the WASM module load is amortized while the exclusive-use invariant holds (an instance never decodes two things at once):

```typescript
const blobs = await convertMany(thousandFiles, {
  to: 'webp',
  concurrency: 4,
  reuseDecoders: true, // one LibheifDecoder per runner instead of one per item
});
```

Ignored when you inject your own `decoder` (yours is used for all items, per the injection contract).

### 13. Web Worker Conversion

Run the conversion inside a Web Worker so the main thread stays responsive. Create a worker script that uses this library:

```js
// converter.worker.js
import { convertHeic } from '@keeratita/heic-converter';

self.onmessage = async (event) => {
  const { id, input, options } = event.data;
  try {
    const blob = await convertHeic(input, {
      ...options,
      onProgress: (percent) => self.postMessage({ id, type: 'progress', percent }),
    });
    // With output: 'arrayBuffer' the payload is zero-copy via a transfer list.
    self.postMessage(
      { id, type: 'result', ok: true, blob },
      blob instanceof ArrayBuffer ? [blob] : []
    );
  } catch (error) {
    console.error('[converter.worker.js] conversion failed', error);
    self.postMessage({ id, type: 'result', ok: false, error: error?.message ?? String(error) });
  }
};
```

**Protocol:** every request carries an `id` and every reply must echo it — workers are pooled, so a reply that does not match the current request is ignored and cannot settle the wrong item. Full protocol in [API.md](API.md#web-worker-protocol).

**Worker reuse:** the transport keeps live workers across batch items — one that answered a clean `ok: true` is parked and adopted by the next request instead of being booted again (workers that timed out, aborted, or errored are terminated). Your script must therefore stay request-oriented: keep `onmessage` installed and do **not** call `self.close()` after posting a result, or the next queued conversion waits out its `timeoutMs`. The script above already complies.

Then convert from the main thread:

```typescript
import { convertHeicInWorker } from '@keeratita/heic-converter';

declare const heicBlob: Blob; // your HEIC file/blob

const jpegBlob = await convertHeicInWorker(heicBlob, {
  workerUrl: new URL('./converter.worker.js', import.meta.url),
  workerType: 'module',
  to: 'jpeg',
  quality: 0.9,
  onProgress: (percent) => console.log(`${Math.round(percent)}%`),
});
```

> [!NOTE]
> - Use `workerType: 'module'` when the worker script uses ES module imports (as in the example above). The default is `'classic'`, which requires the script to be pre-bundled (e.g. by Vite or webpack) — static ES imports are not supported in classic workers.
> - `workerUrl` should be a compile-time constant; the script runs with the page's privileges.
> - Only `progress` and `result` messages are understood; any other message type is ignored — but ignored messages are counted and surfaced in timeout diagnostics (see below).
> - `decoder` cannot cross the worker boundary: passing it fails immediately with an `invalid_input` error (it is also absent from `WorkerConvertOptions` at compile time). `onProgress` and `workerUrl` are stripped from the posted message; progress is forwarded through `{ type: 'progress', percent }` messages instead.
> - Concurrent calls are bounded per worker script: calls beyond `maxConcurrentWorkers` queue and start as slots free. Must be an integer between 1 and 64 (`invalid_concurrency` otherwise). Default: `navigator.hardwareConcurrency` clamped to 1–8 (4 when unavailable).
> - `timeoutMs` (default `60000`) bounds how long the promise waits for a result; must be a finite number ≥ 0, `0` disables. The deadline starts when the call is made, so time spent queued behind `maxConcurrentWorkers` counts toward it — raise `timeoutMs` or `maxConcurrentWorkers` for very large batches. A timeout fails with a `worker_timeout` error whose message includes diagnostics — how many progress messages arrived, the last percent, and any unrecognized message type (the usual sign the worker script doesn't implement the protocol).
> - This helper is **browser-only**: it fails in Node.js, where there is no global `Worker`.

**Batch inside workers** — `convertManyInWorker` mirrors `convertMany` (input order, `batch_item_failed` aggregation or `continueOnError` per-item results) while each item runs in a worker; real concurrency is bounded by `maxConcurrentWorkers`:

```typescript
import { convertManyInWorker } from '@keeratita/heic-converter';

const blobs = await convertManyInWorker(files, {
  workerUrl: new URL('./converter.worker.js', import.meta.url),
  workerType: 'module',
  to: 'webp',
  maxConcurrentWorkers: 3,
  onProgress: (index, percent) => console.log(`Image ${index}: ${Math.round(percent)}%`),
});
```

Every option of `convertHeicInWorker` applies (`output`, `signal`, `crop`, `preserveExif`, `timeoutMs`, …); `onProgress` receives the item `index` in addition to the percent, and a mid-batch abort terminates the running workers.

### 14. Container Inspection and Target-Size Encoding

Check whether bytes are HEIC before decoding, peek at the container header without booting the decoder, and search encoder quality to fit a size cap:

```typescript
import { isHeic, getHeicInfo, convertHeic } from '@keeratita/heic-converter';

// Magic-byte check — no decoder boot, works on renamed files.
if (!(await isHeic(file))) throw new Error('Not a HEIC');

// Peek without booting the decoder: coded dims, orientation policy, and the
// Exif metadata summary (one whole-buffer signature scan over the bytes).
const info = await getHeicInfo(file);
console.log(info?.width, info?.height, info?.hasTransform, info?.imageCount);
console.log(info?.hasDepth, info?.depth?.width, info?.depth?.simulatedAperture);
console.log(info?.exif?.make, info?.exif?.model, info?.exif?.fNumber, info?.exif?.hasGps);

// Fit an upload cap: searches quality within the budget (lossy formats only).
const jpeg = await convertHeic(file, { to: 'jpeg', maxBytes: 500_000 });
```

`maxBytes` requires a lossy target (`jpeg`, `webp`, or `avif`) and returns the smallest encode it finds when the budget is unreachable.

The peek's `info.exif` summary (`HeicExifSummary` — make, model, f-number, ISO, focal length, timestamp, lens, and a `hasGps` verdict) reads the Exif item without decoding; it is absent for containers without an Exif item. `hasGps` reports `false` for a GPS-stripped file, so a `preserveExif: 'safe'` conversion output (section 15) peeks `hasGps: false` — the strip and the peek agree by construction.

### 15. Editing EXIF (f-stop, ISO, …)

Rewrite common camera tags in place and strip sensitive identifiers before metadata is injected into JPEG/PNG output:

```typescript
import { convertHeic } from '@keeratita/heic-converter';

const edited = await convertHeic(heicFile, {
  to: 'jpeg',
  preserveExif: true, // required — edits only apply to an injected block
  exif: {
    set: {
      fNumber: 2.8,
      exposureTime: '1/125', // or seconds, e.g. 0.008
      iso: 400,
      focalLength: 35,
      dateTimeOriginal: '2026:01:02 03:04:05',
      lensModel: 'Acme 24-70mm f/2.8',
      make: 'Acme',
      model: 'Acme 9 Pro',
    },
    strip: ['gps', 'serial'],
  },
});
```

**Requires a truthy `preserveExif` (`true` or `'safe'`) and JPEG/PNG output.** `exif` without `preserveExif` rejects with `invalid_input`; `exif` with `to: 'webp'`, `'avif'`, or `'svg'` rejects with `invalid_format` — both checked before the file is decoded (the default `to` is `jpeg`).

**The `preserveExif: 'safe'` preset** is the one-word privacy option: it injects the block with GPS coordinates and the standard EXIF owner/serial/unique-id identifiers stripped — no location, no device identity — while camera parameters survive. It composes with `exif`: the strip list is the union of the preset (`['gps', 'serial']`) and any explicit `strip` entries. It is best-effort privacy reduction, not a sanitizer for every metadata channel — vendor MakerNotes are proprietary and out of scope (see the strip contract below) — but it **fails closed**: when a strip cannot be fully applied or verified (malformed structure, hostile overlap, incomplete scan, unavailable chunk), the conversion withholds EXIF injection entirely rather than ship the unstripped block.

**Validation vs. best-effort:** invalid option values (unknown keys, wrong types, non-ASCII strings, out-of-range numbers, malformed `exposureTime` fractions, unknown `strip` members) reject up front with `invalid_input`. Once decoding has succeeded, an edit that cannot apply is **skipped silently** and the conversion still succeeds — metadata loss never fails an image. An edit applies only when the tag already exists in an editable TIFF type; tags are never created, removed (except GPS strip), or resized:

| Key | Tag | Type | Notes |
| --- | --- | --- | --- |
| `make`, `model` | `Make` (271), `Model` (272) in IFD0 | ASCII | New string must fit the tag's declared field (`count - 1` bytes); remainder NUL-padded |
| `exposureTime` | `ExposureTime` (33434) in Exif IFD | RATIONAL | Positive seconds (`0.008`) or a `'1/125'`-style fraction string; numeric values use 1e-4 precision |
| `fNumber` | `FNumber` (33437) in Exif IFD | RATIONAL | Aperture, e.g. `2.8`; 1e-4 precision |
| `iso` | `ISOSpeedRatings` (34855) in Exif IFD | SHORT / LONG | Positive integer; a SHORT field accepts at most `65535` (a larger value is skipped), a LONG field the full 32-bit range |
| `dateTimeOriginal` | `DateTimeOriginal` (36867) in Exif IFD | ASCII | `"YYYY:MM:DD HH:MM:SS"`; must fit the declared field |
| `focalLength` | `FocalLength` (37386) in Exif IFD | RATIONAL | Millimetres; 1e-4 precision |
| `lensModel` | `LensModel` (42036) in Exif IFD | ASCII | Must fit the declared field |

**Strip contract (`strip: ['gps']` / `['serial']`)** — best-effort privacy reduction, not a sanitizer for every metadata channel, and **fail-closed**: a strip that cannot be fully applied or verified (malformed structure, hostile overlap, incomplete scan, unavailable chunk) withholds EXIF injection entirely — shipping no metadata beats shipping unstripped metadata:

- `'gps'` zeroes the GPS IFD (entry count, entries, next-IFD pointer), the external data regions its entries referenced, and the 4-byte value field of the IFD0 GPSInfo pointer (34853). A malformed GPS structure — or a hostile block whose GPS pointer or data overlaps the TIFF header, another IFD, or another tag's data — refuses the whole GPS strip (no partial erasure) and withholds injection. An absent or zeroed pointer is a verified no-op.
- `'serial'` zeroes the payload bytes of the standard EXIF 2.3 ASCII identifier tags — `CameraOwnerName` (42032), `BodySerialNumber` (42033), `LensSerialNumber` (42037), and `ImageUniqueID` (42016) — whether inline or external, across the whole linked Exif sub-IFD chain, keeping the entry and its `count` so readers see an empty string. A tag with a different TIFF type, a non-ASCII payload, or a region failing the same overlap guard is skipped **and marks the strip unverified** — injection is withheld. Absent tags are a verified no-op.

> [!NOTE]
> Deliberate limits: the orientation tag (274) is excluded because the pipeline normalizes it to `1` for upright output; vendor **MakerNote** fields (vendor serial numbers, AF data) are proprietary and out of scope; `strip` covers the standard EXIF GPS block and identifier tags only — not XMP/IPTC or other metadata containers. Metadata edits ride the existing lazy `exif-*.mjs` chunk; if that chunk cannot be loaded, a strip request (including `'safe'`) **withholds EXIF injection entirely** (fail-closed — shipping no metadata beats shipping unstripped metadata) while a set-only request keeps the injection attempt — but the injector itself lives in that chunk, so when the chunk is unavailable no EXIF reaches the output in either case (the unedited-block outcome occurs only when the render-stage import succeeds after a transient pre-pass failure); either way one warning is logged. A strip that **cannot be verified** (malformed or unusual block structure) withholds injection too — and logs its own one-time warning, so a withheld injection never looks like a file with no Exif item. The pre-pass also skips formats whose output carries no EXIF (`webp`/`svg`/`avif`), so they never fetch the chunk nor warn. Every option applies identically in `convertMany` and the worker APIs.

### 16. Live Photos (`.livp`)

A `.livp` is the ZIP archive Apple uses for a Live Photo — the still image plus the short video. Two helpers unpack it, in memory only (no filesystem, no zip-slip surface):

```typescript
import { isLivp, heicFromLivp, isHeic, convertHeic } from '@keeratita/heic-converter';

// Structural verdict: does the input parse as a ZIP listing a .heic/.heif
// entry? Never throws for content — a malformed archive is simply false.
if (await isLivp(file)) {
  const { heic, mov, contentIdentifier } = await heicFromLivp(file);
  // Entry names are not a content guarantee — validate the still:
  if (await isHeic(heic)) {
    const jpeg = await convertHeic(heic, { to: 'jpeg', preserveExif: 'safe' });
  }
  // `mov` is the video (null when the archive carries none); `contentIdentifier`
  // pairs a still with its video across AirDrop/email re-exports that rename
  // the files.
}
```

`isLivp` is name-based over a **validated** central directory — it does not decode entry content, so a ZIP with a `.heic` entry name returns `true` even if those bytes are not HEIC; validate with `isHeic` on the extracted still. `heicFromLivp` rejects with `invalid_livp` for malformed/unreadable/oversized archives (ZIP64, encrypted, and multi-disk archives are out of scope), for an archive without a still, and for unsupported compression methods; the first `.heic`/`.heif` entry in central-directory order wins, and the first `.mov`/`.mp4` for `mov`.

Extraction is hostile-input hardened: deflate entries stream through `DecompressionStream('deflate-raw')` under a counting reader that cancels at the per-entry cap (256 MiB; declared sizes are capped up front too, so a lying size cannot blow memory), with a 512 MiB total-payload ceiling and a 64-entry cap. Stored entries are sliced directly. When `DecompressionStream('deflate-raw')` is unavailable in the realm, unpacking a deflate entry rejects with `unsupported_environment` — stored-only archives still work there. A failed fetch of the lazy `livp-*.mjs` module rejects both helpers with `module_load_failed`, and a failed `livp-walker-*.mjs` fetch with `livp_load_failed`.

`contentIdentifier` is read only from the MOV's QuickTime metadata key `com.apple.quicktime.content.identifier` (the `meta`/`keys`/`ilst` layout) — the still-image MakerNote identifier is deliberately not read, vendor MakerNotes being out of scope. It is absent when the MOV lacks the key, its metadata is malformed, or no MOV was extracted; malformed MOV metadata never fails the extraction.

### 17. Portrait Depth & Aperture Blur

Extract the depth map directly, peek at it without decoding, or add depth-driven background blur during conversion:

```typescript
import { convertHeic, decodeHeicDepth, decodeHeicMatte, getHeicInfo } from '@keeratita/heic-converter';

// Peek (no decoder boot): is there a depth map, and what does its metadata say?
const info = await getHeicInfo(file);
if (info?.hasDepth) {
  console.log(info.depth?.width, info.depth?.height, info.depth?.bitDepth);
  console.log(info.depth?.floatMinValue, info.depth?.floatMaxValue, info.depth?.simulatedAperture);
}
// Apple auxiliary matte URIs linked to the primary (independent of depth presence).
console.log(info?.matteTypes);

// Raw depth decode (browser or Node): stored samples + representation/scale metadata.
const depth = await decodeHeicDepth(file); // null when the file has no depth channel
if (depth) {
  console.log(depth.width, depth.height, depth.bitDepth, depth.representation);
  // depth.data is Uint8Array (8-bit) or Uint16Array (16-bit), raw stored samples.
}

// Add depth-driven background blur (browser conversion; pins libheif).
// Optional: focus (0=far..1=near), source (unblurred original HEIC),
// bokeh ('pyramid' default or 'disc' WebGL Vogel-disc shader with fallback).
const jpeg = await convertHeic(file, {
  to: 'jpeg',
  portrait: { aperture: 2, focus: 0.85, bokeh: 'disc' },
});

// Decode Apple's portrait effects matte (or pass { auxType } for semantic mattes).
const matte = await decodeHeicMatte(file);
```

**Portrait notes.** iPhone Portrait HEICs store a primary image that already contains the phone's default Portrait blur. Without `portrait.source`, `portrait.aperture` (finite, `[1.4, 16]`) only **adds** blur relative to that raster (`16` leaves it unchanged). Pass `portrait.source` (the paired unblurred original such as `IMG_XXXX.HEIC`) to enable full bidirectional blur from sharp (`f/16`) to shallow (`f/1.4`). When the container includes Apple's portrait effects matte (`urn:com:apple:photo:2018:aux:portraiteffectsmatte`), `convertHeic` automatically extracts it via `libheif`'s unmodified auxiliary-image API to protect foreground/hair edges; `info.matteTypes` lists all detected Apple matte URIs without booting WASM, and semantic mattes beyond the default portrait-effects matte require an explicit `decodeHeicMatte({ auxType })` call. `portrait.focus` (`[0, 1]`) adjusts the normalized nearness focus plane, `portrait.bokeh: 'disc'` uses the lazy CSP-safe WebGL Vogel-disc bokeh chunk (`dist/portrait-webgl-*.mjs`, falling back to `dist/portrait-*.mjs`), and `createPortraitPreview(image, depth, { matte, canvas })` enables instant interactive slider previews. In Node.js, use `decodeHeicDepth()` / `decodeHeicMatte()` and encode externally.

### 18. CDN / IIFE Build (`<script>` tag)

For pages without a bundler, the package ships a single-file IIFE artifact — `dist/index.iife.js` — exposing the main-thread API under the `HeicConverter` global. Every lazy module (entry orchestration modules, shared runtime, Emscripten glue, EXIF injectors/editors, native strategy, container inspector, Live Photo walker, Portrait renderer, budget search) is inlined into it; only the WASM binary stays external (~102.6 KB raw / ~33.8 KB gz for the JS):

```html
<script src="https://cdn.jsdelivr.net/npm/@keeratita/heic-converter/dist/index.iife.js"></script>
<script>
  // Zero configuration: the artifact resolves `heic-decoder.wasm` as its
  // sibling — esbuild's IIFE shim captures the script URL at load time.
  fetch('/photo.heic')
    .then((r) => r.arrayBuffer())
    .then((bytes) => HeicConverter.convertHeic(new Uint8Array(bytes), { to: 'jpeg' }))
    .then((blob) => console.log(blob.type, blob.size));
</script>
```

The sibling-file layout (`index.iife.js` + `heic-decoder.wasm` in the same directory — the jsDelivr/unpkg shape) just works. **Custom hosting** (the WASM lives elsewhere): inject a decoder with an explicit locator — the documented override, no new option:

```js
const decoder = new HeicConverter.LibheifDecoder({
  locateFile: () => 'https://my.cdn.example/decoder/heic-decoder.wasm',
});
HeicConverter.convertHeic(bytes, { to: 'jpeg', decoder }).then(console.log);
// Or skip fetching entirely: new HeicConverter.LibheifDecoder({ wasmBinary })
```

**Scope caveat**: the global covers the MAIN-THREAD API. The worker entry points (`convertHeicInWorker` / `convertManyInWorker`) still require a module worker script — a worker cannot import the package's ESM worker script from a single classic-script file. **CSP**: the same policy as the ESM build applies (`script-src` for your origin + `wasm-unsafe-eval`); the artifact contains no `eval()`/`new Function()` — the WASM build's `-s DYNAMIC_EXECUTION=0` guarantee, scanned by `test/unit/bundle.test.ts`.

---

## Content Security Policy (CSP)

To comply with strict CSP guidelines, ensure your server headers allow running WebAssembly:

```http
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:;
```

> [!NOTE]
> `'wasm-unsafe-eval'` is a CSP Level 3 directive that allows compiling and executing WebAssembly modules without opening the security risks of general JavaScript `'unsafe-eval'`.

Two additions to that header are easy to miss:

- **Serving the WASM from another origin** (`locateFile` pointing at a CDN) needs that origin in `connect-src` — the glue downloads the binary with `fetch()`/`XMLHttpRequest`, so `connect-src 'self'` blocks it and you get `decoder_init_failed` blaming the binary itself:
  ```http
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://cdn.example.com; img-src 'self' blob: data:;
  ```
- **The worker helpers** are real `Worker` scripts, so they follow `worker-src` (falling back to `script-src`). With `workerUrl` on your own origin, `worker-src 'self'` is enough; if your bundler inlines the worker as a blob URL, use `worker-src 'self' blob:`. A CSP-blocked worker surfaces as the generic `worker_failed`.
- **The IIFE/CDN artifact** (`dist/index.iife.js`, [Usage section 18](#18-cdn--iife-build-script-tag)) needs no policy of its own — it is a classic script under `script-src` and compiles WASM under the same `wasm-unsafe-eval`; serving its sibling `heic-decoder.wasm` from another origin follows the `connect-src` rule above.

---

## API Reference

The sections below are the working reference. The exhaustive version — full signatures, per-API guarantees, the worker message protocol, and the complete error catalogue — lives in **[API.md](API.md)**.

### `convertHeic(input, options?)`

Converts a HEIC image file to a standard web format.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView` (`Uint8Array`, `DataView`, …)
- **`options`**: (optional) `ConvertOptions`
  - `to`: `'jpeg' | 'jpg' | 'png' | 'webp' | 'avif' | 'svg'` (Default: `'jpeg'`; `avif` fails with `format_unsupported` where the canvas cannot encode it)
  - `quality`: `number` (0.0 to 1.0, applicable to JPEG, WebP, and AVIF. Default: `0.92`)
  - `maxBytes`: `number` (Target size of the encoded output in bytes — encoder quality is searched downward (floor `0.1`, at most 7 attempts) until the image fits; the highest-quality fitting encode wins. Lossy targets only (`png`/`svg` fail with `invalid_format`), best-effort when the budget is unreachable. Fails with `invalid_max_bytes` unless a positive integer; the budget counts EXIF injection, and `timeoutMs` covers the whole search in the worker APIs)
  - `decoder`: `IHeicDecoder` (Inject custom decoder instance)
  - `onProgress`: `(percent: number) => void` (Optional callback, receives progress percentage from `0` to `100` during decoding — on native-capable realms the native-first default reports only the final `100`; `nativeDecode: false` restores incremental tile progress)
  - `maxWidth`: `number` (Downscale to fit within this width, preserving aspect ratio. Never upscales)
  - `maxHeight`: `number` (Downscale to fit within this height, preserving aspect ratio. Never upscales)
  - `scale`: `number` (Uniform scale factor, e.g. `0.5` halves the image. Takes precedence over `maxWidth`/`maxHeight`)
  - `applyOrientation`: `boolean` (Rotate/flip the output to match the source's EXIF orientation. `irot`/`imir` transforms are already applied by the decoder and never stacked. Default: `true`)
  - `crop`: `{ x?, y?, width, height }` (Cut a rectangle in post-orientation display pixels before resize. Default: none)
  - `preserveExif`: `boolean | 'safe'` (Re-inject the source EXIF block into JPEG (APP1) / PNG (`eXIf`) output. `'safe'` additionally strips GPS coordinates and the standard EXIF owner/serial/unique-id identifiers before injection — privacy-first preservation. Plain `true` keeps private data like GPS — opt in deliberately. Any value outside `true`/`false`/`'safe'` rejects with `invalid_input`. Default: `false`. Fail-safe: unparsable encoder output, a malformed block, or an oversized payload returns the image without metadata rather than failing — as does a missing `dist/exif-*.mjs` chunk, which logs a one-time warning so a deployment problem is distinguishable from a file that simply had no Exif item)
  - `exif`: `ExifEditOptions` (Rewrite tags and strip GPS/serial identifiers in the preserved EXIF block before injection. Requires a truthy `preserveExif` (`true` or `'safe'`) — otherwise `invalid_input` — and JPEG/PNG output — `webp`/`avif`/`svg` fail with `invalid_format`; both checked up front. Bad option values reject with `invalid_input`; inapplicable edits are skipped silently at runtime. See [Usage section 15](#15-editing-exif-f-stop-iso-) and `ExifEditOptions` / `ExifEdits` in [API.md](API.md). Default: none)
  - `output`: `'blob' | 'dataUrl' | 'arrayBuffer'` (Result representation. Default: `'blob'`; see [Usage section 10](#10-output-shapes-blob-data-url-arraybuffer))
  - `signal`: `AbortSignal` (Cancel pending work; fails with `aborted`. Default: none)
  - `nativeDecode`: `boolean | 'auto'` (Decode via the platform's native HEIC stack — `createImageBitmap` on Safari/iOS, Edge, Windows — skipping the WASM payload; falls back to libheif transparently where unavailable. Native-first is the DEFAULT posture: an absent value behaves as `'auto'` — on HEIC-capable hosts that skips the entire WASM payload and decodes ~4× faster; on engines without a native HEIC decoder every conversion pays one failed `createImageBitmap` attempt (measured 0.1–0.3 ms typically, up to ~3 ms on a 24.5 MP image of ~673 ms total) before the libheif fallback, and a decode-class refusal never marks the realm. An explicit `false` pins libheif. Ignored with an injected `decoder`, any truthy `preserveExif` (incl. `'safe'`), `applyOrientation: false`, or `portrait`. Default: `'auto'`)
  - `colorSpace`: `'srgb' | 'display-p3'` (Canvas color space for the render stage — `'display-p3'` requests a P3-tagged 2D context via the context-creation settings; engines that ignore the request silently yield sRGB. Tags the canvas/encode path wider; it does NOT color-convert decoded pixel values, and whether the encoder embeds a P3 ICC profile is engine-dependent. Any value outside the union rejects with `invalid_input`. Default: `'srgb'`)
  - `background`: `string` (CSS color the raster is composited over before encode — useful for alpha-dropping formats (JPEG/WebP/AVIF) or intentional mattes. Parsed on a throwaway canvas BEFORE any decode: an unparsable value rejects with `invalid_input`. Works for every target format; the fill covers the post-transform target geometry)
  - `portrait`: `{ aperture: number; focus?: number; source?: HeicInput; bokeh?: 'pyramid' | 'disc' }` (Add depth-driven background blur from the HEIC's depth auxiliary map; `aperture` finite in `[1.4, 16]`, smaller = more added blur, `16` = stored raster unchanged; optional `focus` in `[0, 1]` selects the protected nearness plane, `source` supplies an unblurred original for bidirectional blur, and `bokeh: 'disc'` selects the WebGL Vogel-disc renderer with pyramid fallback. Additive only — the stored primary already has baked blur; pins libheif; browser-only; rejects with `no_depth` when the file has no depth map. See [Usage section 17](#17-portrait-depth--aperture-blur))
- **Returns**: `Promise<Blob>` — or `Promise<string>` / `Promise<ArrayBuffer>` with the typed `output` overloads

### `convertMany(inputs, options?)`

Converts multiple HEIC images with bounded concurrency. Results are returned in input order; fails with the first failure in time — a `batch_item_failed` error whose `message` names the failing item and whose fields describe the batch (`itemIndex` 0-based, `itemTotal`, `failedCount`, `cause`). With `continueOnError` the promise fulfills with per-item results instead.

- **`inputs`**: `Array<Blob (incl. File) | ArrayBuffer | ArrayBufferView>`
- **`options`**: (optional) `ConvertManyOptions` — same as `ConvertOptions`, except `onProgress` uses the batch signature below; plus:
  - `concurrency`: `number` (Maximum concurrent conversions; integer 1–64. Default: `4`)
  - `onProgress`: `(index: number, percent: number) => void` (Per-item progress callback; sub-100 may fire for failing items, `100` only on success)
  - `decoder`: `IHeicDecoder` (Optional. When provided, the same instance is shared by all concurrent conversions and must be safe for concurrent `decode()` calls; the library never frees an injected decoder; `reuseDecoders` is ignored)
  - `continueOnError`: `boolean` (Return per-item `{ index, ok, result | error }` entries instead of failing on the first failure. Default: `false`)
  - `reuseDecoders`: `boolean` (Hand each batch runner one pooled `LibheifDecoder` reused across items — amortizes WASM init for large batches while keeping exclusive use. Ignored when `decoder` is set. Precedence: the batch pools unless `nativeDecode` is EXPLICITLY selected (`true` / `'auto'`) and policy-eligible — default options plus `reuseDecoders: true` use the pooled libheif path (no failed native attempt per item); pinning options (`preserveExif`, `applyOrientation: false`, `portrait`) pool regardless. Default: `false`)
- **Returns**: `Promise<Blob[]>` — or `Promise<string[]>` / `Promise<ArrayBuffer[]>` with the typed `output` overloads; `Promise<ConvertItemResult[]>` with `continueOnError` (also typed by `output`)

### `decodeHeic(input, options?)`

Decodes to raw RGBA pixels with no encode stage — the `DecodedImage` contract (`{ width, height, data, orientation?, exif? }`) as a one-shot entry point. Stored pixels: `irot`/`imir` are applied by the decoder; an EXIF-only pending rotation is reported via `orientation` and left for you to apply. libheif only — the platform-native strategy is a `convertHeic` concern (native-first by default there) and does not apply to raw decode. An owned decoder is initialized, decoded, and freed before the promise settles; an injected one is never freed.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView`
- **`options`**: (optional) `DecodeOptions`
  - `decoder`: `IHeicDecoder` (Optional. Use instead of a fresh `LibheifDecoder` — e.g. one configured with `wasmBinary` in Node; never freed by the library)
  - `onProgress`: `(percent: number) => void` (Same contract as `convertHeic`: clamped 0–100, `100` only on success)
  - `signal`: `AbortSignal` (Cancel at stage boundaries; fails with `aborted`. Default: none)
- **Returns**: `Promise<DecodedImage>` — fails with `invalid_input`, `module_load_failed`, `decoder_init_failed`, `decode_failed`, `aborted`, or `progress_callback_failed`

### `decodeHeicDepth(input, options?)`

Decodes the primary image's depth auxiliary channel (iPhone Portrait disparity/depth maps) to raw stored samples with no primary decode or encode stage — returns `null` when the container has no depth channel. libheif only (works in browsers and Node); an owned decoder is initialized, decoded, and freed before the promise settles; an injected decoder must implement `decodeDepth` (otherwise `invalid_input`) and is never freed. The result (`DecodedDepth`) carries `width`, `height`, `bitDepth` (`8 | 16`), row-major `data` (`Uint8Array`/`Uint16Array`, stride padding stripped), optional libheif representation info (`representation`, `dMin`, `dMax`, `zNear`, `zFar`), optional parsed XMP `scale` (`storedFormat`/`nativeFormat`, integer/float bounds, accuracy/quality/filtered), and `simulatedAperture` when recorded. Samples are raw (no metres/disparity conversion); malformed metadata omits fields fail-safe.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView`
- **`options`**: (optional) `DecodeOptions`
  - `decoder`: `IHeicDecoder` (Optional. Must implement `decodeDepth` — e.g. a `LibheifDecoder` configured with `wasmBinary` in Node; never freed by the library)
  - `onProgress`: `(percent: number) => void` (Same contract as `convertHeic`: clamped 0–100, `100` only on success)
  - `signal`: `AbortSignal` (Cancel at stage boundaries; fails with `aborted`. Default: none)
- **Returns**: `Promise<DecodedDepth | null>` — fails with `invalid_input`, `module_load_failed`, `decoder_init_failed`, `decode_failed` (including malformed/oversized depth planes), `aborted`, or `progress_callback_failed`; resolves `null` for a valid HEIC without depth (unlike `portrait`, which throws `no_depth`)

### `decodeHeicMatte(input, options?)`

Decodes a named auxiliary monochrome matte attached to the primary image — by default Apple's portrait effects matte (`urn:com:apple:photo:2018:aux:portraiteffectsmatte`), or a semantic matte URI such as hair, skin, teeth, glasses, or sky — with no primary decode or encode stage. Returns `null` when the container carries no matching matte. libheif only (works in browsers and Node); an owned decoder is initialized, decoded, and freed before the promise settles; an injected decoder must implement `decodeMatte` (otherwise `invalid_input`) and is never freed. The result (`DecodedMatte`) carries `width`, `height`, `bitDepth` (`8 | 16`), row-major `data` (`Uint8Array`/`Uint16Array`, stride padding stripped), and the matched `auxType` URI.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView`
- **`options`**: (optional) `DecodeMatteOptions`
  - `decoder`: `IHeicDecoder` (Optional. Must implement `decodeMatte` — e.g. a `LibheifDecoder` configured with `wasmBinary` in Node; never freed by the library)
  - `auxType`: `string` (Optional auxiliary type URI; non-empty, ≤ 256 UTF-8 bytes. Defaults to Apple's portrait effects matte)
  - `onProgress`: `(percent: number) => void` (Same contract as `convertHeic`: clamped 0–100, `100` only on success)
  - `signal`: `AbortSignal` (Cancel at stage boundaries; fails with `aborted`. Default: none)
- **Returns**: `Promise<DecodedMatte | null>` — fails with `invalid_input`, `module_load_failed`, `decoder_init_failed`, `decode_failed` (including malformed/oversized matte planes), `aborted`, or `progress_callback_failed`; resolves `null` for a valid HEIC without a matching matte

### `decodeHeicAll(input, options?)`

Decodes every top-level image of a HEIC container to raw RGBA pixels — the multi-image counterpart of `decodeHeic` for burst-shaped containers (HEIC collections, image sequences saved as multiple items). Thumbnails, grid tiles, and aux sources are excluded; the primary item comes first (`images[0]` is what `decodeHeic` returns for the same file). Per-image semantics are identical to `decodeHeic`: stored pixels, orientation reported not applied, raw EXIF block carried. Memory: each image's WASM-side result is released before the next begins, but the returned array retains every image's pixels — the cumulative payload (pixels + EXIF bytes) is capped at 1 GiB (≈ 4× the single-image RGBA cap); exceeding it rejects the whole call with `decode_failed` before the next copy is paid for. The loop yields between images (a macrotask, so progress events can paint and input can drain) — for a fully responsive UI on large collections, call this entry point inside a Web Worker. Enumeration is bounded by libheif's `max_items` security limit (1000 in the pinned 1.23.7); containers above it fail with `decode_failed` carrying libheif's own detail. libheif-only (no `decoder` injection: the `IHeicDecoder` contract is single-image) — custom WASM hosting (CDN route, pre-compiled bytes) multi-images by calling `LibheifDecoder.decodeAll()` directly on an instance configured with `locateFile`/`wasmBinary`. A container with no top-level images resolves to an empty array.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView`
- **`options`**: (optional) `DecodeAllOptions`
  - `onProgress`: `(percent: number) => void` (one monotonic 0–100 across the whole container — each image's events are mapped into its `[i, i+1)/count` band. Same contract as `convertHeic`: clamped, `100` only on success)
  - `signal`: `AbortSignal` (checked before the decode loop and after it completes; cancellation is honored at image boundaries — the loop checks the signal after each inter-image yield, so an aborted call stops launching further images instead of burning the whole container. Fails with `aborted`. Default: none)
- **Returns**: `Promise<DecodedImage[]>` — fails with `invalid_input`, `module_load_failed`, `decoder_init_failed`, `decode_failed` (including per-image failures, which name the position: "image *i* of *N*"), `aborted`, or `progress_callback_failed`

### `convertHeicInWorker(input, options)`

Converts a HEIC image inside a Web Worker. The worker script must implement the message protocol shown in [Usage section 13](#13-web-worker-conversion). Browser-only; fails in Node.js.

- **`input`**: `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView` (`Uint8Array`, `DataView`, …)
- **`options`**: `WorkerConvertOptions` — same as `ConvertOptions` but without `decoder` (cannot be structured-cloned; passing one fails with `invalid_input`), plus:
  - `workerUrl`: `string | URL` (URL of the worker script; should be a compile-time constant)
  - `workerType`: `'classic' | 'module'` (Worker script type. Default: `'classic'`; use `'module'` for scripts with ES imports)
  - `timeoutMs`: `number` (Maximum wait for the result in milliseconds, including time spent queued. Finite, ≥ 0; `0` disables. Default: `60000`)
  - `maxConcurrentWorkers`: `number` (Integer 1–64. Concurrent workers per `workerUrl` + type; extra calls queue. Default: `navigator.hardwareConcurrency` clamped to 1–8)
- **Returns**: `Promise<Blob>` — or `Promise<string>` / `Promise<ArrayBuffer>` with the typed `output` overloads. Aborting via `signal` terminates the worker immediately.

### `convertManyInWorker(inputs, options)`

Converts multiple HEIC images, each inside a Web Worker, with `convertMany` semantics (input order, `batch_item_failed` aggregation, `continueOnError` per-item results). Browser-only; fails in Node.js.

- **`inputs`**: `Array<Blob (incl. File) | ArrayBuffer | ArrayBufferView>`
- **`options`**: `WorkerBatchOptions` — same as `convertHeicInWorker`'s `WorkerConvertOptions` (including `output`, `crop`, `preserveExif`, `signal`), except `onProgress` uses the batch signature below; plus:
  - `onProgress`: `(index: number, percent: number) => void` (Per-item progress callback)
  - `maxConcurrentWorkers`: `number` (Integer 1–64. Real concurrency — each in-flight item occupies one semaphore slot. Default: `navigator.hardwareConcurrency` clamped to 1–8)
  - `continueOnError`: `boolean` (Per-item `{ index, ok, result | error }` entries instead of failing on the first failure. Default: `false`)
- **Returns**: `Promise<Blob[]>` — typed overloads mirror `convertMany` (`output` / `continueOnError` combinations)

### `LibheifDecoder(options?)`

The default WASM-based implementation of `IHeicDecoder`.

- **`options`**: (optional) `LibheifDecoderOptions`
  - `locateFile`: `(path: string, prefix: string) => string`
  - `wasmBinary`: `ArrayBuffer | ArrayBufferView` (e.g. a Node.js `Buffer` from `fs.readFileSync`)
  - `moduleOverrides`: `Record<string, unknown>` (Advanced: merged into the Emscripten module arguments, e.g. `instantiateWasm`)
- **Methods**:
  - `initialize(): Promise<void>`: Loads and initializes the WASM wrapper. Safe to call concurrently; the module loads at most once per instance.
  - `decode(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedImage>`: Decodes the HEIC bytes to raw RGBA, with optional progress callback (normalized to finite `0`–`100`). Returns JS-owned pixel data — safe to use after `free()`. The result carries an optional `orientation` field (`2`–`8`, EXIF semantics) when the stored pixels need a rotation for display that the decoder did not itself apply (EXIF-tag-only files); absent or `1` means the pixels are upright. Safe to call after `free()`: the instance transparently re-initializes.
  - `decodeDepth(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedDepth | null>`: Decodes the primary image's depth auxiliary channel to owned raw samples + metadata, or `null` when the container has no depth channel. Safe after `free()` (transparently re-initializes); same progress containment and fault-mark semantics as `decode`.
  - `decodeAll(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedImage[]>`: Decodes every top-level image of one container — primary first; thumbnails, grid tiles, and aux sources excluded. Each image's 0–100 progress events map into the global `[i, i+1)/count` band; the loop yields between images so the UI can breathe; per-image failures name their position ("image *i* of *N*"). The cumulative payload (pixels + EXIF bytes) is capped at 1 GiB — exceeding it rejects with `decode_failed`. This is also the multi-image path for custom WASM hosting: configure `wasmBinary`/`locateFile` on the instance and call `decodeAll` directly (`decodeHeicAll` has no decoder injection).
  - `free(): void`: Releases the WASM module and decoder instance. Idempotent, and safe to call while `initialize()` is in flight (the in-flight load is discarded).

### Error handling

All errors thrown by this library are `HeicConverterError` instances (`extends Error`) with a machine-readable `code`, and — where relevant — a `cause` and batch fields:

| `code` | Thrown by | Meaning |
| --- | --- | --- |
| `invalid_input` | all APIs (conversion + raw decode) | Unsupported input type; non-boolean `applyOrientation`/`continueOnError`/`reuseDecoders`, `preserveExif` outside `true`/`false`/`'safe'`, `nativeDecode` outside `true`/`false`/`'auto'`, `colorSpace` outside `'srgb'`/`'display-p3'`, `background` not a non-empty string or not a parsable CSS color (semantic parse runs pre-decode), unknown `output`, malformed `signal`; malformed `portrait` option (non-object; `aperture` outside `[1.4, 16]`/non-finite; `focus` outside `[0, 1]`/non-finite; `bokeh` outside `'pyramid'`/`'disc'`) or an injected decoder without `decodeDepth` (or without `decodeMatte` for `decodeHeicMatte`); invalid `decodeHeicMatte` `auxType` (non-string, empty, or > 256 UTF-8 bytes); malformed `exif` option (unknown keys, bad types/ranges, non-ASCII strings, bad `strip` members, or `exif` without a truthy `preserveExif`); or worker helper called with a `decoder` |
| `invalid_quality` | all conversion APIs | `quality` outside `0.0`–`1.0` or not a finite number |
| `invalid_resize` | all conversion APIs | `scale`/`maxWidth`/`maxHeight` not positive finite numbers, or target size exceeds 16384 px |
| `invalid_format` | all conversion APIs | Unknown `to` value, `maxBytes` combined with `to: 'png'`/`'svg'`, or `exif` with a non-EXIF target (`webp`/`avif`/`svg`) |
| `invalid_crop` | all conversion APIs | `crop` with non-integer/non-positive dimensions, negative offsets, or a rectangle beyond the image's display size |
| `invalid_concurrency` | all conversion APIs | `concurrency` (batch) or `maxConcurrentWorkers` (worker APIs) is not an integer between 1 and 64 |
| `invalid_max_bytes` | all conversion APIs | `maxBytes` is not a positive safe integer |
| `invalid_livp` | `heicFromLivp` | The `.livp` is malformed/unreadable/oversized: no end-of-central-directory record, ZIP64/encrypted/multi-disk archive, entry-count or payload caps breached, bad local header, encrypted entry, unsupported compression method, or no `.heic`/`.heif` entry |
| `module_load_failed` | all APIs with a lazy entry module (`convert-*`, `inspect-*`, `livp-*`, `decode-*`), plus `convertHeic`/`convertMany` with `portrait` | The lazily imported implementation chunk could not be fetched — deploy every file in `dist/` together; inspect `error.cause`. For `portrait`, the failing chunk is the Portrait renderer (`dist/portrait-*.mjs`) |
| `max_bytes_load_failed` | all conversion APIs with `maxBytes` | The lazily imported encode-budget chunk (`dist/encode-budget-*.mjs`) could not be fetched — deploy every file in `dist/` together, or omit `maxBytes`; inspect `error.cause` |
| `decoder_init_failed` | all APIs (conversion + raw decode) | WASM module could not be loaded (missing asset, CSP block) |
| `decode_failed` | all APIs (conversion + raw decode) | Invalid/corrupt HEIC bytes; on `decodeHeicAll`, also an unparseable container, a per-image failure (the message names the position), or an over-budget collection; on `decodeHeicDepth`/`portrait`, a malformed/oversized depth plane; on `decodeHeicMatte`/`portrait` matte decoding, a malformed/oversized matte plane |
| `no_depth` | `convertHeic`, `convertMany` (when `portrait` is set) | The `portrait` option requires a depth auxiliary channel, but the input container has none. In worker APIs this is a stage error and surfaces stringified as `worker_failed` with the no-depth message. Raw `decodeHeicDepth()` resolves `null` instead |
| `inspect_load_failed` | `getHeicInfo` | The lazily imported container-inspection walker chunk (`dist/inspect-walker-*.mjs`) could not be fetched after `inspect-*` loaded — deploy every file in `dist/` together; inspect `error.cause` (a failed `inspect-*` fetch itself is `module_load_failed`) |
| `livp_load_failed` | `isLivp`, `heicFromLivp` | The lazily imported Live Photo walker chunk (`dist/livp-walker-*.mjs`) could not be fetched after `livp-*` loaded — deploy every file in `dist/` together, inspect `error.cause` (a failed `livp-*` fetch itself is `module_load_failed`) |
| `unsupported_environment` | `convertHeic`, `convertMany`, `heicFromLivp` | No canvas APIs (e.g. Node.js); the worker APIs fail with `worker_unsupported` there instead. Decode raw RGBA via `LibheifDecoder`. `heicFromLivp` additionally raises it for a deflate entry when `DecompressionStream('deflate-raw')` is unavailable (stored-only archives still work) |
| `render_encode_failed` | `convertHeic`, `convertMany` | Canvas render/encode failure (bad dimensions, `toBlob` returned null) |
| `format_unsupported` | `convertHeic`, `convertMany` | The canvas cannot encode the requested format (e.g. `avif` on Safari) |
| `aborted` | all APIs (conversion + raw decode) | The `AbortSignal` was aborted before the work completed |
| `progress_callback_failed` | all APIs (conversion + raw decode) | The host `onProgress` callback threw; message attributes the failure |
| `worker_unsupported` | `convertHeicInWorker`, `convertManyInWorker` | No global `Worker` (e.g. Node.js) |
| `worker_create_failed` | `convertHeicInWorker`, `convertManyInWorker` | `new Worker(...)` threw (wrong URL, MIME type) |
| `worker_post_failed` | `convertHeicInWorker`, `convertManyInWorker` | `postMessage` threw (non-cloneable option) |
| `worker_timeout` | `convertHeicInWorker`, `convertManyInWorker` | No result within `timeoutMs`; message includes progress/protocol diagnostics |
| `worker_failed` | `convertHeicInWorker`, `convertManyInWorker` | Worker reported `{ type: 'result', ok: false, error }` |
| `worker_load_failed` | `convertHeicInWorker`, `convertManyInWorker` | The lazily imported worker chunk (`dist/worker-*.mjs`) could not be fetched — deploy every file in `dist/` together, check your bundler emitted the chunk, and inspect `error.cause`; use `convertHeic` to convert in the current thread |
| `batch_item_failed` | `convertMany`, `convertManyInWorker` | One or more items failed; see `itemIndex`/`itemTotal`/`failedCount`/`cause` |

Option validation runs on the main thread in **all eight entry points** — the four conversion APIs (before any worker is created) and the four raw-decode entry points (`decodeHeic`, `decodeHeicDepth`, `decodeHeicMatte`, `decodeHeicAll`) — so a bad option keeps its own code. Ordering note: the public entry first resolves its lazy implementation chunk (`convert-*`, `inspect-*`, `livp-*`, or `decode-*`), so a missing implementation chunk rejects with `module_load_failed` regardless of other option problems; the worker APIs also resolve `worker-*` before validation (`worker_load_failed`), and the original failure stays on `cause`. Stage errors raised *inside* a worker (decode, render, unsupported format, no depth) come back stringified under `worker_failed` — the numeric `code` does not survive the worker boundary; match on the message instead.

```typescript
import { convertHeic, type HeicConverterErrorCode } from '@keeratita/heic-converter';

try {
  await convertHeic(input, { to: 'png' });
} catch (error) {
  const code: HeicConverterErrorCode | undefined =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: HeicConverterErrorCode }).code
      : undefined;
  if (code === 'unsupported_environment') {
    // e.g. Node.js: decode raw RGBA with LibheifDecoder and encode externally
  }
}
```

### `freeSharedDecoder()`

Kept for **API compatibility**. Decoders are now created and released per conversion, so there is no shared instance to release — calling this function is a no-op.

```typescript
import { freeSharedDecoder } from '@keeratita/heic-converter';

// After you finish converting all images
freeSharedDecoder();
```

---

## Development & Compiling

If you want to build or modify the WASM wrapper, you will need **Docker** installed.

### Build WebAssembly

To compile the underlying [`libheif`](https://github.com/strukturag/libheif) and [`libde265`](https://github.com/strukturag/libde265) libraries from source using Emscripten:

```bash
npm run build:wasm
```

That rewrites **both** generated artifacts together — `src/wasm/public/heic-decoder.wasm` and `src/wasm/wrapper/heic-decoder.js` come from a single `emcc` invocation, so never replace one alone — and you must then refresh the pinned hashes or CI's verification step fails:

```bash
npm run wasm:hashes    # regenerates build-scripts/wasm-artifacts.json — commit it with the artifacts
npm run verify:wasm    # confirms the committed pair matches, and scans the glue for eval/new Function
```

Never hand-edit either generated file. See [WASM_DEPENDENCIES.md](WASM_DEPENDENCIES.md) for the pinned upstream library versions.

### Build JS & TS Typings

To compile the TypeScript library code to ESM/CJS bundles under the `dist/` directory (the primary pass also cleans `dist/` and copies the WASM binary), then the single-file IIFE/CDN artifact `dist/index.iife.js` (every lazy module inlined; `splitting: false` because esbuild only code-splits ESM), then gzip/brotli the WASM sidecars:

```bash
npm run build
```

### Run Unit Tests

Build first: the suites that decode real HEIC files gate on `dist/heic-decoder.wasm` (an outdated `dist/` is detected and reported rather than silently passing).

```bash
npm run build
npm run test
npm run typecheck   # tsc over src/ *and* test/ — tests are excluded from tsconfig.json
```

### Run Browser E2E Tests

Real browser conversions against the GitHub Pages demo (`docs/`), served locally under the strict CSP sandbox server. Build first — the server serves `dist/`:

```bash
npm run build
npx playwright install chromium   # one-time
npm run test:e2e
```

A second suite drives the `nativeDecode: 'auto'` success path in WebKit — the engine whose system decoder can actually read HEIC (the headless Chrome suite cannot reach it). On a native-capable realm it asserts the conversion completes with **zero** decoder payload fetched; on any other realm it asserts the libheif fallback instead:

```bash
npx playwright install webkit     # one-time
npm run test:e2e:webkit          # add -- --require-native to fail when the native path is not exercised
```

CI runs the WebKit suite on a macOS runner with `--require-native`, so the native path is executed on every push to `main`, not just code-reviewed.

### Run Demo Locally (Strict CSP)

To test the converter (including the portrait depth controls) in a local browser running under a strict Content Security Policy, start the sandbox server:

```bash
npm run sandbox
```

Then navigate to: `http://localhost:3000` — the root redirects to `/demo/`, serving the GitHub Pages demo under the strict CSP (`test/browser/server.mjs`).

### Release / Versioning

To bump the package version (following SemVer) and push the release commits/tags to the git remote:

```bash
npm run release
```

Alternatively, you can pass the release type as an argument:

```bash
npm run release patch
npm run release minor
npm run release major
npm run release current
```

This script will automatically run the linter, build the TS library, run the unit tests. For `patch`, `minor`, and `major`, it bumps the version (updating `package.json`/`package-lock.json`), commits the changes with a Conventional Commit message (`chore(release): X.Y.Z`), tags the commit, and pushes both the commit and tag to the remote. For `current`, it simply tags the current commit with the existing version in `package.json` (e.g. `vX.Y.Z`) and pushes that tag to the remote without committing or altering files.

---

## Supply Chain & Trust

| Property | Status |
| -------- | ------ |
| Runtime dependencies | **none** — the package ships no `dependencies` at all |
| Provenance | SLSA provenance attestation, from OIDC trusted publishing in `.github/workflows/publish.yml` |
| Install-time code | two dev-tree packages — `esbuild` (links its platform binary) and `fsevents` (macOS-only native addon) — pinned in an allowlist that CI enforces (`npm run check:scripts`) |
| Build-time toolchain | two TypeScript compilers, both reviewed: the native (Go) 7.x binary runs `tsc`, the 6.0 JS API runs the linter and the typings build. Installed as npm aliases whose targets are checked against the public registry by the same gate; neither runs at install time or in your app |
| `eval()` / `new Function()` | never generated (`-s DYNAMIC_EXECUTION=0`); CI scans the emitted glue for both |
| Decoder artifacts | committed WASM + glue pinned to SHA-256 and re-verified on every CI run (`npm run verify:wasm`) |
| Publish path | tag pushes only; the job asserts the attestation landed (`npm run verify:provenance`) |

After installing, you can verify the attestation yourself in your own project:

```bash
npm audit signatures
```

### Scanner signals you will see

Automated scanners report three signals on this package. All three are expected; they are documented here rather than engineered around:

| Signal | What it actually is |
| ------ | ------------------- |
| **Network access** | The generated Emscripten glue calls `fetch()` / `XMLHttpRequest` to download `dist/heic-decoder.wasm` (~800 KB). That download is how a browser gets the decoder. Nothing else in the package touches the network — `src/` contains no `fetch`, `XMLHttpRequest`, or socket code. |
| **URL strings** | The literal `http://www.w3.org/2000/svg`, the XML namespace on the root element of SVG output. It is a format identifier and is never fetched. |
| **Minified code** | `dist/` is Terser-minified deliberately (~6% smaller gzipped, more on the glue). The published bytes come from the tagged commit through CI, with provenance attached. |

If one of these ever becomes actually exploitable rather than merely noisy, that is a bug — see [SECURITY.md](SECURITY.md).

---

## License

MIT © Keerati Tansawatcharoen
