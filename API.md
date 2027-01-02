# API Reference

Exhaustive reference for the public surface of `@keeratita/heic-converter` — every exported function, class, type, and constant, with signatures, option semantics, the worker message protocol, and the complete error-code catalogue.

For installation, bundler/CDN setup, CSP headers, and task-oriented walkthroughs, see the [README](README.md). This document is the reference half of that pair: it describes *what each API guarantees*, the README describes *how to get there*.

- [Entry points](#entry-points)
- [Functions](#functions)
  - [`convertHeic`](#convertheicinput-options)
  - [`convertMany`](#convertmanyinputs-options)
  - [`convertHeicInWorker`](#convertheicinworkerinput-options)
  - [`convertManyInWorker`](#convertmanyinworkerinputs-options)
  - [`freeSharedDecoder`](#freeshareddecoder)
  - [`isHeic`](#isheicinput)
  - [`getHeicInfo`](#getheicinfoinput)
  - [`isLivp`](#islivpinput)
  - [`heicFromLivp`](#heicfromlivpinput)
  - [`decodeHeic`](#decodeheicinput-options)
  - [`decodeHeicDepth`](#decodeheicdepthinput-options)
  - [`decodeHeicMatte`](#decodeheicmatteinput-options)
  - [`createPortraitPreview`](#createportraitpreviewimage-depth-options)
  - [`decodeHeicAll`](#decodeheicallinput-options)
- [Shared options](#shared-options)
- [Types](#types)
- [Decoders](#decoders)
- [Web Worker protocol](#web-worker-protocol)
- [Errors](#errors)
- [Environment support](#environment-support)

---

## Entry points

Everything below is exported from the package root by both the ESM (`dist/index.mjs`) and CJS (`dist/index.js`) builds; types ship in `dist/index.d.ts`.

```ts
import {
  convertHeic,
  convertMany,
  convertHeicInWorker,
  convertManyInWorker,
  freeSharedDecoder,
  isHeic,
  getHeicInfo,
  isLivp,
  heicFromLivp,
  decodeHeic,
  decodeHeicDepth,
  decodeHeicMatte,
  createPortraitPreview,
  decodeHeicAll,
  LibheifDecoder,
  HeicConverterError,
  SUPPORTED_FORMATS,
  DEFAULT_QUALITY,
  type ConvertOptions,
  type ConvertManyOptions,
  type ConvertItemResult,
  type ConvertResult,
  type CropOptions,
  type DecodedDepth,
  type DecodedImage,
  type DecodeOptions,
  type DecodeAllOptions,
  type DecodeMatteOptions,
  type DecodedMatte,
  type DepthRepresentation,
  type DepthScale,
  type ExifEditOptions,
  type ExifEdits,
  type HeicConverterErrorCode,
  type HeicDepthSummary,
  type HeicExifSummary,
  type HeicInfo,
  type HeicInput,
  type IHeicDecoder,
  type ImageFormat,
  type LibheifDecoderOptions,
  type LivePhotoParts,
  type OutputShape,
  type PortraitBokeh,
  type PortraitOptions,
  type PortraitPreviewOptions,
  type PortraitPreviewSession,
  type ResizeOptions,
  type WorkerBatchOptions,
  type WorkerConvertOptions,
  type WorkerProgressMessage,
  type WorkerResultMessage,
} from '@keeratita/heic-converter';
```

| Kind | Export | Purpose |
| --- | --- | --- |
| Function | [`convertHeic`](#convertheicinput-options) | Convert one HEIC image in the current thread |
| Function | [`convertMany`](#convertmanyinputs-options) | Convert a batch with bounded concurrency |
| Function | [`convertHeicInWorker`](#convertheicinworkerinput-options) | Convert one image in a Web Worker (browser-only) |
| Function | [`convertManyInWorker`](#convertmanyinworkerinputs-options) | Convert a batch, one Web Worker per item (browser-only) |
| Function | [`freeSharedDecoder`](#freeshareddecoder) | API-compatibility no-op |
| Function | [`isHeic`](#isheicinput) | Magic-byte HEIC detection via the `ftyp` brand scan |
| Function | [`getHeicInfo`](#getheicinfoinput) | Container peek: dimensions, orientation, brand, Exif metadata summary — no WASM decoder |
| Function | [`isLivp`](#islivpinput) | Structural `.livp` verdict — ZIP central-directory sniff, never throws for content |
| Function | [`heicFromLivp`](#heicfromlivpinput) | Unpack a `.livp` into still + video + ContentIdentifier, in memory |
| Function | [`decodeHeic`](#decodeheicinput-options) | Decode to raw RGBA pixels — no encode stage |
| Function | [`decodeHeicDepth`](#decodeheicdepthinput-options) | Decode the primary image's depth auxiliary map — raw samples + scale metadata |
| Function | [`decodeHeicMatte`](#decodeheicmatteinput-options) | Decode Apple's portrait effects or semantic segmentation auxiliary matte |
| Function | [`createPortraitPreview`](#createportraitpreviewimage-depth-options) | Create a reusable interactive WebGL bokeh preview session (2D pyramid fallback) |
| Function | [`decodeHeicAll`](#decodeheicallinput-options) | Decode every top-level image of a container — multi-image raw decode |
| Class | [`LibheifDecoder`](#libheifdecoder) | Default WASM decoder (`libheif` + `libde265`) |
| Class | [`HeicConverterError`](#heicconvertererror) | The error type every failure is reported as |
| Constant | [`SUPPORTED_FORMATS`](#supported_formats) | `readonly ImageFormat[]` accepted by `to` |
| Constant | [`DEFAULT_QUALITY`](#default_quality) | `0.92`, used when `quality` is omitted |
| Type | [`HeicInput`](#heicinput) | Accepted input forms |
| Type | [`HeicInfo`](#heicinfo) | Shape [`getHeicInfo`](#getheicinfoinput) resolves to |
| Type | [`HeicDepthSummary`](#heicdepthsummary) | Depth-channel summary reported by [`HeicInfo.depth`](#heicinfo) |
| Type | [`HeicExifSummary`](#heicexifsummary) | Shooting-metadata summary reported by [`HeicInfo.exif`](#heicinfo) |
| Type | [`LivePhotoParts`](#livephotoparts) | Shape [`heicFromLivp`](#heicfromlivpinput) resolves to |
| Type | [`ImageFormat`](#imageformat) | Output format union |
| Type | [`OutputShape`](#outputshape) / [`ConvertResult`](#convertresult) | Result representation and its mapped type |
| Type | [`ConvertOptions`](#convertoptions) / [`ConvertManyOptions`](#convertmanyoptions) | Option bags for the two in-process APIs |
| Type | [`ExifEditOptions`](#exifeditoptions) / [`ExifEdits`](#exifedits) | EXIF rewrite/strip request and the tag values it accepts |
| Type | [`WorkerConvertOptions`](#workerconvertoptions) / [`WorkerBatchOptions`](#workerbatchoptions) | Option bags for the two worker APIs |
| Type | [`ResizeOptions`](#resizeoptions) / [`CropOptions`](#cropoptions) | Geometry options |
| Type | [`ConvertItemResult`](#convertitemresult) | Per-item outcome of a `continueOnError` batch |
| Type | [`DecodedImage`](#decodedimage) / [`IHeicDecoder`](#iheicdecoder) | Raw decode result and the decoder contract |
| Type | [`DecodedDepth`](#decodeddepth--depthscale--depthrepresentation) / [`DepthScale`](#decodeddepth--depthscale--depthrepresentation) / [`DepthRepresentation`](#decodeddepth--depthscale--depthrepresentation) | Depth auxiliary map shape and metadata |
| Type | [`PortraitOptions`](#portraitoptions) / [`PortraitBokeh`](#portraitoptions) | Aperture, focus, unblurred source, and bokeh options for [`ConvertOptions.portrait`](#portrait-blur-portrait) |
| Type | [`PortraitPreviewOptions`](#createportraitpreviewimage-depth-options) / [`PortraitPreviewSession`](#createportraitpreviewimage-depth-options) | Options and handle returned by [`createPortraitPreview`](#createportraitpreviewimage-depth-options) |
| Type | [`DecodedMatte`](#decodeheicmatteinput-options) / [`DecodeMatteOptions`](#decodeheicmatteinput-options) | Auxiliary matte shape and options for [`decodeHeicMatte`](#decodeheicmatteinput-options) |
| Type | [`DecodeOptions`](#decodeoptions) | Option bag for [`decodeHeic`](#decodeheicinput-options) and [`decodeHeicDepth`](#decodeheicdepthinput-options) |
| Type | [`DecodeAllOptions`](#decodealloptions) | Option bag for [`decodeHeicAll`](#decodeheicallinput-options) |
| Type | [`LibheifDecoderOptions`](#libheifdecoderoptions) | `LibheifDecoder` constructor options |
| Type | [`WorkerProgressMessage`](#workerprogressmessage) / [`WorkerResultMessage`](#workerresultmessage) | Worker script message protocol |
| Type | [`HeicConverterErrorCode`](#heicconvertererrorcode) | Machine-readable error discriminator union |

There is one additional subpath export for the decoder binary itself, handy as a copy source when a bundler does not rewrite the asset URL:

```jsonc
// node_modules/@keeratita/heic-converter/package.json
{ "exports": { ".": …, "./wasm": "./dist/heic-decoder.wasm" } }
```

---

## Functions

### `convertHeic(input, options?)`

Converts a HEIC image to JPEG, PNG, WebP, AVIF, or SVG.

```ts
function convertHeic<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options?: ConvertOptions & { output?: S }
): Promise<ConvertResult<S>>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The HEIC file. `Blob` (including `File`), `ArrayBuffer`, or any `ArrayBufferView` (`Uint8Array`, `DataView`, other typed arrays — read as raw bytes via `byteOffset`/`byteLength`, `SharedArrayBuffer`-backed views included). Cross-realm Blob-likes are accepted at runtime |
| `options` | `ConvertOptions` | Optional configuration — see [Shared options](#shared-options). `portrait` adds depth-driven blur (browser-only, libheif-pinned — see [Portrait blur](#portrait-blur-portrait)) |

**Returns** `Promise<Blob>` by default; `Promise<string>` with `output: 'dataUrl'` and `Promise<ArrayBuffer>` with `output: 'arrayBuffer'` (the generic parameter is inferred from `output`, so no cast is needed).

**Execution order** — what happens, and in what order, matters for error precedence and cost:

1. **Options are validated first**, before any I/O or decoding: `to`, `quality`, `applyOrientation`, `output`, `signal`, `crop`, `preserveExif`, `exif`, `portrait` (`aperture`/`focus`/`bokeh`, plus an injected decoder's `decodeDepth` capability), and the resize bounds. A typo never costs a decode and always keeps its own error code.
2. The **environment is probed** (canvas APIs present, and for `avif` whether the canvas can encode it) so `unsupported_environment` / `format_unsupported` surface before the WASM payload is paid for.
3. Input bytes are resolved to a `Uint8Array`.
4. A decoder is chosen — your injected `options.decoder`, or a **fresh `LibheifDecoder` per call** so concurrent conversions never share mutable WASM state — then `initialize()` and `decode()`. With `portrait`, the primary is decoded from `portrait.source` when provided (the main input still supplies depth/matte); `decodePortraitAux()` then runs `decodeDepth()` and, when the decoder implements it, the default portrait-effects `decodeMatte()` on the same decoder (no progress events; missing depth rejects `no_depth`).
5. A library-owned decoder is freed after the primary/auxiliary decode (decoded pixels/depth/matte are standalone/owned copies, so they survive it) and again in `finally`; an injected decoder is never freed.
6. With `portrait`, the portrait stage dispatches `bokeh: 'disc'` to the lazy `dist/portrait-webgl-*.mjs` renderer (falling back to the pure-JS renderer on any failure) and otherwise to the lazy `dist/portrait-*.mjs` chunk (`module_load_failed` if that fetch fails), applying depth-driven blur to the stored pixels with optional matte foreground protection. Any requested `exif` edits/strip then run on the decoded EXIF block (a copy — the source buffer is untouched), then pixels are rendered to canvas, oriented/cropped/resized, encoded, and optionally given back their (edited) EXIF block.
7. The withheld `100%` progress event is emitted, then the result is shaped per `output`.

**Progress contract.** `onProgress` receives finite numbers clamped to `0`–`100`. The `0` and intermediate values come from the **libheif path**: `0` is emitted before decoding starts and intermediate values track libheif's tile progress — on native-capable hosts the default native strategy reports progress at completion only (a single `100`; `nativeDecode: false` restores incremental progress). `100` is **withheld until the whole conversion succeeded** — a conversion that later fails never reports completion. A callback that throws does not corrupt the pipeline: it is recorded and the conversion rejects with `progress_callback_failed` naming your message.

**Cancellation.** `signal` is checked at every stage boundary (after input read, after decoder init, before and after decode, before encode, before emitting `100%`) and rejects with `aborted`. The synchronous WASM `decode()` cannot be preempted mid-call, so cancellation takes effect at the next boundary after it returns.

```ts
const jpeg = await convertHeic(file, { to: 'jpeg', quality: 0.85, maxWidth: 1600 });
```

### `convertMany(inputs, options?)`

Converts many images with bounded concurrency, preserving input order.

```ts
function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options?: ConvertManyOptions & { output?: S; continueOnError?: false }
): Promise<ConvertResult<S>[]>;

function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: ConvertManyOptions & { output?: S; continueOnError: true }
): Promise<ConvertItemResult<ConvertResult<S>>[]>;
```

Each item is processed by the same pipeline as [`convertHeic`](#convertheicinput-options) — every per-item option behaves identically, including `output`, `crop`, `preserveExif`, and `signal`. Batch-specific behavior:

| Concern | Guarantee |
| --- | --- |
| Concurrency | At most `concurrency` items run at once (default `4`); items are claimed in input order |
| Ordering | Results always correspond 1:1 to `inputs` by position |
| Failure (default) | Rejects with `batch_item_failed` **as soon as the first failure is known** — the first failure *in time*, not the lowest index. In-flight items are allowed to finish so their decoders release their own memory |
| Failure fields | `itemIndex` (0-based first failing item), `itemTotal`, `failedCount`, and `cause` (the underlying error). The message names the failing item and, when several failed, summarizes the count plus up to two further failing messages |
| `continueOnError: true` | Never rejects for item failures; every item runs to completion and you get per-item [`ConvertItemResult`](#convertitemresult) entries |
| Abort | An aborted signal **wins over failure aggregation** — the batch rejects with `aborted` and no new items launch. With `continueOnError`, not-yet-started entries are filled with `aborted` errors instead |
| Up-front mistakes | Bad `to`/`quality`/`concurrency`/… still reject normally even with `continueOnError` — a typo is a caller bug, not an item failure |
| `onProgress` | Fires per item as `(index, percent)`. Sub-100 percentages are live and may also arrive for items that ultimately fail; the `100` event fires only for items that succeed |

```ts
const blobs = await convertMany(files, { to: 'webp', concurrency: 4, reuseDecoders: true });

const results = await convertMany(files, { to: 'webp', continueOnError: true });
const failures = results.filter((r) => !r.ok); // { index, ok: false, error }[]
```

### `convertHeicInWorker(input, options)`

Runs [`convertHeic`](#convertheicinput-options) inside a Web Worker so the main thread stays responsive. **Browser-only** — rejects with `worker_unsupported` where there is no global `Worker`.

```ts
function convertHeicInWorker<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options: WorkerConvertOptions & { output?: S }
): Promise<ConvertResult<S>>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The HEIC file; structured-cloned into the worker |
| `options` | [`WorkerConvertOptions`](#workerconvertoptions) | Every `ConvertOptions` field **except `decoder`**, plus the worker knobs below. Required |

Additional options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `workerUrl` | `string \| URL` | — (**required**) | URL of the worker script that implements the [protocol](#web-worker-protocol). Keep it a compile-time constant (`new URL('./converter.worker.js', import.meta.url)`); the script runs with the page's privileges |
| `workerType` | `'classic' \| 'module'` | `'classic'` | `'module'` when the script uses ES imports; classic scripts must be pre-bundled |
| `timeoutMs` | `number` | `60000` | Per-call deadline, finite and `≥ 0` (`0` disables). **Includes time spent queued** for a free worker slot |
| `maxConcurrentWorkers` | `number` | `navigator.hardwareConcurrency` clamped to 1–8 (4 when unavailable) | Integer 1–64. Upper bound on simultaneously live workers per `workerUrl` + type; extra calls queue |

Notes that are easy to trip over:

- `decoder` cannot cross the structured-clone boundary. It is absent from `WorkerConvertOptions` at compile time and rejected with `invalid_input` at runtime; the worker creates its own decoder.
- Workers are pooled **per `workerUrl` + `workerType`**, so concurrent callers of the same script share one bounded set instead of spawning unbounded workers.
- Errors raised *inside* the worker come back **stringified** under `worker_failed` — the numeric `code` does not survive the boundary, so match on the message. Options are validated on the main thread instead, so a bad option keeps its own code.
- If the lazily imported worker chunk itself cannot be fetched, the rejection is `worker_load_failed` (original failure on `cause`) regardless of other option problems. Deploy `dist/` as a whole.
- `signal` aborts **immediately**: the worker is `terminate()`d, since it runs off the main thread.
- A `worker_timeout` message carries diagnostics — how many progress messages arrived, the last percent, and any unrecognised message type (the usual sign the script does not implement the protocol).
- The native-first default applies inside the worker too: on native-capable realms the conversion reports progress at completion only (a single `100`) — `nativeDecode: false` restores incremental progress.

```ts
const jpeg = await convertHeicInWorker(file, {
  workerUrl: new URL('./converter.worker.js', import.meta.url),
  workerType: 'module',
  to: 'jpeg',
  onProgress: (percent) => (bar.style.width = `${percent}%`),
});
```

### `convertManyInWorker(inputs, options)`

Converts a batch with [`convertMany`](#convertmanyinputs-options) semantics, one Web Worker per item. **Browser-only.**

```ts
function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S; continueOnError?: false }
): Promise<ConvertResult<S>[]>;

function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S; continueOnError: true }
): Promise<ConvertItemResult<ConvertResult<S>>[]>;
```

Every option of [`convertHeicInWorker`](#convertheicinworkerinput-options) applies (`output`, `signal`, `crop`, `preserveExif`, `timeoutMs`, `maxConcurrentWorkers`, …); `onProgress` takes the batch signature `(index, percent)` and `continueOnError` behaves exactly as in `convertMany`. Real concurrency is `maxConcurrentWorkers` — each in-flight item holds one semaphore slot — and a mid-batch abort terminates the running workers.

```ts
const results = await convertManyInWorker(files, {
  workerUrl: new URL('./converter.worker.js', import.meta.url),
  workerType: 'module',
  to: 'avif',
  maxConcurrentWorkers: 3,
  continueOnError: true,
});
```

### `freeSharedDecoder()`

```ts
function freeSharedDecoder(): void;
```

Kept for **API compatibility only**; it is a no-op. Decoders are created and released per conversion, so there is no shared instance to free. Existing call sites are safe to leave in place.

### `isHeic(input)`

Detects whether an input is a HEIF-family image by magic bytes, without decoding it.

```ts
function isHeic(input: HeicInput): Promise<boolean>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The file to inspect — the same accepted forms as `convertHeic` |

The verdict comes from the bytes: it parses the ISO-BMFF `ftyp` box — the major brand and the compatible-brands list — and returns `true` when a HEIF-family brand (`heic`, `heix`, `hevc`, `heim`, `heis`, `heit`, `hevm`, `hevs`, `mif1`, `msf1`, `miaf`) appears and no AVIF brand (`avif`, `avis`) appears anywhere. Renamed files and uploads whose `file.type` is empty work, because the extension and the MIME type are never trusted.

Container content never throws: non-HEIC, truncated, and garbage bytes all resolve to `false` (a truncated file whose major brand is still visible reports `true` — it is a HEIC, just incomplete). Rejections are `invalid_input` for an unsupported input **type** — the same contract as [`convertHeic`](#convertheicinput-options)'s input handling (`Blob` including `File`, `ArrayBuffer`, or `ArrayBufferView`) — and `module_load_failed` if the small lazy inspection module (`dist/inspect-*.mjs`) cannot be fetched on the first call. It never boots the WASM decoder or loads `inspect-walker-*`.

```ts
if (!(await isHeic(file))) {
  // show a friendly "not a HEIC" message instead of a decode failure
}
```

### `getHeicInfo(input)`

Reads the container header without decoding: never boots the WASM decoder. The first call lazy-loads the small inspection module (`dist/inspect-*.mjs`, shared with `isHeic`) and then the inspection walker (`dist/inspect-walker-*.mjs`) — deploy `dist/` as a whole; a failed inspection-module fetch rejects with `module_load_failed` and a failed walker fetch with `inspect_load_failed` (original failure on `cause`). Every later peek is pure JavaScript over bytes already in memory.

```ts
function getHeicInfo(input: HeicInput): Promise<HeicInfo | null>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The file to inspect — the same accepted forms as `convertHeic` |

Resolves a [`HeicInfo`](#heicinfo): the coded dimensions, the EXIF orientation under the library's policy, transform presence, the image count, gain-map presence, depth-channel presence and summary ([`HeicDepthSummary`](#heicdepthsummary)), auxiliary matte-type URIs ([`HeicInfo.matteTypes`](#heicinfo)), the Exif metadata summary ([`HeicExifSummary`](#heicexifsummary)), and the `ftyp` brand. The orientation/transform/summary facts come from one whole-buffer signature scan over the container bytes (O(n), like the transform scan — not a header-only parse), still without booting the decoder. Depth presence is a structural check (an `auxC` depth item linked to the primary via `auxl`, with bounded `ipma`/`ispe`/`pixi`/`iloc`/XMP reads) — `hasDepth` is `true` only when the aux item is linked to the primary; malformed depth metadata omits `depth` fields (or `depth`) rather than failing the peek. Throws `invalid_input` when the input is definitively not HEIC — the same brand verdict as [`isHeic`](#isheicinput) — or for an unsupported input type (shared resolver); returns `null`, never throws, when the container is HEIC-branded but malformed (fail-safe: a broken header is a property of the file, not a caller bug).

```ts
const info = await getHeicInfo(file); // null for a malformed header
if (info === null) {
  // HEIC-branded but unreadable — treat as unusable
}
```

### `isLivp(input)`

Structural verdict for Apple Live Photo archives:

```ts
function isLivp(input: HeicInput): Promise<boolean>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The file to inspect — the same accepted forms as `convertHeic` |

Resolves `true` when `input` parses as a ZIP whose central directory lists at least one `.heic`/`.heif` entry. The check is **name-based over a validated central directory** — it does not decode entry content, so a ZIP with a `.heic` entry name returns `true` even if that entry's bytes are not HEIC; validate content with `isHeic((await heicFromLivp(input)).heic)`.

Never throws for content or malformed archives — those are simply `false` (a truncated file, a garbage buffer, and a ZIP64/encrypted/multi-disk archive that is out of scope all report `false` rather than being misread). Throws `invalid_input` only for an unsupported input TYPE (the [`isHeic`](#isheicinput) pattern), `module_load_failed` when the lazy `dist/livp-*.mjs` module cannot be fetched, and `livp_load_failed` when the lazy `dist/livp-walker-*.mjs` chunk cannot be fetched.

### `heicFromLivp(input)`

Unpacks a `.livp` into its parts:

```ts
function heicFromLivp(input: HeicInput): Promise<LivePhotoParts>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The `.livp` archive — the same accepted forms as `convertHeic` |

Resolves [`LivePhotoParts`](#livephotoparts): the first `.heic`/`.heif` entry in central-directory order is the still (required), the first `.mov`/`.mp4` entry is the video (`null` when absent), and `contentIdentifier` is read from the MOV's QuickTime metadata key `com.apple.quicktime.content.identifier` (absent when the MOV lacks the key, its metadata is malformed, or no MOV was extracted — malformed MOV metadata never fails the extraction). In-memory only — no filesystem, no zip-slip surface.

Rejections:

- `invalid_input` — unsupported input type (shared resolver).
- `invalid_livp` — malformed/unreadable/oversized archive: no end-of-central-directory record, ZIP64/encrypted/multi-disk (out of scope), entry-count cap (64) breached, per-entry or total payload caps breached (256 MiB / 512 MiB — deflate extraction streams under a counting reader that cancels at the cap, so a lying declared size cannot blow memory), bad local header, encrypted entry, unsupported compression method, or no `.heic`/`.heif` entry.
- `unsupported_environment` — a deflate entry must be unpacked but `DecompressionStream('deflate-raw')` is absent or refuses the format; stored-only archives work everywhere.
- `module_load_failed` — the lazy `dist/livp-*.mjs` module could not be fetched.
- `livp_load_failed` — the lazy `dist/livp-walker-*.mjs` chunk could not be fetched.

```ts
import { isLivp, heicFromLivp, isHeic, convertHeic } from '@keeratita/heic-converter';

if (await isLivp(file)) {
  const { heic, mov, contentIdentifier } = await heicFromLivp(file);
  if (await isHeic(heic)) {
    // Entry names are not a content guarantee — the still validates here.
    const jpeg = await convertHeic(heic, { to: 'jpeg', preserveExif: 'safe' });
  }
}
```

### `decodeHeic(input, options?)`

Decodes HEIC image data to raw RGBA pixels — the [`DecodedImage`](#decodedimage) contract of [`IHeicDecoder`](#iheicdecoder)`decode()` — as a one-shot entry point, with no render or encode stage. Use it when you want the pixels themselves: a WebGL/compute pipeline, a custom encoder, or Node-side encoding with an injected toolchain.

```ts
function decodeHeic(input: HeicInput, options?: DecodeOptions): Promise<DecodedImage>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The image to decode — the same accepted forms as `convertHeic` |
| `options` | [`DecodeOptions`](#decodeoptions) | `decoder`, `onProgress`, `signal` — all optional |

Semantics worth knowing before calling:

- **Stored pixels; orientation reported, not applied.** `irot`/`imir` container transforms are applied by the decoder (dimensions come back swapped for those files, and no orientation is pending); an EXIF-only pending rotation is reported via `DecodedImage.orientation` and left for you to apply — `convertHeic` is where the library applies it.
- **libheif only.** The platform-native strategy is a `convertHeic` concern (native-first by default there); this entry point runs the bundled WASM decoder (or your injected `decoder`), so results are deterministic across realms.
- **EXIF is carried, not injected.** `DecodedImage.exif` holds the raw block (normalized JPEG APP1 payload form) whenever the file carries one; attaching it to your own encoder output is on you — there is no canvas stage to inject into.
- **Decoder lifecycle matches `convertHeic`:** an owned decoder is initialized, decoded, and freed before the promise settles (`free()` is idempotent); an injected decoder is never freed — the caller owns it.
- **Progress and abort match `convertHeic`:** percentages clamped to 0–100 with the final 100% withheld until success, a throwing callback surfaces as `progress_callback_failed`, and `signal` is honored at stage boundaries (the synchronous WASM decode cannot be preempted mid-call).

Rejections carry the same [`HeicConverterError`](#heicconvertererror) codes as every entry point: `invalid_input` (unsupported input type or a structurally invalid `signal`), `module_load_failed` (a lazy implementation chunk could not be fetched), `decoder_init_failed` (the WASM module could not load), `decode_failed` (invalid/corrupt HEIC), `aborted`, and `progress_callback_failed`.

```ts
import { decodeHeic } from '@keeratita/heic-converter';

const decoded = await decodeHeic(file);
// Stored pixels + reported orientation: apply an EXIF orientation > 1 yourself.
const imageData = new ImageData(decoded.data, decoded.width, decoded.height);
```

### `decodeHeicAll(input, options?)`

Decodes every top-level image of a HEIC container to raw RGBA pixels — the multi-image counterpart of [`decodeHeic`](#decodeheicinput-options) for burst-shaped containers (HEIC collections, image sequences saved as multiple items). Thumbnails, grid tiles, and aux sources are excluded (libheif's top-level enumeration); the primary item comes first: `images[0]` is always what [`decodeHeic`](#decodeheicinput-options) returns for the same file. Enumeration matches [`getHeicInfo`](#getheicinfoinput)'s `imageCount` on standard containers, but exotic ones can diverge: libheif additionally enumerates item types this build cannot decode (`jpeg`, `j2k1`, `vvc1`, error items such as `unci`) and omits hidden items, while the walker counts only its format whitelist and ignores the hidden flag. Enumeration is bounded by libheif's `max_items` security limit (1000 in the pinned 1.23.7); containers above it fail with `decode_failed` carrying libheif's own detail.

```ts
function decodeHeicAll(input: HeicInput, options?: DecodeAllOptions): Promise<DecodedImage[]>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The image to decode — the same accepted forms as `convertHeic` |
| `options` | [`DecodeAllOptions`](#decodealloptions) | `onProgress`, `signal` — both optional |

Per-image semantics are exactly [`decodeHeic`](#decodeheicinput-options)'s: stored pixels, orientation reported not applied, the raw EXIF block carried when the image carries one. Memory: each image's WASM-side result is released before the next begins, but the returned array retains every image's pixels — the cumulative payload (pixels + EXIF bytes) is capped at 1 GiB (≈ 4× the single-image RGBA cap); exceeding it rejects the whole call with `decode_failed` before the next copy is paid for. Progress is one monotonic 0–100 percentage across the container — each image's internal events are mapped into its `[i, i+1)/count` band. Per-image failures name the position ("image *i* of *N*"). The loop yields a macrotask between images so progress events can paint and input can drain, and `signal` is honored at those image boundaries (an aborted call stops launching further images); for a fully responsive UI on large collections, call this entry point inside a Web Worker.

The entry point is **libheif-only** — there is no `decoder` injection: the public [`IHeicDecoder`](#iheicdecoder) contract is single-image, so the multi-image surface lives on the bundled decoder. Custom WASM hosting (CDN route, pre-compiled bytes) multi-images by calling [`LibheifDecoder.decodeAll()`](#libheifdecoder) directly on an instance configured with `locateFile`/`wasmBinary`. A container that parses but holds no top-level images resolves to an empty array.

Rejections carry the same [`HeicConverterError`](#heicconvertererror) codes as every entry point: `invalid_input`, `module_load_failed` (a lazy implementation chunk could not be fetched), `decoder_init_failed`, `decode_failed` (invalid/corrupt HEIC, an unparseable container — with libheif's own detail, a per-image failure naming the position, or an over-budget collection), `aborted`, and `progress_callback_failed`.

```ts
import { decodeHeicAll } from '@keeratita/heic-converter';

const images = await decodeHeicAll(file); // primary first, then container order
```

### `decodeHeicMatte(input, options?)`

Decodes a named auxiliary monochrome matte attached to the primary image (defaults to Apple's portrait effects matte `urn:com:apple:photo:2018:aux:portraiteffectsmatte`; also supports semantic mattes such as hair, skin, teeth, glasses, and sky) using `libheif`'s unmodified public auxiliary-image API. Returns `DecodedMatte` (`{ width, height, bitDepth, data, auxType }`) or `null` when no matching matte exists. `DecodeMatteOptions` extends `DecodeOptions` with `auxType?: string` (non-empty, ≤ 256 UTF-8 bytes).

### `createPortraitPreview(image, depth, options?)`

Creates a reusable `PortraitPreviewSession` (`{ width, height, renderer: 'webgl' | 'pyramid', hasMatte, render({ aperture, focus? }), dispose() }`) accepting `PortraitPreviewOptions` (`{ matte?: DecodedMatte, canvas?: HTMLCanvasElement | OffscreenCanvas }`). Uploads RGBA, depth (with exact 16-bit `LUMINANCE_ALPHA` packing — no float-texture extension required), and optional matte textures once so interactive slider updates render instantly via a strict-CSP WebGL Vogel-disc bokeh shader, falling back cleanly to the pure-JS pyramid renderer on a 2D canvas when WebGL is unavailable.

### `decodeHeicDepth(input, options?)`

Decodes the primary image's depth/disparity auxiliary channel (the iPhone Portrait depth map) to raw stored samples, with no primary decode or encode stage. Resolves `null` when the container has no depth channel — an absent depth map is a property of the file, not an error.

```ts
function decodeHeicDepth(
  input: HeicInput,
  options?: DecodeOptions
): Promise<DecodedDepth | null>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `input` | [`HeicInput`](#heicinput) | The image to decode — the same accepted forms as `convertHeic` |
| `options` | [`DecodeOptions`](#decodeoptions) | `decoder`, `onProgress`, `signal` — all optional. An injected decoder must implement the optional [`decodeDepth`](#iheicdecoder) method, or the call rejects with `invalid_input` |

Returns a [`DecodedDepth`](#decodeddepth--depthscale--depthrepresentation): dimensions (`ispe` of the depth aux item — iPhone Portrait maps are typically far smaller than the primary, e.g. 576×768), `bitDepth` (`8` or `16`), raw row-major `data` (`Uint8Array`/`Uint16Array`, stride padding stripped, an owned copy that survives `free()`), libheif's representation info when present (`representation`, `dMin`/`dMax`, `zNear`/`zFar`), and the parsed depth-item XMP `scale` (`storedFormat`/`nativeFormat`, integer and float bounds, `accuracy`/`quality`/`filtered`) plus `simulatedAperture` when the file records it. Samples are **raw**: no semantic conversion to metres/disparity is applied here — see [Portrait blur](#portrait-blur-portrait) for how `convertHeic` consumes the map.

Semantics:

- **libheif only, browser and Node.** Like [`decodeHeic`](#decodeheicinput-options), this is a WASM-only entry point; it works in Node.js (raw depth access) and never applies the platform-native decode strategy. `decodeHeic` and the primary conversion path never decode depth unless `portrait` is requested (or you call this function).
- **Lifecycle/validation/progress/abort match [`decodeHeic`](#decodeheicinput-options).** Validation runs up front; an owned decoder is initialized, decoded, and freed before the promise settles; an injected decoder is never freed; progress is clamped 0–100 with 100% withheld until success; `signal` is honored at stage boundaries.
- **Fail-safe metadata.** Malformed/absent XMP or representation fields are omitted rather than throwing; a malformed/oversized depth plane rejects with `decode_failed` carrying libheif's sanitized detail, or the invalid depth-header dimensions/bit depth. The depth-pixel and XMP budgets match the decoder's hardening caps (16384 px per side, 16 MP depth plane, 64 KiB XMP).
- **No `no_depth` error here.** The dedicated `no_depth` code belongs to the `portrait` conversion option; a raw depth decode of a container without depth resolves `null`.

Rejections carry the same [`HeicConverterError`](#heicconvertererror) codes as [`decodeHeic`](#decodeheicinput-options): `invalid_input` (unsupported input type/option, or an injected decoder without `decodeDepth`), `module_load_failed` (the lazy implementation chunk could not be fetched), `decoder_init_failed`, `decode_failed`, `aborted`, and `progress_callback_failed`.

```ts
import { decodeHeicDepth } from '@keeratita/heic-converter';

const depth = await decodeHeicDepth(file);
if (depth) {
  console.log(depth.width, depth.height, depth.bitDepth, depth.scale?.floatMinValue);
  // depth.data is raw stored samples (Uint8Array for 8-bit, Uint16Array for 16-bit)
}
```

---

## Shared options

These fields are shared by [`convertHeic`](#convertheicinput-options) and [`convertMany`](#convertmanyinputs-options) (and, minus `decoder`, by both worker APIs). All of them are optional; every one is validated up front on the calling thread.

| Option | Type | Default | Behavior | Rejects with |
| --- | --- | --- | --- | --- |
| `to` | [`ImageFormat`](#imageformat) | `'jpeg'` | Output container. `'jpg'` is an alias of `'jpeg'`; matching is case-insensitive. `avif` needs a canvas that can encode AVIF | `invalid_format` |
| `quality` | `number` | `DEFAULT_QUALITY` (`0.92`) | JPEG / WebP / AVIF encoder quality, `0.0`–`1.0` inclusive. **Validated for every format**, so `quality: 90` from a 0–100 scale fails even for `png` | `invalid_quality` |
| `maxBytes` | `number` | — | Target size of the encoded output, in bytes. Encoder quality is searched downward (floor `0.1`, at most 7 encode attempts in total) until the encoded image fits; the highest-quality fitting encode is returned. Lossy targets only — combining with `to: 'png'`/`'svg'` rejects with `invalid_format`. When the budget is unreachable even at the floor, the smallest encode produced is returned without throwing | `invalid_max_bytes` |
| `maxWidth` | `number` | — | Downscale to fit within this width, preserving aspect ratio. Never upscales | `invalid_resize` |
| `maxHeight` | `number` | — | Downscale to fit within this height, preserving aspect ratio. Never upscales | `invalid_resize` |
| `scale` | `number` | — | Uniform factor applied to both dimensions (`0.5` halves). Takes precedence over `maxWidth`/`maxHeight`; may upscale | `invalid_resize` |
| `applyOrientation` | `boolean` | `true` | Rotate/flip the output to match the source's EXIF orientation. `false` keeps the exact stored-pixel geometry | `invalid_input` |
| `crop` | [`CropOptions`](#cropoptions) | — | Rectangle cut from the image **before** resize | `invalid_crop` |
| `preserveExif` | `boolean \| 'safe'` | `false` | Re-inject the source EXIF block into JPEG (APP1) / PNG (`eXIf`) output; `'safe'` strips GPS + standard owner/serial/unique-id identifiers first | `invalid_input` |
| `exif` | [`ExifEditOptions`](#exifeditoptions) | — | Rewrite tags / strip GPS or standard serial identifiers in the preserved EXIF block before injection. Requires a truthy `preserveExif` (`true` or `'safe'`; `invalid_input`) and a JPEG/PNG target (`invalid_format`) | `invalid_input`, `invalid_format` |
| `nativeDecode` | `boolean \| 'auto'` | `'auto'` | Decode with the platform's native HEIC support (`createImageBitmap`) instead of the bundled libheif WASM; falls back to libheif transparently. Native-first is the default posture — an absent value behaves as `'auto'`; an explicit `false` pins libheif. Ignored when `decoder` is injected, any truthy `preserveExif` (incl. `'safe'`), `applyOrientation: false`, or `portrait` | `invalid_input` |
| `portrait` | [`PortraitOptions`](#portraitoptions) | — | Add depth-driven background blur from the HEIC's depth auxiliary map. `aperture` is finite in `[1.4, 16]` (`16` = stored raster; smaller adds more blur); optional `focus` in `[0, 1]` selects the nearness plane, `source` supplies the paired unblurred original for bidirectional blur from sharp `f/16` to shallow `f/1.4`, and `bokeh` selects `'pyramid'` (default) or `'disc'` (WebGL Vogel-disc with pyramid fallback). Apple's default portrait-effects matte is used automatically when present to protect foreground edges; other semantic mattes require [`decodeHeicMatte({ auxType })`](#decodeheicmatteinput-options). Pins libheif; browser-only; rejects with `no_depth` when the file has no depth map. See [Portrait blur](#portrait-blur-portrait) | `invalid_input`, `no_depth` |
| `colorSpace` | `'srgb' \| 'display-p3'` | `'srgb'` | Canvas color space for the render stage — `'display-p3'` requests a P3-tagged 2D context via the context-creation settings. Every canvas of one conversion is created with the same requested space. See [Render options](#render-options-colorspace--background) | `invalid_input` |
| `background` | `string` | — | CSS color the raster is composited over before encode. Parsed on a throwaway canvas BEFORE any decode work — an unparsable value rejects up front. See [Render options](#render-options-colorspace--background) | `invalid_input` |
| `output` | [`OutputShape`](#outputshape) | `'blob'` | Representation of the result; also selects the return type | `invalid_input` |
| `signal` | `AbortSignal` | — | Cooperative cancellation; rejects with `aborted` | `invalid_input` |
| `decoder` | [`IHeicDecoder`](#iheicdecoder) | fresh `LibheifDecoder` | Inject a custom decoder. The library never calls `free()` on an injected instance | — (worker APIs: `invalid_input`) |
| `onProgress` | `(percent: number) => void`<br>`(index: number, percent: number) => void` (batch) | — | Progress callback, `0`–`100` | `progress_callback_failed` when it throws |

`convertMany` replaces `onProgress`'s single-image signature with `(index, percent)` and adds three batch knobs:

| Option | Type | Default | Description | Rejects with |
| --- | --- | --- | --- | --- |
| `concurrency` | `number` | `4` | Maximum concurrent conversions; integer 1–64 (each runner boots a full WASM decoder, so values above 64 are rejected, not clamped) | `invalid_concurrency` |
| `continueOnError` | `boolean` | `false` | Resolve with per-item results instead of rejecting on the first failure | `invalid_input` |
| `reuseDecoders` | `boolean` | `false` | Hand each batch runner one pooled library-owned `LibheifDecoder`, reused across items — amortizes the WASM module load for batches much larger than the concurrency. Ignored when `decoder` is injected. Precedence: the batch pools unless `nativeDecode` is EXPLICITLY selected (`true` / `'auto'`) and policy-eligible — default options pool (no failed native attempt per item); pinning options (`preserveExif`, `applyOrientation: false`) pool regardless | `invalid_input` |

### Resize, crop, and orientation compose in one pass

`scale` / `maxWidth` / `maxHeight` must be positive finite numbers, and the resulting target must not exceed **16384 px** on either side (the canvas ceiling shared with the decoder's own limits) — otherwise `invalid_resize`.

Crop coordinates are in **post-orientation display pixels**: the geometry the image is displayed in, which is what "top-left corner" means to a user. The order is *orientation → crop → resize*, so `maxWidth` downscales the crop rather than the whole image. With `applyOrientation: false`, crop coordinates address the **stored** pixels instead. A rectangle that exceeds the image rejects with `invalid_crop` naming the actual display size.

`irot`/`imir` HEIF display transforms are applied by the decoder itself (dimensions come back already swapped) and are never stacked with the EXIF rotation — Apple-style files cannot be double-rotated.

### Metadata (`preserveExif`)

Off by default because EXIF can carry GPS. When enabled, the source Exif item is copied into JPEG (as an APP1 segment after APP0) and PNG (as an `eXIf` chunk before the first IDAT); WebP and SVG ignore it. Because the rendered raster is already upright, tag 274 is rewritten to `1` first so consumers do not rotate a second time — with `applyOrientation: false` the tag stays verbatim.

`preserveExif: 'safe'` is the privacy preset: the same injection, but the GPS IFD (coordinates, external data, and the IFD0 pointer) and the standard EXIF 2.3 ASCII identifier tags (`CameraOwnerName`, `BodySerialNumber`, `LensSerialNumber`, `ImageUniqueID`) are stripped first — no location, no device identity, camera parameters preserved. It composes with [`exif`](#exif-editing-exif): the strip list is the union of the preset (`['gps', 'serial']`) and any explicit `strip` entries. It is best-effort privacy reduction, not a sanitizer for every metadata channel — vendor MakerNotes are proprietary and out of scope — but it **fails closed**: when a strip cannot be fully applied or verified (malformed structure, hostile overlap, incomplete scan, unavailable chunk), the conversion withholds EXIF injection entirely rather than ship the unstripped block. Both values pin the libheif decode path (the native path yields no Exif item to preserve or strip).

Both injectors are **fail-safe**: unparsable encoder output, a malformed block, a payload beyond the 65,533-byte JPEG segment limit, or a missing `dist/exif-*.mjs` chunk all yield the image *without* metadata rather than a failed conversion (the chunk case logs a one-time `console.warn`, since a deployment problem should not look like a file that had no Exif item).

### EXIF editing (`exif`)

`exif` rewrites common camera tags in place and strips GPS or standard identifier fields from the preserved block **before** orientation normalization and injection. It requires a truthy `preserveExif` — `true` or `'safe'` (`invalid_input` otherwise) — and an EXIF-carrying target — `jpeg`, `jpg`, or `png` (`invalid_format` for `webp`/`avif`/`svg`). Both constraints are checked up front, before any decode. With `'safe'`, the preset strip (`['gps', 'serial']`) is merged with any explicit `strip` entries.

The split between errors, best-effort edits, and fail-closed strips is deliberate:

- **Option errors reject up front with `invalid_input`** (`Messages.ExifInvalid`): an unknown top-level key or edit key, wrong value type, non-ASCII string, out-of-range number, malformed `exposureTime` fraction, or a `strip` entry outside `'gps' | 'serial'`. `exif: {}` is a valid no-op.
- **Inapplicable SET edits are skipped silently at runtime**: absent tag, wrong TIFF type or count, or an ASCII value longer than the tag's declared field (`count - 1` bytes) leave that edit undone while the conversion succeeds. Tags are never created, relocated, or resized, and the source `DecodedImage.exif` buffer is never mutated — a changed block is a copy.
- **STRIP requests fail closed**: when a requested strip cannot be fully applied or verified — an unparsable/incomplete TIFF scan, an unknown TIFF type anywhere in a scanned IFD, a GPS structure that is malformed or overlaps other metadata, or an identifier tag that is foreign-typed, non-ASCII, or outside its safe region — the conversion **withholds EXIF injection entirely** instead of shipping the unstripped block. Shipping no metadata beats shipping unstripped metadata; the one-time chunk warning still applies when the cause is a failed lazy-chunk fetch. Set-only requests keep the documented degrade-to-unedited behavior (no strip was requested, so nothing privacy-bearing is owed).
- **The pre-pass never runs for formats whose output carries no EXIF** (`webp`/`svg`/`avif` — `formatCarriesExif` is the single source shared with the `exif` format-conflict validation): such targets never pay the lazy-chunk fetch and never warn about it.

| Edit | Tag | Editable encoding | Write rule |
| --- | --- | --- | --- |
| `make`, `model` | `Make` (271), `Model` (272) in IFD0 | ASCII | New string byte length ≤ `count - 1`; NUL-padded to `count` |
| `exposureTime` | `ExposureTime` (33434) in Exif IFD | RATIONAL, count 1 | Positive seconds (`round(v * 10000) / 10000`, numerator must fit 32 bits) or `'num/den'` (both positive integers ≤ `0xFFFFFFFF`, no reduction) |
| `fNumber` | `FNumber` (33437) in Exif IFD | RATIONAL, count 1 | `round(v * 10000) / 10000`; numerator must fit 32 bits and be ≥ 1 |
| `iso` | `ISOSpeedRatings` (34855) in Exif IFD | SHORT or LONG, count 1 | Positive integer ≤ `0xFFFFFFFF`; a SHORT does not accept values above `65535` (edit skipped) |
| `focalLength` | `FocalLength` (37386) in Exif IFD | RATIONAL, count 1 | `round(v * 10000) / 10000`; numerator must fit 32 bits and be ≥ 1 |
| `dateTimeOriginal` | `DateTimeOriginal` (36867) in Exif IFD | ASCII | Same field-size rule as `make`/`model` |
| `lensModel` | `LensModel` (42036) in Exif IFD | ASCII | Same field-size rule as `make`/`model` |

RATIONAL values are always offset-only (8 bytes per component per TIFF 6.0) — the target offset is validated against the block and the overlap guard before writing; an inline-looking RATIONAL entry is skipped.

**Strip targets** compose with `set`:

- **`'gps'`** follows IFD0 tag 34853 (`GPSInfo`) and zeroes (a) the 4-byte value field of that pointer entry, (b) every GPS IFD table in its chain (entry count, entries, next-IFD pointer), and (c) every external data region the GPS entries reference. Before zeroing anything it verifies the GPS chain does not overlap another IFD table or non-GPS tag data and every external region is in bounds and overlaps neither any IFD table nor any other tag's data; on any violation — or a malformed GPS pointer/IFD — the **whole** GPS strip is refused (no partial erasure) and reported unverified: the conversion withholds injection. Absent or zero pointer is a no-op (verified — there is no GPS to strip).
- **`'serial'`** zeroes the payload of the standard EXIF 2.3 ASCII identifier tags across the **whole linked Exif sub-IFD chain**: `ImageUniqueID` (42016), `CameraOwnerName` (42032), `BodySerialNumber` (42033), `LensSerialNumber` (42037). Inline values (count ≤ 4) have their 4-byte value field zeroed; external values have `count` bytes zeroed at the tag's offset. The entry and its `count` remain, so readers see an empty string. Absent tags are a no-op (verified); a wrong TIFF type, a non-ASCII payload, or a failing bounds/overlap check skips that tag **and marks the strip unverified** — the conversion withholds injection rather than ship a block whose identifiers may survive.

Orientation (274) and vendor MakerNote fields are intentionally excluded — the pipeline normalizes orientation to upright output, and MakerNote serials/AF data are proprietary. If the lazy `exif` chunk cannot be fetched: a strip request (including `'safe'`) **withholds injection** — shipping no metadata beats shipping unstripped metadata — while a set-only request keeps the injection attempt — but the injector itself lives in that chunk, so when the chunk is unavailable no EXIF reaches the output in either case (the unedited-block outcome occurs only when the render-stage import succeeds after a transient pre-pass failure); either way the one-time warning still applies. A strip that **cannot be verified** (malformed or unusual block structure) withholds injection too — and logs its own one-time warning, so a withheld injection never looks like a file with no Exif item.

### Render options (`colorSpace` / `background`)

Two render-stage options ride the conversion's trailing options bag (the frozen nine-positional internal prefix is untouched; these are named fields on the 10th `renderOptions` parameter):

**`colorSpace: 'srgb' | 'display-p3'`** (default `'srgb'`) — `'display-p3'` requests a P3-tagged 2D context via the context-creation settings (`getContext('2d', { colorSpace })`; the `OffscreenCanvas` constructor takes only `(width, height)` — there is no constructor-level color space). Fresh canvases are created per conversion, so the creation-time-only attribute always applies. Honest semantics:

- The option **tags the canvas/encode path wider; it does not color-convert decoded sRGB pixel values**. Every canvas of one conversion (target + the source canvas the transform/background path draws through) is created with the same requested space, so pixel values are placed into the requested canvas color space without gamut mapping of the source values.
- Engines that ignore the request yield an sRGB context and the conversion **proceeds silently** — no probe, no error (unlike AVIF there is no mislabel hazard: a JPEG from an sRGB context is still a valid JPEG, just narrower gamut).
- Whether the encoder embeds a P3 ICC profile is **engine-dependent** — `toBlob` may emit untagged P3, and consumers may need external tagging. Recommended for P3-tagged sources; verify per engine. No capability claim beyond measurement.
- Any value outside the union rejects up front with `invalid_input`.

**`background: string`** — a CSS color (e.g. `'#000'`, `'white'`, `'rgb(10 20 30)'`) the raster is composited over before encode:

- The color is **parsed on a throwaway 1×1 canvas before any decode work** (a pre-decode gate alongside the environment/capability probes): an unparsable value rejects with `invalid_input` without booting the decoder. In DOM-less realms the environment gate fires first (`unsupported_environment`), as with every canvas-dependent path.
- When set, the render stage always takes the source-canvas path — the matte fills the **post-transform target geometry** (orientation/crop/resize applied) first, then the raster is drawn over it so alpha composites naturally. (`putImageData` on the target would overwrite the matte, so the direct-write fast path is used only when no background is set.)
- Works for every target format; JPEG/WebP/AVIF drop the alpha (the matte replaces transparency), PNG/SVG keep it (the matte sits under the raster's transparent regions only where alpha < 255).
- The `maxBytes` budget search runs on the filled raster — the fill happens once, before the encode loop.

### Portrait blur (`portrait`)

`portrait: { aperture, focus?, source?, bokeh? }` applies depth-driven background blur to a converted image using the container's depth auxiliary map (the same channel [`decodeHeicDepth`](#decodeheicdepthinput-options) exposes). It is a product feature built on the depth foundation, not an Apple Photos emulator:

- **Additive by default; bidirectional with `portrait.source`.** iPhone Portrait HEICs store a primary image that already has the phone's default Portrait blur baked in, and newer captures may record neither a portrait-effects matte nor `SimulatedAperture`. Without `source`, `portrait` only **adds** blur relative to that stored raster: `aperture: 16` (the narrowest f-stop) returns the stored pixels unchanged, while smaller apertures (`1.4` = strongest) increase the blur applied to pixels whose depth differs from the resolved focus plane (blur is proportional to `|disparity − focus|`, so `disparity = focus` holds the plane sharp). Pass `portrait.source` (the paired unblurred original HEIC) to use its primary pixels — the main `input` still supplies the depth map and optional matte — enabling bidirectional blur from sharp `f/16` to shallow `f/1.4`. It still does not match Apple's proprietary renderer. Files without `SimulatedAperture` work — the option supplies the target aperture; `DecodedDepth.simulatedAperture` is informational.
- **Focus and matte.** `focus` is an optional normalized nearness plane in `[0, 1]` (`0` = far, `1` = near); omitted, the focus heuristic picks the 90th-percentile nearness plane (raw 10th percentile for `uniform-z`, exact-sample histogram; a uniform depth plane is a no-op). When the container carries Apple's portrait-effects matte, `convertHeic` decodes it automatically and damps blur on the foreground (with an explicit focus dragged behind the subject, damping relaxes so the subject can blur naturally); semantic mattes beyond the default portrait-effects matte require [`decodeHeicMatte({ auxType })`](#decodeheicmatteinput-options).
- **Validation before I/O.** `portrait` must be a plain object with `aperture` finite in `[1.4, 16]` (inclusive), optional `focus` finite in `[0, 1]`, and optional `bokeh` `'pyramid' | 'disc'`; anything else rejects with `invalid_input` before input resolution or decoder boot. An injected `decoder` that does not implement [`decodeDepth`](#iheicdecoder) rejects with `invalid_input` up front (matte decoding runs only when it also implements `decodeMatte`). Worker APIs validate on the calling thread and pass the plain option object through to the conversion inside the worker.
- **Strategy and lifecycle.** `portrait` pins the libheif decode strategy (even if `nativeDecode: true` / `'auto'`) because depth extraction needs libheif's depth-channel API. `convertHeic` decodes the primary (from `source` when set) plus depth and optional matte from the same decoder before freeing it, then lazily loads the portrait render stage: `bokeh: 'disc'` tries `dist/portrait-webgl-*.mjs` (falling back to the pure-JS renderer on any WebGL failure) and otherwise imports `dist/portrait-*.mjs` (`module_load_failed` if that chunk fetch fails; original failure on `cause`). A file without a depth channel rejects with the additive `no_depth` error code (never silently drops the option). `convertMany({ reuseDecoders: true })` pools libheif decoders for portrait batches normally.
- **Geometry.** Blur runs on the stored primary pixels before EXIF edits, orientation, crop, resize, `background`, and encoding — the depth map's stored-pixel layout matches the decoded primary (`irot`/`imir` are already applied by libheif), while EXIF-only rotation, crop, and resize stay in the existing render stage. Shared optical inputs live in `render/portrait-optics.ts`; the pyramid renderer is premultiplied-alpha blur with bilinear depth/matte upsampling (short-side radius 0.6%, min 2 px), while the WebGL disc renderer uses a Vogel-disc fragment shader with depth-aware bleed suppression (short-side 0.8%).
- **Interactive preview.** [`createPortraitPreview`](#createportraitpreviewimage-depth-options) returns a reusable `PortraitPreviewSession` over the same WebGL/pyramid renderers so aperture/focus slider updates re-render without re-decoding; default-focus optics are cached lazily per session.
- **Environment.** The renderers are pure JS/WebGL, but `portrait` is a conversion option, so the conversion still requires a canvas (browser) — in Node.js use [`decodeHeicDepth`](#decodeheicdepthinput-options)/[`decodeHeicMatte`](#decodeheicmatteinput-options) for raw depth/matte access and apply your own encoding pipeline.
- **Performance.** The 3024×4032 + 576×768 iPhone-sized case is benchmarked by `test/browser/measure-portrait.mjs` (Chromium, gate ≤ 1,000 ms added; measured ~670–740 ms median on a dev Mac). The renderer chunks are lazy and default conversions pay no depth/renderer cost.

```ts
import { convertHeic } from '@keeratita/heic-converter';

// e.g. add background blur equivalent to f/2.0 on an iPhone Portrait HEIC
const jpeg = await convertHeic(portraitFile, {
  to: 'jpeg',
  portrait: { aperture: 2 },
});
```

### Output size budget (`maxBytes`)

`maxBytes` caps the size of the encoded output in bytes and must be a positive safe integer — otherwise `invalid_max_bytes`. The library searches encoder quality downward from the requested `quality` (floor `0.1`, at most 7 encode attempts in total) until the encoded image fits the budget, and returns the highest-quality fitting encode. When the budget is unreachable even at the floor, the smallest encode is returned without throwing: the budget is a target, not a guarantee. The raster is built once and re-encoded, never rebuilt.

Two measurement details:

- The budget is measured on the encoded image **after** EXIF injection — with `preserveExif: true`, the injected block counts against the cap.
- With `output: 'dataUrl'`, base64 inflates the measured bytes by ~33%: the cap applies to the encoded image, so divide it by ~1.33 if the limit is meant for the data-URL string.

Lossy targets only: combining `maxBytes` with `to: 'png'` or `'svg'` throws `invalid_format` — canvas PNG encoding ignores the quality parameter, and SVG wraps the raster at its lossless size, so the search cannot shrink either.

In the worker APIs, `timeoutMs` covers the whole search: one per-call deadline including queue wait, decode, and every encode attempt. An `AbortSignal` is checked between encode attempts, so cancellation lands promptly even during a long search.

The search itself ships as a lazy chunk (`dist/encode-budget-*.mjs`) — consumers who never set a budget do not pay its bytes; a consumer who does pays one small chunk fetch, and a fetch failure rejects with `max_bytes_load_failed` rather than silently converting without the budget.

### Decode strategy (`nativeDecode`)

HEIC is a system format on Apple platforms and Windows; the native strategy decodes with the platform's own stack via `createImageBitmap` + `OffscreenCanvas` — hardware decode, and the ~235 KB gzipped libheif payload (plus its glue chunk) is never fetched. **Native-first is the default posture**: an absent `nativeDecode` behaves as `'auto'` (try the platform decoder, fall back to libheif on any failure). The flip shipped behind an objective measurement gate (Chromium 160, headless; harness `test/browser/measure-n7.mjs`): added median latency vs the explicit-`false` baseline — single small conversion 0.10 ms, single 24.5 MP conversion 3.10 ms (of ~673 ms, invisible), `reuseDecoders` batch 0.30 ms, default batch 0.13 ms/item; all inside the ≤ 2 ms (single/batch) and ≤ 5 ms (large) limits. On HEIC-capable hosts the default is also ~4× faster decode with zero WASM payload. The costs and the escape hatches:

- **Engines without a native HEIC decoder** pay one failed `createImageBitmap` attempt per conversion before the libheif fallback — measured 0.1–0.3 ms typically, up to ~3 ms on a 24.5 MP image (of ~673 ms total). A decode-class refusal (corrupt data, size caps, the platform simply not reading HEIC) never marks the realm: one bad upload cannot cost the page native speed.
- **`nativeDecode: false`** pins libheif explicitly — no native attempt at all (the byte-for-byte reference path).
- **Pinning options** — any truthy `preserveExif` (incl. `'safe'`; the native path yields no Exif item) or `applyOrientation: false` (cannot report stored geometry) — pin libheif regardless of the flag.
- **`reuseDecoders: true`** pools the bundled libheif decoder unless native is EXPLICITLY selected and eligible: default options plus `reuseDecoders` never pay a failed native attempt per item (single source: `batchPoolEligible` in `src/strategy.ts`).
- **Node**: `convertHeic` rejects at the environment gate (no canvas) before the native chunk is imported; the sticky-refusal path (`initialize()` throws `decoder_init_failed` → realm marked → later conversions skip native) applies to realms that have canvas but no `createImageBitmap`, and the one-time native-chunk import measured 0.27 ms (cached re-import 0.02 ms).

There is no HEIC-support API, so support is discovered by trying: with native-first, every conversion IS the probe. If the platform lacks the APIs (`createImageBitmap` / `OffscreenCanvas`), the library marks the realm native-ineligible, skips the attempt for later calls, and logs a one-time `console.warn` breadcrumb. A refusal of an individual file — corrupt data, a declared size beyond the decode caps (16384 px per side and 64 MP total, the same budgets the WASM path enforces), a transient 2D-context failure — is treated as a property of the input, not the realm: that conversion retries with libheif and later files still try natively. Cancellation via `signal` is never a verdict. The caller sees the same successful result either way; native errors never surface.

Constraints by design:

- **Fallback rules** — libheif is always used when a `decoder` is injected, any truthy `preserveExif` incl. `'safe'` (the native path yields no Exif item), or `applyOrientation: false` (it cannot report stored geometry).
- **Orientation** — the platform applies the display transform (EXIF and `irot`/`imir`); results are upright with no pending orientation.
- **Progress** — fires at completion only; tile-level progress is a libheif feature.
- Node.js has no `createImageBitmap`: `convertHeic` there rejects at the environment gate (no canvas) before the native chunk is imported, and the raw-decode entry points are libheif-only anyway.

---

## Types

### `HeicInput`

```ts
type HeicInput = Blob | ArrayBuffer | ArrayBufferView;
```

`File` is a `Blob`, so the union's first arm covers it. `ArrayBufferView` covers `Uint8Array`, `DataView`, and every other typed array (read as raw bytes via `byteOffset`/`byteLength`, including `SharedArrayBuffer`-backed views). At runtime the resolver also accepts cross-realm `Blob`/`File` objects (duck-typed via `arrayBuffer()`). A bare `SharedArrayBuffer` (not a view) and anything else reject with `invalid_input`.

### `HeicInfo`

```ts
interface HeicInfo {
  width: number;
  height: number;
  orientation?: number;
  exif?: HeicExifSummary;
  hasTransform: boolean;
  imageCount: number;
  hasGainMap: boolean;
  hasDepth: boolean;
  depth?: HeicDepthSummary;
  matteTypes?: string[];
  brand: string;
}
```

The shape [`getHeicInfo`](#getheicinfoinput) resolves to — container facts parsed from the bytes, with no decoder involved.

| Field | Notes |
| --- | --- |
| `width`, `height` | Coded extents (`ispe`) of the primary image item. An **upper bound** on the display dimensions `convertHeic` produces, modulo the orientation axis swap for EXIF orientations 5–8: clean-aperture crops and grid composition can only shrink or rearrange them, never grow them |
| `orientation` | EXIF tag 274 semantics, reported only when in `2`–`8` and no `irot`/`imir` transform appears in the container (`1` and absent both mean upright — the decoder withholds `1` the same way, so the two agree by construction). Worst case is "not rotated", never double-rotated — the same suppression policy as [`DecodedImage.orientation`](#decodedimage) |
| `exif` | Shooting-metadata summary read from the Exif item during the same whole-buffer signature scan — absent when the container carries no Exif item or the TIFF is unparsable (the peek never throws for content). See [`HeicExifSummary`](#heicexifsummary) |
| `hasTransform` | `true` when an `irot` or `imir` appears anywhere in the container — presence semantics matching the decoder's own container scan; an identity rotation counts |
| `imageCount` | Top-level image items: `iinf` entries in an image format (`hvc1`, `avc1`, `av01`, `grid`) minus items referenced as `dimg` tiles by another image item (a `tmap` gain-map item deriving from the photo does not exclude it), minus `auxl` auxiliary sources (gain maps, masks — the referencing side), minus `thmb` thumbnails (the referencing side) |
| `hasGainMap` | `true` when the container declares an Apple gain-map item (`iinf` type `tmap` — the UDR marker on iPhone 17 Pro Max and later). Informational only: libheif 1.23.7's C API exposes no gain-map surface, so [`convertHeic`](#convertheicinput-options) renders the base layer — a valid SDR image whose HDR highlights are not tone-mapped |
| `hasDepth` | `true` when an auxiliary item with a depth `auxC` type (`urn:mpeg:hevc:2015:auxid:2` or `urn:mpeg:mpegB:cicp:systems:auxiliary:depth`) is linked to the primary image via `auxl`; malformed/unlinked aux items do not count. The pixels are accessible through [`decodeHeicDepth`](#decodeheicdepthinput-options) or the [`portrait`](#portrait-blur-portrait) conversion option |
| `depth` | Optional [`HeicDepthSummary`](#heicdepthsummary) of the linked depth item — present when `hasDepth` is `true` and its `ispe` is readable and non-zero (zero/missing `ispe` still reports `hasDepth: true` with `depth` undefined); XMP-derived fields are optional and fail-safe |
| `matteTypes` | Apple auxiliary matte type URIs linked to the primary image via `auxl` (e.g. `urn:com:apple:photo:2018:aux:portraiteffectsmatte` or semantic mattes), distinct and capped at 16; omitted when none are present. The default portrait-effects matte is consumed automatically by the [`portrait`](#portrait-blur-portrait) conversion option; semantic mattes require an explicit [`decodeHeicMatte({ auxType })`](#decodeheicmatteinput-options) call |
| `brand` | The `ftyp` major brand, a four-character string (e.g. `"heic"`) |

Peek cost is pure JavaScript over the container bytes — a 3 MB real-world iPhone fixture peeks in milliseconds — which makes it the recommended pre-decode gate for large uploads: check the dimensions before paying decoder-boot cost.

### `HeicDepthSummary`

The depth-channel summary [`HeicInfo.depth`](#heicinfo) reports, read from the depth auxiliary item's `auxC`/`pixi`/`ispe` properties, its `iloc` extent, and the bounded XMP of a `mime` item whose `cdsc` targets the depth item (decoy XMP attached to the primary or other items is ignored):

```ts
interface HeicDepthSummary {
  width: number;
  height: number;
  bitDepth?: number;
  floatMinValue?: number;
  floatMaxValue?: number;
  simulatedAperture?: number;
  accuracy?: string;
}
```

| Field | Notes |
| --- | --- |
| `width`, `height` | Coded extents (`ispe`) of the depth auxiliary item — iPhone Portrait maps are typically ~576×768 for a 3024×4032 primary |
| `bitDepth` | First channel's `pixi` bit depth, when declared (usually `8`; 16-bit depth maps report `16`) |
| `floatMinValue`, `floatMaxValue` | `apdi:FloatMinValue` / `apdi:FloatMaxValue` from the depth item's XMP scale, when present |
| `simulatedAperture` | `depthBlurEffect:SimulatedAperture` (validated finite in `0.5`–`64`), when the file records it. Newer iPhone capture pipelines may omit it |
| `accuracy` | `depthData:Accuracy` (e.g. `"relative"`, `"absolute"`), when present |

Every field except `width`/`height` is optional and fail-safe: malformed XMP, missing/oversized `iloc` extents, or unreadable tags omit fields (or the whole `depth` summary when the item has no readable, non-zero `ispe`; `hasDepth` stays `true` and `depth` is `undefined`) — the peek never throws for content. `imageCount` does not count the depth aux item (aux items are excluded). A structurally valid depth item still reports `hasDepth: true` even if its XMP is absent or malformed.

### `HeicExifSummary`

The summary [`HeicInfo.exif`](#heicinfo) reports — shooting parameters and a GPS presence verdict, read from the Exif item without decoding:

```ts
interface HeicExifSummary {
  fNumber?: number;
  iso?: number;
  focalLength?: number;
  dateTimeOriginal?: string;
  lensModel?: string;
  make?: string;
  model?: string;
  hasGps: boolean;
}
```

| Field | Notes |
| --- | --- |
| `fNumber` | FNumber (33437) as a float, e.g. `2.8`. Apple writes exact integer ratios that are not the decimal shorthand their lens labels advertise (a fixture labelled `f/1.78` reads back `1244236/699009`) |
| `iso` | ISOSpeedRatings (34855), SHORT or LONG |
| `focalLength` | FocalLength (37386) in millimetres, as a float |
| `dateTimeOriginal` | DateTimeOriginal (36867), NUL-trimmed |
| `lensModel` | LensModel (42036), NUL-trimmed |
| `make`, `model` | Make (271) / Model (272) from IFD0, NUL-trimmed |
| `hasGps` | `true` when IFD0 carries a GPSInfo pointer (34853) that is non-zero, ≥ 8, in bounds, and points at a readable IFD table. `false` when the tag is absent **or the pointer was zeroed by a GPS strip** — a `preserveExif: 'safe'` / `strip: ['gps']` conversion output peeks `hasGps: false` |

Every field except `hasGps` is optional: an absent tag, an unreadable value, a wrong TIFF type, or a zero-denominator RATIONAL simply omits it; first matching tag wins among duplicates. The summary is fail-safe — an unparsable TIFF withholds `HeicInfo.exif` entirely rather than throwing.

### `LivePhotoParts`

The shape [`heicFromLivp`](#heicfromlivpinput) resolves to — the unpacked contents of a `.livp` archive:

```ts
interface LivePhotoParts {
  heic: Uint8Array;
  mov: Uint8Array | null;
  contentIdentifier?: string;
}
```

| Field | Notes |
| --- | --- |
| `heic` | The still image: the first `.heic`/`.heif` entry in central-directory order. Required — an archive without one rejects with `invalid_livp`. Entry names are not a content guarantee: validate with [`isHeic`](#isheicinput) (or decode) before use |
| `mov` | The video: the first `.mov`/`.mp4` entry in central-directory order, or `null` when the archive carries none |
| `contentIdentifier` | Apple ContentIdentifier, read ONLY from the `.mov`'s QuickTime metadata key `com.apple.quicktime.content.identifier` — the still-image MakerNote identifier is deliberately not read (vendor MakerNote parsing is out of scope). Absent when the MOV lacks the key, its metadata is malformed, or no MOV was extracted. Pairs a still with its video across AirDrop/email re-exports that rename the files |

### `ImageFormat`

```ts
type ImageFormat = 'jpeg' | 'jpg' | 'png' | 'svg' | 'webp' | 'avif';
```

### `SUPPORTED_FORMATS`

```ts
const SUPPORTED_FORMATS: readonly ImageFormat[]; // ['jpeg','jpg','png','svg','webp','avif']
```

### `DEFAULT_QUALITY`

```ts
const DEFAULT_QUALITY = 0.92;
```

### `OutputShape`

```ts
type OutputShape = 'blob' | 'dataUrl' | 'arrayBuffer';
```

| Value | Returns | Use for |
| --- | --- | --- |
| `'blob'` | `Blob` | Previews, `URL.createObjectURL`, downloads (default) |
| `'dataUrl'` | `string` (`data:image/…;base64,…`) | `<img src>`, inline previews |
| `'arrayBuffer'` | `ArrayBuffer` | Upload bodies, WebCodecs, custom pipelines |

### `ConvertResult`

```ts
type ConvertResult<S extends OutputShape> =
  S extends 'dataUrl' ? string
  : S extends 'arrayBuffer' ? ArrayBuffer
  : Blob;
```

The mapping is driven by the generic `output` option, so `await convertHeic(f, { output: 'dataUrl' })` is typed `string` with no cast.

### `ConvertOptions`

The option bag accepted by [`convertHeic`](#convertheicinput-options); see [Shared options](#shared-options) for the field-by-field table. Structurally it extends [`ResizeOptions`](#resizeoptions).

### `ExifEditOptions`

The option bag accepted by [`ConvertOptions.exif`](#exif-editing-exif); requires a truthy `preserveExif` (`true` or `'safe'`) and a JPEG/PNG target.

```ts
interface ExifEditOptions {
  set?: ExifEdits;
  strip?: Array<'gps' | 'serial'>;
}
```

| Field | Type | Description |
| --- | --- | --- |
| `set` | [`ExifEdits`](#exifedits) | Tag values to rewrite in place. Best-effort at runtime — inapplicable tags are skipped |
| `strip` | `Array<'gps' \| 'serial'>` | Privacy strip targets. `'gps'` zeroes the GPS IFD, its external data, and the IFD0 pointer; `'serial'` zeroes the standard EXIF 2.3 ASCII identifier payloads while keeping their entries |

### `ExifEdits`

```ts
interface ExifEdits {
  fNumber?: number;
  exposureTime?: number | string;
  iso?: number;
  focalLength?: number;
  dateTimeOriginal?: string;
  lensModel?: string;
  make?: string;
  model?: string;
}
```

All fields are optional and ASCII strings must contain only code points ≤ `0x7F`. Numeric `fNumber`/`focalLength`/`exposureTime` values must be finite and positive with `round(value * 10000)` in `1..0xFFFFFFFF`; a string `exposureTime` must match `^[1-9]\d*/[1-9]\d*$` with both parts ≤ `0xFFFFFFFF`; `iso` must be a positive integer ≤ `0xFFFFFFFF`. See [EXIF editing](#exif-editing-exif) for the per-tag applicability and field-size rules.

### `ConvertManyOptions`

Same as `ConvertOptions` with `onProgress` replaced by the batch signature, plus `concurrency`, `continueOnError`, and `reuseDecoders` — see [`convertMany`](#convertmanyinputs-options).

### `PortraitOptions`

The option bag accepted by [`ConvertOptions.portrait`](#portrait-blur-portrait):

```ts
interface PortraitOptions {
  /** Simulated f-number in [1.4, 16]; smaller = more added blur, 16 = stored raster. */
  aperture: number;
  /** Optional normalized nearness focus plane in [0, 1] (0 = far, 1 = near). */
  focus?: number;
  /** Optional unblurred original image (e.g. IMG_XXXX.HEIC) for bidirectional blur. */
  source?: HeicInput;
  /** 'pyramid' (default pure JS) or 'disc' (WebGL Vogel-disc bokeh with fallback). */
  bokeh?: PortraitBokeh;
}

type PortraitBokeh = 'pyramid' | 'disc';
```

`aperture` must be a finite number in `[1.4, 16]` inclusive; anything else rejects up front with `invalid_input`. The option adds depth-driven blur to the stored primary (which already carries the phone's baked Portrait blur) — see [Portrait blur](#portrait-blur-portrait) for the honest limits.

### `DecodedDepth` / `DepthScale` / `DepthRepresentation`

The shape [`decodeHeicDepth`](#decodeheicdepthinput-options) resolves to (or `null` when the file has no depth channel):

```ts
type DepthRepresentation =
  | 'uniform-inverse-z'
  | 'uniform-disparity'
  | 'uniform-z'
  | 'nonuniform-disparity';

interface DepthScale {
  storedFormat?: string;
  nativeFormat?: string;
  intMinValue?: number;
  intMaxValue?: number;
  floatMinValue?: number;
  floatMaxValue?: number;
  accuracy?: string;
  quality?: string;
  filtered?: boolean;
}

interface DecodedDepth {
  width: number;
  height: number;
  bitDepth: 8 | 16;
  data: Uint8Array | Uint16Array;
  representation?: DepthRepresentation;
  dMin?: number;
  dMax?: number;
  zNear?: number;
  zFar?: number;
  scale?: DepthScale;
  simulatedAperture?: number;
}
```

| Field | Notes |
| --- | --- |
| `width`, `height` | Coded dimensions of the depth auxiliary item |
| `bitDepth`, `data` | `8` (`Uint8Array`) or `16` (`Uint16Array`), row-major stored samples with stride padding stripped — owned JS copies, samples are raw (not converted to metres/disparity) |
| `representation` | libheif's depth representation encoding, when available: `uniform-inverse-z`, `uniform-disparity`, `uniform-z`, or `nonuniform-disparity` |
| `dMin`, `dMax` | Minimum/maximum disparity/depth values from libheif's representation info (e.g. `0.348389`/`0.655762` on a uniform-disparity iPhone map) |
| `zNear`, `zFar` | Near/far depth bounds from the representation info, when declared |
| `scale` | Parsed `apdi`/`depthData` XMP attached to the depth item: format fourccs (`storedFormat`, `nativeFormat`), stored integer bounds (`intMinValue`/`intMaxValue`), represented float bounds (`floatMinValue`/`floatMaxValue`), accuracy/quality/filtered. Every field is optional and fail-safe |
| `simulatedAperture` | `depthBlurEffect:SimulatedAperture` (validated finite in `0.5`–`64`), when the depth item's XMP records it; absent on newer files that omit it or when malformed |

### `DecodeOptions`

The option bag accepted by [`decodeHeic`](#decodeheicinput-options), [`decodeHeicDepth`](#decodeheicdepthinput-options), and [`decodeHeicMatte`](#decodeheicmatteinput-options) (whose `DecodeMatteOptions` extension adds `auxType`): `decoder` (an injected [`IHeicDecoder`](#iheicdecoder) — never freed by the library, caller-owned exactly as in `ConvertOptions`; for `decodeHeicDepth` it must implement `decodeDepth`, for `decodeHeicMatte` it must implement `decodeMatte`), `onProgress` (the same progress contract as `convertHeic`: clamped 0–100, 100% withheld until success, a throwing callback surfaces as `progress_callback_failed`), and `signal` (cooperative cancellation at stage boundaries; the synchronous WASM decode cannot be preempted mid-call). Deliberately minimal — the raw-decode entry points produce pixels, depth, or mattes, not encoded images, so there is no format/quality/resize surface, and they are libheif-only in v1: the platform-native strategy is a `convertHeic` concern (native-first by default there) and does not apply to raw decode.

### `DecodeAllOptions`

The option bag accepted by [`decodeHeicAll`](#decodeheicallinput-options): `onProgress` (one monotonic 0–100 percentage across the whole container — each image's internal events are mapped into its `[i, i+1)/count` band; otherwise the same contract as `convertHeic`: clamped, 100% withheld until success, a throwing callback surfaces as `progress_callback_failed`) and `signal` (cooperative cancellation, honored at image boundaries: checked before the first image and after each inter-image yield, so an aborted call stops launching further images instead of burning the whole container; a single image's WASM decode still cannot be preempted mid-call). Deliberately minimal, and with one structural difference from [`DecodeOptions`](#decodeoptions): no `decoder` injection — the multi-image surface belongs to `LibheifDecoder`, and the public [`IHeicDecoder`](#iheicdecoder) contract stays single-image.

### `WorkerConvertOptions`

`Omit<ConvertOptions, 'decoder'>` plus `workerUrl`, `workerType`, `timeoutMs`, and `maxConcurrentWorkers` — see [`convertHeicInWorker`](#convertheicinworkerinput-options).

### `WorkerBatchOptions`

`Omit<WorkerConvertOptions, 'onProgress'>` plus the batch-signature `onProgress` and `continueOnError` — see [`convertManyInWorker`](#convertmanyinworkerinputs-options).

### `ResizeOptions`

```ts
interface ResizeOptions { maxWidth?: number; maxHeight?: number; scale?: number }
```

### `CropOptions`

```ts
interface CropOptions { x?: number; y?: number; width: number; height: number }
```

`x`/`y` default to `0` and must be non-negative integers; `width`/`height` are required positive integers. Units are post-orientation display pixels.

### `ConvertItemResult`

```ts
type ConvertItemResult<T = Blob> =
  | { index: number; ok: true; result: T }
  | { index: number; ok: false; error: Error };
```

The element type of a `continueOnError` batch. `error` is always an `Error` — a non-`Error` throw from a decoder is wrapped.

---

## Decoders

### `IHeicDecoder`

The contract behind `options.decoder`, implemented by [`LibheifDecoder`](#libheifdecoder). Supply your own to swap the decoding engine (a server-side decoder, a different codec, a mock in tests).

```ts
interface IHeicDecoder {
  initialize(): Promise<void>;
  decode(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedImage>;
  decodeDepth?(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedDepth | null>;
  decodeMatte?(
    data: Uint8Array,
    auxType?: string,
    onProgress?: (percent: number) => void
  ): Promise<DecodedMatte | null>;
  free(): void;
}
```

Lifecycle rules the library follows, which implementations may rely on:

- `initialize()` is called before every `decode()`; repeated/concurrent calls must be cheap (memoize the load).
- `decode()` is awaited before the library calls `free()`, so the returned `DecodedImage` must not reference decoder-owned memory that `free()` releases — copy pixels out. The same ownership rule applies to `decodeDepth()` and `decodeMatte()` results.
- `decodeDepth` is optional: implemented by [`LibheifDecoder`](#libheifdecoder), it returns the container's depth map or `null` when none exists. Calls that require depth ([`decodeHeicDepth`](#decodeheicdepthinput-options) or [`convertHeic`](#convertheicinput-options) with `portrait`) reject an injected decoder lacking it with `invalid_input` before initializing it.
- `decodeMatte` is optional: implemented by [`LibheifDecoder`](#libheifdecoder), it returns a named auxiliary matte (defaulting to Apple's portrait effects matte) or `null` when none matches. [`decodeHeicMatte`](#decodeheicmatteinput-options) rejects an injected decoder lacking it with `invalid_input`; `convertHeic`'s `portrait` path skips matte decoding when an injected decoder does not implement it.
- `free()` is called at most once per conversion, and **never** on a decoder you injected: you own its lifetime.
- With `convertMany`, one injected instance is shared by all concurrent conversions, so `decode()` must be safe to call concurrently (no shared mutable state across in-flight decodes).

### `DecodedImage`

```ts
interface DecodedImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  exif?: Uint8Array;
  orientation?: number;
}
```

| Field | Notes |
| --- | --- |
| `width`, `height` | Size of the **stored** pixels. `irot`/`imir` files already come back with swapped dimensions because the decoder applied the transform |
| `data` | RGBA, interleaved, row-major, 4 bytes per pixel. Always JS-owned — never a view into the WASM heap — so it stays valid after `free()` and can go straight into `new ImageData(...)` / `putImageData` |
| `exif` | The source EXIF block normalized to the JPEG APP1 payload form (`"Exif\0\0"` + TIFF), present when the file carries an Exif item — reported independently of `orientation`. Pass it to your own encoder (e.g. `sharp`'s `.withMetadata({ exif })`) to keep metadata |
| `orientation` | EXIF tag 274 semantics, `1`–`8`, describing the **stored** pixels. Absent or `1` means nothing is pending. Only ever `> 1` when no `irot`/`imir` fourcc appears in the container, so the conservative worst case is "not rotated" rather than double-rotated. `convertHeic` applies it automatically; raw `decode()` consumers must apply it themselves |

### `LibheifDecoder`

Constructed as `new LibheifDecoder(options?)`. The default `IHeicDecoder`: `libheif` + `libde265` compiled to WebAssembly with Emscripten and `-s DYNAMIC_EXECUTION=0` (no `eval()` / `new Function()`, so no `'unsafe-eval'` in CSP).

```ts
class LibheifDecoder implements IHeicDecoder {
  constructor(options?: LibheifDecoderOptions);
  initialize(): Promise<void>;
  decode(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedImage>;
  decodeDepth(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedDepth | null>;
  decodeAll(data: Uint8Array, onProgress?: (percent: number) => void): Promise<DecodedImage[]>;
  free(): void;
}
```

| Method | Guarantees |
| --- | --- |
| `initialize()` | On first async use, loads the lazy decoder wrapper chunk, then the glue chunk, and instantiates the module. Load promises are memoized, so concurrent calls load at most once per instance; a failed load is retryable. Rejects are surfaced by the callers as `decoder_init_failed` |
| `decode(data, onProgress?)` | Decodes to raw RGBA. Callable without a prior `initialize()` (it initializes on demand) and callable again after `free()` (it transparently re-initializes). Progress values are normalized to `0`–`100`, and a throwing callback is contained — it never reaches the WASM module or aborts it |
| `decodeDepth(data, onProgress?)` | Decodes the primary image's depth auxiliary channel to owned raw samples + metadata ([`DecodedDepth`](#decodeddepth--depthscale--depthrepresentation)), or resolves `null` when the container has no depth channel. Callable without prior `initialize()`; same progress/containment and fault-mark semantics as `decode()` |
| `decodeAll(data, onProgress?, signal?)` | Decodes every top-level image of one container, primary first (thumbnails, grid tiles, and aux sources excluded). Each image's 0–100 events map into the global `[i, i+1)/count` band; the loop yields a macrotask between images so the UI can breathe; `signal` is honored at those image boundaries (an aborted call stops launching further images); per-image failures name the position ("image *i* of *N*"); the cumulative payload (pixels + EXIF bytes) is capped at 1 GiB — exceeding it rejects with `decode_failed`. This is also the multi-image path for custom WASM hosting: configure `locateFile`/`wasmBinary` on the instance and call it directly (`decodeHeicAll` has no decoder injection). **Not part of `IHeicDecoder`** — that contract stays single-image, so injected decoders are unaffected |
| `free()` | Releases the module and instance. Idempotent, safe while `initialize()` is in flight (the in-flight load is discarded), and clears the fault mark because a fresh module means a fresh heap |

If a decode traps inside the module (`WebAssembly.RuntimeError`, abort), the instance is marked faulted — its emmalloc arena is unusable afterwards — and the error is reported as a typed `decode_failed` with the original on `cause`. `convertMany({ reuseDecoders: true })` uses that mark to free a poisoned instance instead of leasing it to the next item.

### `LibheifDecoderOptions`

| Option | Type | Description |
| --- | --- | --- |
| `locateFile` | `(path: string, prefix: string) => string` | Map the WASM filename to a custom route or CDN. Note the origin must be in your CSP `connect-src` |
| `wasmBinary` | `ArrayBuffer \| ArrayBufferView` | Use these bytes instead of fetching. Accepts a Node `Buffer` (`fs.readFileSync`), which avoids relying on default path resolution in Node |
| `moduleOverrides` | `Record<string, unknown>` | Advanced: merged into the Emscripten module arguments (e.g. `instantiateWasm` for streaming compilation). Keys must not collide with the two above |

```ts
// Node.js: decode raw RGBA, encode externally
import fs from 'node:fs';
import sharp from 'sharp';
import { LibheifDecoder } from '@keeratita/heic-converter';

const decoder = new LibheifDecoder({
  wasmBinary: fs.readFileSync('node_modules/@keeratita/heic-converter/dist/heic-decoder.wasm'),
});
await decoder.initialize();
const { width, height, data, exif } = await decoder.decode(new Uint8Array(fs.readFileSync('in.heic')));
decoder.free(); // pixels and exif are JS-owned and survive this
// Note: `orientation` (when present and > 1) is a rotation you must apply
// yourself here — convertHeic does it for you, raw decode() does not.

let pipeline = sharp(Buffer.from(data), { raw: { width, height, channels: 4 } });
if (exif) pipeline = pipeline.withMetadata({ exif: Buffer.from(exif) });
await pipeline.toFormat('jpeg').toFile('out.jpg');
```

```ts
// Share one compiled module across decoders: Emscripten compiles the WASM
// per LibheifDecoder; pages that create many (or re-instantiate after
// free()) can compile once and hand WebAssembly.instantiate the cached
// Module to every instance. Verified by test/unit/integration.test.ts.
const compiled = await WebAssembly.compile(
  await (await fetch(wasmUrl)).arrayBuffer()
);
const decoder = new LibheifDecoder({
  moduleOverrides: {
    instantiateWasm: (imports: WebAssembly.Imports, receiveInstance: (instance: WebAssembly.Instance) => void) => {
      // Synchronous, and the exports must be returned: wasmExports is
      // assigned from the override's return value.
      return receiveInstance(new WebAssembly.Instance(compiled, imports));
    },
  },
});
await decoder.initialize(); // no fetch, no compile — instantiate only
```

---

## Web Worker protocol

`convertHeicInWorker` / `convertManyInWorker` post one message to your script and wait for one terminal reply.

**Worker reuse:** the transport keeps live workers across a batch — a worker that answered a clean `ok: true` is parked (listeners detached) and adopted by the next request instead of paying boot again, so glue evaluation is paid once per worker, not per item. Workers that timed out, were aborted, or hit a transport error are terminated immediately and never reused. Worker scripts must therefore be request-oriented: keep the `onmessage` handler installed and **do not call `self.close()`** after posting a result — an adopted dead worker answers nothing, and the next queued conversion waits out its `timeoutMs` (the timeout diagnostic says when the lease was adopted).

**Request** (main thread → worker):

```js
worker.postMessage({ id, input, options });
// id      — a per-request correlation token; every reply must echo it
// input   — the HeicInput, structured-cloned
// options — the caller's options minus workerUrl, workerType, timeoutMs,
//           maxConcurrentWorkers, signal, onProgress, and decoder
```

**Replies** (worker → main thread) — only the two types below are understood; anything else is ignored, though the first unrecognised `type` is reported in the `worker_timeout` diagnostic. A reply that does not echo the current request's `id` is **ignored** — it cannot settle (or poison) a lease. A script that stays silent for that reason simply times out, and the diagnostic counts the ignored results.

### `WorkerProgressMessage`

```ts
interface WorkerProgressMessage {
  /** Echoed back from the request this progress belongs to. */
  id: number;
  type: 'progress';
  percent: number;
}
```

Emitted any number of times before the result. `percent` is clamped to `0`–`100` on arrival, and a `100` from the worker is ignored: the library emits `100` itself, and only on success.

### `WorkerResultMessage`

```ts
interface WorkerResultMessage {
  /** Echoed back from the request this result answers. */
  id: number;
  type: 'result';
  ok: boolean;
  /** Exactly what convertHeic returned inside the worker for the chosen `output`. */
  blob?: Blob | string | ArrayBuffer;
  /** Human-readable failure text when `ok` is false. */
  error?: string;
}
```

Post exactly one per request. The first `result` echoing the request's `id` settles the promise: a clean `ok: true` with a payload parks the worker for reuse, any other result terminates it. A duplicate or late reply (wrong or missing `id`) is ignored, so it can never settle the pooled worker's next lease. The `blob` field name is kept for protocol compatibility even though it carries a string for `output: 'dataUrl'` and an `ArrayBuffer` for `output: 'arrayBuffer'`; a `result` with `ok: true` but no payload settles as a failure (`worker_failed`) and terminates the worker.

Reference implementation (mirrors `docs/worker.js`, which imports the built ESM entry directly):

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

Requirements and gotchas:

- The script must be reachable at `workerUrl` and served as `text/javascript`. A blocked or mis-typed script surfaces as `worker_failed` / `worker_create_failed`.
- Use `workerType: 'module'` for scripts with ES imports; `'classic'` scripts must be pre-bundled.
- The WASM binary is fetched inside the worker, so `wasm-unsafe-eval` and the `connect-src` entry for the binary's origin apply to the worker too.
- Progress values are clamped to `0`–`100` on arrival, and a `100` from the worker is ignored: the library emits `100` itself only on success.

---

## Errors

### `HeicConverterError`

```ts
class HeicConverterError extends Error {
  readonly code: HeicConverterErrorCode;
  readonly itemIndex?: number;   // batch_item_failed only
  readonly itemTotal?: number;   // batch_item_failed only
  readonly failedCount?: number; // batch_item_failed only
}
```

Every failure the library raises is a `HeicConverterError` (`name` = `'HeicConverterError'`, `extends Error`, so `instanceof Error` and message-based handling keep working). `cause` carries the underlying error where there is one. Codes are part of the public API: additive-only and never repurposed, so branch on `error.code` rather than message text.

### `HeicConverterErrorCode`

```ts
type HeicConverterErrorCode =
  | 'invalid_input' | 'invalid_quality' | 'invalid_resize' | 'invalid_format'
  | 'invalid_crop' | 'invalid_concurrency' | 'invalid_max_bytes' | 'invalid_livp'
  | 'module_load_failed' | 'max_bytes_load_failed'
  | 'decoder_init_failed' | 'decode_failed' | 'no_depth' | 'inspect_load_failed' | 'livp_load_failed'
  | 'progress_callback_failed' | 'render_encode_failed' | 'unsupported_environment'
  | 'format_unsupported' | 'aborted' | 'worker_unsupported' | 'worker_load_failed'
  | 'worker_create_failed' | 'worker_post_failed' | 'worker_failed' | 'worker_timeout'
  | 'batch_item_failed';
```

| `code` | Thrown by | Meaning |
| --- | --- | --- |
| `invalid_input` | all APIs (conversion + raw decode) | Unsupported input type; non-boolean `applyOrientation`/`continueOnError`/`reuseDecoders`, `preserveExif` outside `true`/`false`/`'safe'`, `nativeDecode` outside `true`/`false`/`'auto'`, `colorSpace` outside `'srgb'`/`'display-p3'`, `background` not a non-empty string or not a parsable CSS color (semantic parse runs pre-decode), unknown `output`, malformed `signal`; malformed `portrait` option (non-object; `aperture` outside `[1.4, 16]`/non-finite; `focus` outside `[0, 1]`/non-finite; `bokeh` outside `'pyramid'`/`'disc'`) or an injected decoder without `decodeDepth` (or without `decodeMatte` for `decodeHeicMatte`); invalid `decodeHeicMatte` `auxType` (non-string, empty, or > 256 UTF-8 bytes); malformed `exif` option (unknown keys, bad types/ranges, non-ASCII strings, bad `strip` members, or `exif` without a truthy `preserveExif`); or a worker helper called with a `decoder` |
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
| `decode_failed` | all APIs (conversion + raw decode) | Invalid/corrupt HEIC bytes, or a fault inside the WASM module; on `decodeHeicAll`, also an unparseable container, a per-image failure (the message names the position), or an over-budget collection; on `decodeHeicDepth`/`portrait`, a malformed/oversized depth plane; on `decodeHeicMatte`/`portrait` matte decoding, a malformed/oversized matte plane |
| `no_depth` | `convertHeic`, `convertMany` (when `portrait` is set) | The `portrait` option requires a depth auxiliary channel, but the input container has none. In worker APIs this is a stage error and surfaces stringified as `worker_failed` with the no-depth message. Raw [`decodeHeicDepth`](#decodeheicdepthinput-options) resolves `null` instead of throwing |
| `inspect_load_failed` | `getHeicInfo` | The lazily imported container-inspection walker chunk (`dist/inspect-walker-*.mjs`) could not be fetched after `inspect-*` loaded — deploy every file in `dist/` together, inspect `error.cause` (a failed `inspect-*` fetch itself is `module_load_failed`) |
| `livp_load_failed` | `isLivp`, `heicFromLivp` | The lazily imported Live Photo walker chunk (`dist/livp-walker-*.mjs`) could not be fetched after `livp-*` loaded — deploy every file in `dist/` together, inspect `error.cause` (a failed `livp-*` fetch itself is `module_load_failed`) |
| `unsupported_environment` | `convertHeic`, `convertMany`, `heicFromLivp` | No canvas APIs (e.g. Node.js); the worker APIs reject with `worker_unsupported` there instead. Decode raw RGBA via `LibheifDecoder`. `heicFromLivp` additionally raises it for a deflate entry when `DecompressionStream('deflate-raw')` is unavailable (stored-only archives still work) |
| `render_encode_failed` | `convertHeic`, `convertMany` | Canvas render/encode failure (bad dimensions, `toBlob` returned null) |
| `format_unsupported` | `convertHeic`, `convertMany` | The canvas cannot encode the requested format (e.g. `avif` on Safari) |
| `aborted` | all APIs (conversion + raw decode) | The `AbortSignal` was aborted before the work completed |
| `progress_callback_failed` | all APIs (conversion + raw decode) | The host `onProgress` callback threw; the message attributes the failure |
| `worker_unsupported` | `convertHeicInWorker`, `convertManyInWorker` | No global `Worker` (e.g. Node.js) |
| `worker_create_failed` | `convertHeicInWorker`, `convertManyInWorker` | `new Worker(...)` threw (wrong URL, MIME type) |
| `worker_post_failed` | `convertHeicInWorker`, `convertManyInWorker` | `postMessage` threw (non-cloneable option) |
| `worker_timeout` | `convertHeicInWorker`, `convertManyInWorker` | No result within `timeoutMs`; the message includes progress/protocol diagnostics |
| `worker_failed` | `convertHeicInWorker`, `convertManyInWorker` | Worker reported `{ type: 'result', ok: false, error }` |
| `worker_load_failed` | `convertHeicInWorker`, `convertManyInWorker` | The lazily imported worker chunk (`dist/worker-*.mjs`) could not be fetched — deploy every file in `dist/` together, check your bundler emitted the chunk, inspect `error.cause`; use `convertHeic` to convert in the current thread |
| `batch_item_failed` | `convertMany`, `convertManyInWorker` | One or more items failed; see `itemIndex`/`itemTotal`/`failedCount`/`cause` |

**Precedence rules worth knowing.** Option validation runs on the calling thread in all eight entry points — the four conversion APIs (before a worker is created) and the four raw-decode entry points (`decodeHeic`, `decodeHeicDepth`, `decodeHeicMatte`, `decodeHeicAll`) — so a bad option keeps its own code. Ordering exceptions: the public entry first resolves its lazy implementation chunk (`module_load_failed` if that fetch fails), and the worker APIs also resolve the worker chunk before validation (`worker_load_failed`), regardless of other option problems; errors raised *inside* a worker (decode, render, unsupported format, no depth) come back stringified under `worker_failed`, because the numeric `code` does not survive the boundary — match those on the message. For a batch, an aborted signal wins over item-failure aggregation, while a batch that finished before the abort wins over the late abort.

```ts
import { convertHeic, type HeicConverterErrorCode } from '@keeratita/heic-converter';

try {
  await convertHeic(input, { to: 'png' });
} catch (error) {
  const code: HeicConverterErrorCode | undefined =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: HeicConverterErrorCode }).code
      : undefined;
  if (code === 'unsupported_environment') {
    // Node.js: decode raw RGBA with LibheifDecoder and encode externally
  }
}
```

---

## Environment support

| Environment | `convertHeic` / `convertMany` | `convertHeicInWorker` / `convertManyInWorker` | `LibheifDecoder` |
| --- | --- | --- | --- |
| Browser (page) | ✔ Full conversion (Canvas encode) | ✔ — this is their intended context | ✔ |
| Browser (dedicated worker) | ✔ Full conversion where `OffscreenCanvas` is available | ✘ `worker_unsupported` — a dedicated worker has no `Worker` constructor | ✔ |
| Node.js ≥ 20 | ✘ `unsupported_environment` — no Canvas API | ✘ `worker_unsupported` | ✔ raw RGBA decode + `exif`; encode externally (`sharp`, `pngjs`, …) |

Canvas encoding prefers `OffscreenCanvas` and falls back to `HTMLCanvasElement`; with neither available, conversion fails with `unsupported_environment` rather than a late, cryptic error. AVIF availability is probed once per environment and only a definitive refusal denies it, so an engine that cannot encode AVIF gets `format_unsupported` instead of silently receiving a PNG.
