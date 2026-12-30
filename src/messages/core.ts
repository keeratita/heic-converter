/**
 * All user-facing error strings, grouped by the file that throws them —
 * static ones are plain strings, dynamic ones are template functions called
 * at the throw site. Do not inline new strings at call sites.
 *
 * This module holds the strings the lazy shared runtime throws: anything
 * `src/convert.ts`, `src/inspect.ts`, `src/livp.ts`, `src/decode.ts`,
 * `src/validate.ts` or the render/wasm path touches. `Messages` is one
 * object literal esbuild cannot tree-shake per property, so worker-only text
 * lives in `./worker` (`WorkerMessages`) — inside the chunk a caller pays for
 * only when using those APIs. The rule is which *chunk* throws, not which API
 * is mentioned: `WorkerChunkLoadFailed` is here because `src/convert.ts`
 * throws it before the worker chunk exists.
 */
export const Messages = {
  // Grouped by throwing file: `index.ts`.
  QualityInvalid: (value: unknown): string =>
    `Quality must be a number between 0.0 and 1.0, got: ${value}`,
  BooleanOptionInvalid: (name: string, value: unknown): string =>
    `${name} must be a boolean, got: ${value}`,
  NativeDecodeInvalid: (value: unknown): string =>
    `nativeDecode must be true, false, or 'auto', got: ${value}`,
  ColorSpaceInvalid: (value: unknown): string =>
    `colorSpace must be 'srgb' or 'display-p3', got: ${value}`,
  BackgroundInvalid: (value: unknown): string =>
    `background must be a non-empty CSS color string, got: ${value}`,
  ExifInvalid: (detail: string): string => `Invalid exif option: ${detail}`,
  PreserveExifInvalid: (value: unknown): string =>
    `preserveExif must be true, false, or 'safe', got: ${value}`,
  ExifRequiresPreserveExif:
    "exif requires preserveExif: true or 'safe' so edited metadata is actually injected",
  ExifFormatConflict: (format: string): string =>
    `exif requires an EXIF-carrying target format (jpeg or png), got: ${format}`,
  UnsupportedInputType: (type: string): string =>
    `Unsupported input type. Expected Blob (incl. File), ArrayBuffer, or ArrayBufferView. Got: ${type}`,
  NotHeicInput: (brand: string): string =>
    `getHeicInfo requires a HEIC/HEIF container; detected ftyp major brand: ${brand}`,
  InspectLoadFailed: (message: string): string =>
    `Failed to load the container-inspection chunk (dist/inspect-walker-*.mjs): ${message}`,
  LivpLoadFailed: (message: string): string =>
    `Failed to load the Live Photo walker chunk (dist/livp-walker-*.mjs): ${message}`,
  MaxBytesInvalid: (value: unknown): string =>
    `maxBytes must be a positive integer, got: ${value}`,
  MaxBytesFormatConflict: (format: string): string =>
    `maxBytes requires a lossy target (jpeg/jpg/webp/avif); ${format} ignores quality`,
  MaxBytesLoadFailed: (message: string): string =>
    `Failed to load the encode-budget chunk (dist/encode-budget-*.mjs): ${message}`,
  DecoderInitFailed: (message: string): string =>
    `Failed to initialize HEIC decoder: ${message} — verify heic-decoder.wasm is served (dist/heic-decoder.wasm; see the README "Serving and Locating WASM" section / locateFile option) and that your CSP allows 'wasm-unsafe-eval'`,
  WorkerChunkLoadFailed: (message: string): string =>
    `Failed to load the Web Worker implementation chunk (dist/worker-*.mjs): ${message} — deploy every file in dist/ together, or use convertHeic to convert in the current thread`,
  NativeChunkLoadWarning: (message: string): string =>
    '@keeratita/heic-converter: the native-decode chunk could not be loaded (' +
    `${message}) — converting with the bundled decoder; serve every file in dist/ together, ` +
    'with dist/native-*.mjs as JavaScript',
  RenderEncodeFailed: (format: string, message: string): string =>
    `Failed to render and encode image as ${format}: ${message}`,
  ConcurrencyInvalid: (value: unknown, max: number): string =>
    `Concurrency must be an integer between 1 and ${max}, got: ${value}`,
  InputsMustBeArray: 'Inputs must be an array of HEIC images',
  OutputShapeInvalid: (value: unknown): string =>
    `output must be one of 'blob', 'dataUrl', 'arrayBuffer', got: ${value}`,
  SignalInvalid: (value: unknown): string =>
    `signal must be an AbortSignal, got: ${value}`,
  Aborted: 'Conversion aborted (AbortSignal was aborted)',
  ConvertManyItemFailed: (index: number, total: number, message: string): string =>
    `Conversion of item ${index} of ${total} failed: ${message}`,
  /** The settled-completion tail: an entry the race recorded as ok yet carries no result. */
  BatchItemProducedNoResult: (index: number, total: number): string =>
    `Conversion of item ${index} of ${total} failed: item produced no result`,
  /** The unreachable tail: the race settled with nothing to show for it. Names no
   *  item, because there is no failing item to name. */
  BatchEndedWithoutSettling: (total: number): string =>
    `Batch ended without settling any of its ${total} items`,
  ConvertManyExtraFailures: (failedCount: number, total: number): string =>
    ` (${failedCount} of ${total} items failed in total)`,
  ConvertManyOtherErrors: (messages: string[]): string =>
    `; other errors: ${messages.join(' | ')}`,

  // Grouped by throwing file: `render/canvas.ts`.
  ExifChunkLoadWarning:
    '@keeratita/heic-converter: the EXIF injector chunk could not be loaded — converted without ' +
    'metadata; serve every file in dist/ together, with dist/exif-*.mjs as JavaScript.',
  ExifStripWithheldWarning:
    '@keeratita/heic-converter: the requested EXIF strip could not be verified on this input — ' +
    'EXIF injection is withheld, so the output carries no EXIF metadata.',
  ScaleInvalid: (value: unknown): string =>
    `Scale must be a positive finite number, got: ${value}`,
  MaxWidthInvalid: (value: unknown): string =>
    `maxWidth must be a positive finite number, got: ${value}`,
  MaxHeightInvalid: (value: unknown): string =>
    `maxHeight must be a positive finite number, got: ${value}`,
  TargetSizeTooLarge: (width: number, height: number, max: number): string =>
    `Target image size ${width}x${height} exceeds the maximum supported dimension of ${max}px`,
  BlobToBase64FailedWithCause: (message: string): string =>
    `Failed to convert Blob to base64 string: ${message}`,
  CanvasToBlobFailed: (type: string): string =>
    `Failed to convert canvas to blob (type: ${type})`,
  CanvasUnsupported:
    'Canvas is not supported in the current environment. In a browser this requires ' +
    'OffscreenCanvas or HTMLCanvasElement. In Node.js there is no canvas: decode raw RGBA ' +
    'with LibheifDecoder and encode externally (see the Node.js section of the README).',
  InvalidDimensions: (width: number, height: number): string =>
    `Invalid image dimensions: ${width}x${height}. Width and height must be positive integers.`,
  DataLengthMismatch: (expected: number, width: number, height: number, actual: number): string =>
    `Image data length mismatch. Expected ${expected} bytes for ${width}x${height}, got ${actual}`,
  ContextUnavailable: 'Failed to acquire 2D rendering context from canvas',
  UnsupportedFormat: (format: string): string => `Unsupported output format: ${format}`,
  FormatUnsupported: (format: string): string =>
    `The current environment cannot encode '${format}' — canvas encoding produced no ` +
    `'${format}' image (e.g. AVIF encoding is not supported in this browser). Try 'jpeg', ` +
    `'png', or 'webp' instead.`,
  CropInvalid: (field: string, value: unknown): string =>
    `crop.${field} must be ${field === 'width' || field === 'height' ? 'a positive integer' : 'a non-negative integer'}, got: ${value}`,
  CropOutOfBounds: (
    x: number,
    y: number,
    width: number,
    height: number,
    displayWidth: number,
    displayHeight: number
  ): string =>
    `crop ${width}x${height} at (${x}, ${y}) exceeds the ${displayWidth}x${displayHeight} image ` +
    '(crop coordinates are in post-orientation display pixels)',

  // Grouped by throwing file: `wasm/wrapper.ts`.
  GlueApiMissing: (missing: string): string =>
    `The bundled decoder glue is missing required APIs (${missing}) — deploy every file in dist/ ` +
    'from the same release; heic-decoder.wasm and its glue chunk must come from one build.',
  DecoderFreedDuringDecode:
    'Decoder was freed before decoding completed; call initialize() again.',
  DecodeInputAllocFailed: (bytes: number): string =>
    `Failed to allocate ${bytes} bytes in the WASM heap for decode input`,
  DecodeFailed: (bytes: number): string =>
    `HEIC decoding failed (no result returned; input: ${bytes} bytes — is the file truncated or empty?)`,
  DecodeFailedWithDetail: (detail: string, bytes: number): string =>
    `HEIC decoding failed: ${detail} (input: ${bytes} bytes)`,
  DecodeCountFailed: (bytes: number): string =>
    `Failed to enumerate the images in the HEIC data (${bytes} bytes — is the container truncated or malformed?)`,
  DecodeImageFailed: (index: number, total: number, message: string): string =>
    `HEIC decoding failed at image ${index} of ${total}: ${message}`,
  DecodeAllPayloadExceeded: (bytes: number, budget: number, images: number): string =>
    `HEIC decoding failed: the multi-image payload budget was exceeded — ${images} image(s) decoded, ` +
    `${bytes} of ${budget} bytes (the container is adversarial or the collection is unusually large)`,
  DecodeFaulted: (bytes: number): string =>
    `Decoder faulted on a ${bytes}-byte image (out of memory, or a corrupted WebAssembly instance); retry — a faulted pooled decoder is discarded, not reused`,
  DepthDecodeFailedWithDetail: (detail: string, bytes: number): string =>
    `HEIC depth decoding failed: ${detail} (input: ${bytes} bytes)`,
  DepthDecodeHeaderInvalid: (
    width: number,
    height: number,
    bitDepth: number,
    bytes: number
  ): string =>
    `HEIC depth decode returned an invalid header (${width}x${height}, bit depth ${bitDepth}; input: ${bytes} bytes)`,
  DepthDecoderUnsupported:
    'The provided decoder does not support depth decoding (decodeDepth is not implemented); use LibheifDecoder',
  MatteDecodeFailedWithDetail: (detail: string, bytes: number): string =>
    `HEIC matte decoding failed: ${detail} (input: ${bytes} bytes)`,
  MatteDecodeHeaderInvalid: (
    width: number,
    height: number,
    bitDepth: number,
    bytes: number
  ): string =>
    `HEIC matte decode returned an invalid header (${width}x${height}, bit depth ${bitDepth}; input: ${bytes} bytes)`,
  MatteDecoderUnsupported:
    'The provided decoder does not support matte decoding (decodeMatte is not implemented); use LibheifDecoder',
  MatteAuxTypeInvalid: (maxBytes: number): string =>
    `auxType must be a non-empty string no longer than ${maxBytes} UTF-8 bytes`,
  PortraitInvalid: (value: unknown, min: number, max: number): string =>
    `portrait.aperture must be a finite number between ${min} and ${max}, got: ${value}`,
  PortraitFocusInvalid: (value: unknown): string =>
    `portrait.focus must be a finite number between 0 and 1, got: ${value}`,
  PortraitBokehInvalid: (value: unknown): string =>
    `portrait.bokeh must be 'pyramid' or 'disc', got: ${value}`,
  PortraitRequiresDepthDecoder:
    'portrait requires a decoder implementing decodeDepth (use LibheifDecoder); custom decoders without depth support cannot render Portrait effects',
  NoDepthMap:
    'portrait option requires a HEIC with a depth map, but the input has no depth channel',
  PortraitDepthInvalid: (width: number, height: number, expected: number, actual: number): string =>
    `portrait depth plane must have positive integer dimensions and matching data length: got ${width}x${height}, expected ${expected} samples, got ${actual}`,
  PortraitMatteInvalid: (width: number, height: number, expected: number, actual: number): string =>
    `portrait matte plane must have positive integer dimensions and matching data length: got ${width}x${height}, expected ${expected} samples, got ${actual}`,
  PortraitChunkLoadFailed: (message: string): string =>
    `Failed to load the Portrait renderer chunk (dist/portrait-*.mjs): ${message}`,
  ProgressCallbackThrew: (message: string): string =>
    `onProgress callback threw during decode: ${message}`,
} as const;
