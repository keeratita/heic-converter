// `LibheifDecoder` comes from the barrel, not `./wrapper`: the `convert.*`
// unit suites mock the barrel (`vi.mock('../../src/wasm')`) and construct the
// pool through it, while the fault registry below stays real — importing the
// wrapper directly would hand mocked suites the real class and defeat the
// mock. The barrel is also the module graph's single source for the class.
import { LibheifDecoder } from './index';
import { isDecoderPoisoned } from './fault';

/**
 * Pool of library-owned decoder instances shared across the runners of one
 * `convertMany` batch (`reuseDecoders: true`). An in-use instance belongs to
 * exactly one item at a time — the per-conversion path's exclusive-use
 * invariant, with only the WASM init/free cost amortized. No capacity
 * accounting: the pool exists per batch and every runner holds at most one
 * lease, so `acquire()` cannot starve; an over-subscribed runner count (a
 * broken invariant elsewhere) creates an extra instance instead of
 * deadlocking. `dispose()` is safe mid-batch: leased instances are freed when
 * they come back.
 */
export class DecoderPool {
  private readonly idle: LibheifDecoder[] = [];
  private disposed = false;

  acquire(): LibheifDecoder {
    return this.idle.pop() ?? new LibheifDecoder();
  }

  release(decoder: LibheifDecoder): void {
    // A faulted instance's heap is unusable: free it instead of parking, so
    // the next item gets a fresh module rather than corrupted memory.
    if (this.disposed || isDecoderPoisoned(decoder)) {
      try {
        decoder.free();
      } catch {
        // Best-effort cleanup.
      }
      return;
    }
    this.idle.push(decoder);
  }

  dispose(): void {
    this.disposed = true;
    for (const decoder of this.idle) {
      try {
        decoder.free();
      } catch {
        // Best-effort cleanup.
      }
    }
    this.idle.length = 0;
    // Handed-out instances are freed by release() on the disposed branch.
  }
}
