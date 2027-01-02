/**
 * Portrait conversion stage — owns portrait's render-side mechanics so
 * `convertHeic` keeps only stage order: the WebGL-disc → pure-JS-pyramid
 * fallback, lazy chunk error policy, in-place ownership and render-error
 * wrapping. Auxiliary depth/matte decoding lives in the decode layer
 * (`decodePortraitAux` in `src/decode.ts`).
 */
import { HeicConverterError } from '../errors';
import { Messages } from '../messages/core';
import { throwIfAborted } from '../validate';
import { asRenderEncodeError } from './canvas';
import type {
  DecodedDepth,
  DecodedImage,
  DecodedMatte,
  ImageFormat,
  PortraitOptions
} from '../types';

/** Everything the portrait render stage needs from one conversion. */
export interface PortraitRenderRequest {
  decoded: DecodedImage;
  depth: DecodedDepth;
  matte: DecodedMatte | null;
  portrait: PortraitOptions;
  /** True only for library-owned decoded buffers (inPlace is then permitted). */
  ownsDecoder: boolean;
  signal: AbortSignal | undefined;
  format: ImageFormat;
}

/**
 * Renders the blurred RGBA buffer for a decoded image + depth + optional
 * matte. `'disc'` attempts the lazy WebGL renderer with a silent fallback to
 * the pure-JS pyramid renderer; the pyramid chunk fetch failure is the typed
 * `module_load_failed`, and a renderer error wraps as `render_encode_failed`.
 */
export async function renderPortrait(request: PortraitRenderRequest): Promise<Uint8ClampedArray> {
  const { decoded, depth, matte, portrait, ownsDecoder, signal, format } = request;
  const image = { data: decoded.data, width: decoded.width, height: decoded.height };
  let blurred: Uint8ClampedArray | null = null;
  if (portrait.bokeh === 'disc') {
    const webglModule = await import('./portrait-webgl').catch(() => null);
    throwIfAborted(signal);
    if (webglModule) {
      try {
        blurred = webglModule.renderPortraitWebGL(image, depth, {
          aperture: portrait.aperture,
          focus: portrait.focus,
          matte: matte ?? undefined
        });
      } catch {
        // WebGL is an optional fast path: any failure falls back to pyramid.
        blurred = null;
      }
    }
  }
  if (blurred === null) {
    let portraitModule: typeof import('./portrait');
    try {
      portraitModule = await import('./portrait');
    } catch (cause) {
      throw new HeicConverterError(
        'module_load_failed',
        /* v8 ignore next 1 -- hosts reject dynamic imports with Errors; the String(cause) arm is unreproducible */
        Messages.PortraitChunkLoadFailed(cause instanceof Error ? cause.message : String(cause)),
        { cause }
      );
    }
    throwIfAborted(signal);
    try {
      blurred = portraitModule.applyPortraitBlur(image, depth, {
        aperture: portrait.aperture,
        focus: portrait.focus,
        matte: matte ?? undefined,
        // Only library-owned decoders hand us a disposable buffer; an injected
        // decoder may retain and reuse its DecodedImage across calls.
        inPlace: ownsDecoder
      });
    } catch (error) {
      asRenderEncodeError(error, format);
    }
  }
  return blurred;
}
