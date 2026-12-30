import { describe, expect, it } from 'vitest';
import { Messages } from '../../src/messages/core';
import { WorkerMessages } from '../../src/messages/worker';
import { LivpMessages } from '../../src/messages/livp';

/**
 * Message builders are the single source of user-facing error text. These
 * tests pin the template contracts (including the optional-detail branches of
 * the worker diagnostics) so callers' message assertions stay stable.
 *
 * The `Messages` / `WorkerMessages` split is what keeps worker-only text out
 * of the bundle every consumer pays for, so the boundary itself is asserted
 * below.
 */
describe('Messages', () => {
  describe('bundle-size boundary', () => {
    it('keeps worker-only builders out of the main-thread message object', () => {
      const workerKeys = Object.keys(WorkerMessages);
      expect(workerKeys.length).toBeGreaterThan(0);
      for (const key of workerKeys) {
        expect(Messages).not.toHaveProperty(key);
      }
    });

    it('keeps lazy livp-only builders out of the main-thread message object', () => {
      const livpKeys = Object.keys(LivpMessages);
      expect(livpKeys.length).toBeGreaterThan(0);
      for (const key of livpKeys) {
        expect(Messages).not.toHaveProperty(key);
      }
    });
  });

  describe('livp builders', () => {
    it('formats the Live Photo message contracts', () => {
      expect(Messages.LivpLoadFailed('fetch failed')).toBe(
        'Failed to load the Live Photo walker chunk (dist/livp-walker-*.mjs): fetch failed'
      );
      expect(LivpMessages.InvalidLivp('bad central-directory signature')).toBe(
        'Invalid .livp archive: bad central-directory signature'
      );
      expect(LivpMessages.DecompressionUnsupported).toContain('deflate-raw');
    });
  });

  describe('index.ts builders', () => {
    it('formats the core validation messages', () => {
      expect(Messages.QualityInvalid(2)).toContain('Quality must be a number between 0.0 and 1.0, got: 2');
      expect(Messages.BooleanOptionInvalid('applyOrientation', 'yes')).toBe(
        'applyOrientation must be a boolean, got: yes'
      );
      expect(Messages.NativeDecodeInvalid('yes')).toBe(
        "nativeDecode must be true, false, or 'auto', got: yes"
      );
      expect(Messages.ColorSpaceInvalid('p3')).toBe(
        "colorSpace must be 'srgb' or 'display-p3', got: p3"
      );
      expect(Messages.BackgroundInvalid(42)).toBe(
        'background must be a non-empty CSS color string, got: 42'
      );
      expect(Messages.ExifInvalid('exif.set must be an object')).toBe(
        'Invalid exif option: exif.set must be an object'
      );
      expect(Messages.PreserveExifInvalid('all')).toBe(
        "preserveExif must be true, false, or 'safe', got: all"
      );
      expect(Messages.ExifRequiresPreserveExif).toBe(
        "exif requires preserveExif: true or 'safe' so edited metadata is actually injected"
      );
      expect(Messages.ExifFormatConflict('WEBP')).toBe(
        'exif requires an EXIF-carrying target format (jpeg or png), got: WEBP'
      );
      expect(Messages.DecodeImageFailed(2, 3, 'boom')).toBe(
        'HEIC decoding failed at image 2 of 3: boom'
      );
      expect(Messages.DecodeAllPayloadExceeded(1024, 2048, 1)).toBe(
        'HEIC decoding failed: the multi-image payload budget was exceeded — 1 image(s) decoded, 1024 of 2048 bytes (the container is adversarial or the collection is unusually large)'
      );
      expect(Messages.UnsupportedInputType('[object Object]')).toContain('Got: [object Object]');
      expect(Messages.DecoderInitFailed('boom')).toContain('Failed to initialize HEIC decoder: boom');
      expect(Messages.DecoderInitFailed('boom')).toContain('wasm-unsafe-eval');
      expect(Messages.RenderEncodeFailed('png', 'oops')).toContain('as png: oops');
      expect(Messages.PortraitInvalid(0.5, 1.4, 16)).toBe(
        'portrait.aperture must be a finite number between 1.4 and 16, got: 0.5'
      );
      expect(Messages.PortraitFocusInvalid(1.5)).toBe(
        'portrait.focus must be a finite number between 0 and 1, got: 1.5'
      );
      expect(Messages.PortraitBokehInvalid('hex')).toBe(
        "portrait.bokeh must be 'pyramid' or 'disc', got: hex"
      );
      expect(Messages.PortraitRequiresDepthDecoder).toContain('decodeDepth');
      expect(Messages.PortraitDepthInvalid(0, 1, 0, 2)).toContain('got 0x1');
      expect(Messages.PortraitMatteInvalid(0, 1, 0, 2)).toContain('got 0x1');
      expect(Messages.MatteDecodeFailedWithDetail('bad matte', 6)).toBe(
        'HEIC matte decoding failed: bad matte (input: 6 bytes)'
      );
      expect(Messages.MatteDecodeHeaderInvalid(2, 0, 7, 6)).toContain('2x0, bit depth 7');
      expect(Messages.MatteDecoderUnsupported).toContain('decodeMatte');
      expect(Messages.MatteAuxTypeInvalid(256)).toContain('256 UTF-8 bytes');
      expect(Messages.PortraitChunkLoadFailed('boom')).toContain('dist/portrait-*.mjs');
      expect(Messages.NoDepthMap).toContain('depth map');
      expect(Messages.ConcurrencyInvalid(0, 64)).toContain('between 1 and 64, got: 0');
      expect(Messages.InputsMustBeArray).toBe('Inputs must be an array of HEIC images');
      expect(Messages.ConvertManyItemFailed(2, 3, 'nope')).toBe(
        'Conversion of item 2 of 3 failed: nope'
      );
      expect(Messages.ConvertManyExtraFailures(4, 5)).toBe(' (4 of 5 items failed in total)');
      expect(Messages.ConvertManyOtherErrors(['a', 'b'])).toBe('; other errors: a | b');
      // Reached only from v8-ignored dead tails in `batch.ts`, so pin them here.
      expect(Messages.BatchItemProducedNoResult(1, 3)).toBe(
        'Conversion of item 1 of 3 failed: item produced no result'
      );
      expect(Messages.BatchEndedWithoutSettling(4)).toBe(
        'Batch ended without settling any of its 4 items'
      );
    });
  });

  describe('render/canvas.ts builders', () => {
    it('formats resize, canvas, and render messages', () => {
      expect(Messages.ScaleInvalid(0)).toContain('Scale must be a positive finite number, got: 0');
      expect(Messages.MaxWidthInvalid(-5)).toContain('maxWidth must be a positive finite number');
      expect(Messages.MaxHeightInvalid(Number.NaN)).toContain('maxHeight must be a positive finite number');
      expect(Messages.TargetSizeTooLarge(20000, 10, 16384)).toContain('16384');
      expect(Messages.BlobToBase64FailedWithCause('io')).toContain('io');
      expect(Messages.CanvasToBlobFailed('image/png')).toContain('image/png');
      expect(Messages.CanvasUnsupported).toContain('Canvas is not supported');
      expect(Messages.InvalidDimensions(0, -1)).toContain('0');
      expect(Messages.DataLengthMismatch(40000, 100, 100, 1000)).toContain('40000');
      expect(Messages.ContextUnavailable).toContain('2D rendering context');
      expect(Messages.UnsupportedFormat('gif')).toContain('gif');
      expect(Messages.ExifChunkLoadWarning).toContain('dist/exif-');
      expect(Messages.ExifChunkLoadWarning).toContain('EXIF injector chunk could not be loaded');
      expect(Messages.ExifStripWithheldWarning).toContain('EXIF strip could not be verified');
      expect(Messages.ExifStripWithheldWarning).toContain('injection is withheld');
    });
  });

  describe('wasm builders', () => {
    it('formats decode failure messages with input size context', () => {
      expect(Messages.DecodeFailed(6)).toContain('input: 6 bytes');
      expect(Messages.DecodeFailedWithDetail('truncated', 6)).toContain('truncated');
      expect(Messages.DecodeFailedWithDetail('truncated', 6)).toContain('input: 6 bytes');
      expect(Messages.ProgressCallbackThrew('host')).toContain('onProgress callback threw');
      expect(Messages.ProgressCallbackThrew('host')).toContain('host');
      expect(Messages.DecoderFreedDuringDecode).toContain(
        'Decoder was freed before decoding completed'
      );
      expect(Messages.DecodeInputAllocFailed(1024)).toContain('1024 bytes');
      expect(Messages.GlueApiMissing('_malloc, HEAPU8')).toContain('missing required APIs (_malloc, HEAPU8)');
      expect(Messages.GlueApiMissing('_malloc')).toContain('same release');
      expect(Messages.DepthDecoderUnsupported).toContain('decodeDepth');
      expect(Messages.DepthDecodeFailedWithDetail('bad depth', 6)).toBe(
        'HEIC depth decoding failed: bad depth (input: 6 bytes)'
      );
      expect(Messages.DepthDecodeHeaderInvalid(2, 0, 7, 6)).toContain('2x0, bit depth 7');
    });
  });

  describe('worker builders', () => {
    it('names the worker script when a URL is known', () => {
      const message = WorkerMessages.WorkerFailed('/worker.js');
      expect(message).toContain('Worker failed');
      expect(message).toContain('could not load worker script at /worker.js');
      expect(message).toContain('text/javascript');
    });

    it('falls back to a bare message when the worker URL is unknown', () => {
      expect(WorkerMessages.WorkerFailed()).toBe('Worker failed');
      expect(WorkerMessages.WorkerFailed(undefined)).toBe('Worker failed');
    });

    it('accepts URL instances in the failure hint', () => {
      const url = new URL('https://example.com/w.js');
      expect(WorkerMessages.WorkerFailed(url)).toContain(String(url));
    });

    it('formats minimal timeout diagnostics', () => {
      const message = WorkerMessages.WorkerTimeout(5000, { progressMessages: 0, startedAt: 1 });
      expect(message).toContain('timed out after 5000ms');
      expect(message).toContain('0 progress message(s) received');
      expect(message).not.toContain('last percent');
      expect(message).not.toContain('unknown message type');
      expect(message).not.toContain('before a worker slot was granted');
      expect(message).toContain('Increase timeoutMs');
    });

    it('diagnoses a timeout spent waiting for a worker slot, not inside the worker', () => {
      // A call that never got a slot produced no progress, so the progress
      // counts and the "large image" advice would point at the wrong knob.
      const message = WorkerMessages.WorkerTimeout(5000, { progressMessages: 0, startedAt: undefined });
      expect(message).toContain('before a worker slot was granted');
      expect(message).toContain('timeoutMs includes queue wait');
      expect(message).toContain('maxConcurrentWorkers');
      expect(message).not.toContain('progress message(s) received');
      expect(message).not.toContain('Increase timeoutMs for large images');
    });

    it('reports the queue wait once a slot was granted mid-deadline', () => {
      const message = WorkerMessages.WorkerTimeout(5000, {
        progressMessages: 1,
        startedAt: 2000,
        queueWaitMs: 1200,
      });
      expect(message).toContain('started after 1200ms queued');
      expect(message).toContain('1 progress message(s) received');
      expect(message).not.toContain('before a worker slot was granted');
    });

    it('formats full timeout diagnostics with percent, unknown type, and worker URL', () => {
      const message = WorkerMessages.WorkerTimeout(1000, {
        progressMessages: 3,
        lastPercent: 40,
        unknownType: 'log',
        workerUrl: '/slow.js',
        startedAt: 1,
      });
      expect(message).toContain('3 progress message(s) received');
      expect(message).toContain('last percent 40');
      expect(message).toContain("last unknown message type 'log'");
      expect(message).toContain('worker /slow.js');
      expect(message).not.toContain('ignored for not echoing');
      expect(message).not.toContain('adopted');
    });

    it('names ignored stale results and pool adoption in the timeout diagnostic', () => {
      const message = WorkerMessages.WorkerTimeout(1000, {
        progressMessages: 0,
        staleResults: 2,
        adopted: true,
        startedAt: 1,
      });
      expect(message).toContain('2 result(s) ignored for not echoing the request id');
      expect(message).toContain('lease adopted from the pool');
      expect(message).toContain('self.close()');
    });

    it('includes the create/post failure causes verbatim', () => {
      expect(WorkerMessages.WorkerCreateFailed('SecurityError')).toContain('SecurityError');
      expect(WorkerMessages.WorkerPostFailed('DataCloneError')).toContain('DataCloneError');
      expect(WorkerMessages.WorkerConversionFailed).toContain('Worker conversion failed');
      expect(WorkerMessages.WorkerUnsupported).toContain('Web Worker is not supported');
      expect(WorkerMessages.WorkerDecoderUnsupported).toContain('decoder option is not supported');
    });

    it('owns the worker-only option validation text', () => {
      // Only `src/worker.ts` throws these, so the strings must stay in this
      // chunk; `bundle.test.ts` asserts they never appear in the eager graph.
      expect(WorkerMessages.MaxConcurrentWorkersInvalid(1.5, 64)).toContain(
        'maxConcurrentWorkers must be an integer between 1 and 64, got: 1.5'
      );
      expect(WorkerMessages.TimeoutInvalid(-1)).toContain('timeoutMs must be a finite number >= 0');
    });
  });

  describe('0.5.0 option and feature messages', () => {
    it('formats output shape rejection', () => {
      const message = Messages.OutputShapeInvalid('base64');
      expect(message).toContain("output must be one of 'blob', 'dataUrl', 'arrayBuffer'");
      expect(message).toContain('got: base64');
    });

    it('formats boolean option rejections through the one shared template', () => {
      expect(Messages.BooleanOptionInvalid('reuseDecoders', 1)).toBe(
        'reuseDecoders must be a boolean, got: 1'
      );
      expect(Messages.BooleanOptionInvalid('continueOnError', 'yes')).toBe(
        'continueOnError must be a boolean, got: yes'
      );
    });

    it('formats signal rejection', () => {
      expect(Messages.SignalInvalid({})).toContain('signal must be an AbortSignal');
    });

    it('formats the abort message', () => {
      expect(Messages.Aborted).toContain('abort');
    });

    it('names the format and suggests fallbacks in format_unsupported', () => {
      const message = Messages.FormatUnsupported('avif');
      expect(message).toContain('avif');
      expect(message).toContain('cannot encode');
      expect(message).toContain("'jpeg'");
    });

    it('distinguishes positive-integer and non-negative-integer crop fields', () => {
      expect(Messages.CropInvalid('width', 0)).toContain('crop.width must be a positive integer');
      expect(Messages.CropInvalid('height', 1.5)).toContain('crop.height must be a positive integer');
      expect(Messages.CropInvalid('x', -1)).toContain('crop.x must be a non-negative integer');
      expect(Messages.CropInvalid('y', 2.5)).toContain('crop.y must be a non-negative integer');
    });

    it('reports crop bounds against the display dimensions', () => {
      const message = Messages.CropOutOfBounds(100, 50, 200, 150, 1600, 1200);
      expect(message).toContain('crop 200x150 at (100, 50)');
      expect(message).toContain('exceeds the 1600x1200 image');
      expect(message).toContain('post-orientation display pixels');
    });
  });
});
