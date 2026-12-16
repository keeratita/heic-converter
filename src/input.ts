import { HeicConverterError } from './errors';
import { Messages } from './messages/core';
import type { HeicInput } from './types';

/**
 * Resolves any supported input form to a Uint8Array, including cross-realm
 * Blob-likes (`instanceof Blob` fails across realms, so duck-type on
 * `arrayBuffer()`) and every ArrayBufferView the public `HeicInput` declares.
 * Shared by the conversion entry points and the inspect APIs so their input
 * handling cannot drift; throws `invalid_input` for anything else.
 */
export async function resolveInputBytes(input: HeicInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return new Uint8Array(await input.arrayBuffer());
  }
  // Cross-realm Blob/File: instanceof fails, so duck-type on arrayBuffer().
  if (
    input !== null &&
    typeof input === 'object' &&
    typeof (input as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  ) {
    const arrayBuffer = await (input as Blob).arrayBuffer();
    if (arrayBuffer instanceof ArrayBuffer) {
      return new Uint8Array(arrayBuffer);
    }
  }
  // Other ArrayBufferViews (DataView, Uint16Array, SharedArrayBuffer-backed).
  if (ArrayBuffer.isView(input)) {
    const view = input as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  throw new HeicConverterError(
    'invalid_input',
    Messages.UnsupportedInputType(Object.prototype.toString.call(input))
  );
}
