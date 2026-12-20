import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeicConverterError } from '../../src/errors';
import {
  convertHeicInWorker,
  convertManyInWorker,
  __semaphoreTestHooks,
  __resetWorkerPool,
} from '../../src/worker';

class MockWorker {
  static instances: MockWorker[] = [];
  static constructionError: unknown = null;
  static postError: unknown = null;

  url: string | URL;
  options?: WorkerOptions;
  posted: unknown[] = [];
  listeners: Record<string, Array<(event: any) => void>> = {};
  terminated = false;

  constructor(url: string | URL, options?: WorkerOptions) {
    if (MockWorker.constructionError !== null) {
      throw MockWorker.constructionError;
    }
    this.url = url;
    this.options = options;
    MockWorker.instances.push(this);
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener);
  }

  postMessage(data: unknown): void {
    if (MockWorker.postError !== null) {
      throw MockWorker.postError;
    }
    this.posted.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(type: string, event: any): void {
    // Protocol-compliant simulation: result/progress payloads without an
    // explicit `id` get the last posted request id echoed; stale tests pass `id`.
    const data = event?.data as { type?: string; id?: number } | undefined;
    if (type === 'message' && data && (data.type === 'result' || data.type === 'progress') && data.id === undefined) {
      const last = this.posted[this.posted.length - 1] as { id?: number } | undefined;
      event = { ...event, data: { ...data, id: last?.id } };
    }
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }

  // Request id of the nth (0-based) posted request.
  requestId(at: number): number | undefined {
    return (this.posted[at] as { id?: number } | undefined)?.id;
  }
}

describe('convertHeicInWorker', () => {
  let originalWorker: typeof Worker;

  beforeEach(() => {
    originalWorker = globalThis.Worker;
    MockWorker.instances.length = 0;
    MockWorker.constructionError = null;
    MockWorker.postError = null;
    // A worker parked by a previous case would be adopted here (same URL).
    __resetWorkerPool();
    globalThis.Worker = MockWorker as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('should resolve with the blob when the worker reports success', async () => {
    const blob = new Blob(['converted'], { type: 'image/jpeg' });
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: true, blob } });

    await expect(promise).resolves.toBe(blob);
    // Recycled, not terminated: idle with per-request listeners detached.
    expect(worker.terminated).toBe(false);
    expect(worker.listeners.message).toEqual([]);
    expect(worker.listeners.messageerror).toEqual([]);
    expect(worker.listeners.error).toEqual([]);
  });

  it('should recycle across sequential awaited conversions on the same URL', async () => {
    const blob = new Blob(['x'], { type: 'image/jpeg' });
    const first = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
    MockWorker.instances[0].emit('message', { data: { type: 'result', ok: true, blob } });
    await expect(first).resolves.toBe(blob);

    // The pool keeps the worker warm between calls; the next adopts it.
    const second = convertHeicInWorker(new Uint8Array([2]), { workerUrl: '/worker.js' });
    expect(MockWorker.instances).toHaveLength(1);
    expect(MockWorker.instances[0].posted).toHaveLength(2);
    MockWorker.instances[0].emit('message', { data: { type: 'result', ok: true, blob } });
    await expect(second).resolves.toBe(blob);
  });

  it('should reject when the worker reports an error', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: false, error: 'boom' } });

    const error = await promise.catch((e) => e);
    expect(error.code).toBe('worker_failed');
    expect(error.message).toContain('boom');
    expect(worker.terminated).toBe(true);
  });

  it('should reject with a generic message when the worker reports failure without details', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: false } });

    await expect(promise).rejects.toThrow('Worker conversion failed');
  });

  it('should reject when the worker emits an error event', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('error', { message: 'worker crashed' });

    await expect(promise).rejects.toThrow('worker crashed');
    expect(worker.terminated).toBe(true);
  });

  it('should reject when Worker is not supported', async () => {
    globalThis.Worker = undefined as unknown as typeof Worker;

    await expect(
      convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' })
    ).rejects.toThrow('Web Worker is not supported');
  });

  it('should post the input and cloneable options to the worker', async () => {
    const input = new Uint8Array([1, 2, 3]);
    const promise = convertHeicInWorker(input, {
      workerUrl: '/worker.js',
      to: 'png',
      quality: 0.5,
      maxWidth: 800,
    });

    const worker = MockWorker.instances[0];
    expect(worker.posted).toHaveLength(1);
    const posted = worker.posted[0] as { input: Uint8Array; options: Record<string, unknown> };
    expect(posted.input).toBe(input);
    expect(posted.options).toEqual({ to: 'png', quality: 0.5, maxWidth: 800 });

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should reject when a decoder is injected (cannot cross the worker boundary)', async () => {
    const decoder = { initialize: vi.fn(), decode: vi.fn(), free: vi.fn() };

    // `decoder` is deliberately absent from `WorkerConvertOptions`, so it has to
    // arrive through a variable: the runtime guard is what's under test, and a
    // fresh object literal would be stopped by the excess-property check first.
    const options = { workerUrl: '/worker.js', decoder, onProgress: vi.fn(), scale: 0.5 };
    const error = await convertHeicInWorker(new Uint8Array([1]), options).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('decoder option is not supported');
    // Fails before any worker is even constructed.
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('should forward progress messages to the onProgress callback', async () => {
    const onProgress = vi.fn();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 42 } });
    worker.emit('message', { data: { type: 'progress', percent: 100 } });
    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });

    await promise;
    expect(onProgress).toHaveBeenCalledWith(42);
    expect(onProgress).toHaveBeenCalledWith(100);
    // Clean exchange → recycled (parked), not terminated.
    expect(worker.terminated).toBe(false);
  });

  it('treats a truthy non-function onProgress as absent', async () => {
    // Same "non-function is absent" policy as the in-process path
    // (`progressGateFor`): the transport must not invoke it and surface the
    // TypeError as `progress_callback_failed`.
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress: 42 as unknown as (percent: number) => void,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 42 } });
    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });

    await expect(promise).resolves.toBeInstanceOf(Blob);
  });

  it('should not terminate the worker on progress messages', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 10 } });

    expect(worker.terminated).toBe(false);

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should create a classic worker by default', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    expect(worker.options).toBeUndefined();

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should create a module worker when workerType is module', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      workerType: 'module',
    });

    const worker = MockWorker.instances[0];
    expect(worker.options).toEqual({ type: 'module' });

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should reject when the Worker constructor throws', async () => {
    MockWorker.constructionError = new Error('worker script not found');

    await expect(
      convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/missing.js' })
    ).rejects.toThrow('Failed to create Web Worker: worker script not found');
  });

  it('should reject when the Worker constructor throws a non-Error value', async () => {
    MockWorker.constructionError = 'boom';

    await expect(
      convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/missing.js' })
    ).rejects.toThrow('Failed to create Web Worker: boom');
  });

  it('should reject when the worker posts a result without ok', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: false } });

    await expect(promise).rejects.toThrow('Worker conversion failed');
    expect(worker.terminated).toBe(true);
  });

  it('should ignore messages that are not progress or result', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: undefined });
    worker.emit('message', { data: { type: 'log', text: 'hello' } });
    worker.emit('message', { data: { type: 'init' } });

    expect(worker.terminated).toBe(false);

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should reject with a timeout when no result arrives', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      timeoutMs: 10,
    });

    await expect(promise).rejects.toThrow('Web Worker conversion timed out');
    expect(MockWorker.instances[0].terminated).toBe(true);
  });

  it('should work with the timeout disabled', async () => {
    const blob = new Blob(['converted'], { type: 'image/jpeg' });
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      timeoutMs: 0,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: true, blob } });

    await expect(promise).resolves.toBe(blob);
    // Clean exchange → recycled (parked), not terminated.
    expect(worker.terminated).toBe(false);
  });

  it('should reject when the worker emits a messageerror event', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('messageerror', { data: new Error('deserialization failed') });

    const error = await promise.catch((e) => e);
    expect(error.code).toBe('worker_failed');
    expect(error.message).toContain('deserialization failed');
    expect((error.cause as Error).message).toBe('deserialization failed');
    expect(worker.terminated).toBe(true);
  });

  it('should reject with the detail message when messageerror carries a non-Error value', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('messageerror', { data: 'clone failed' });

    await expect(promise).rejects.toThrow('clone failed');
    expect(worker.terminated).toBe(true);
  });

  it('should reject with the generic message when messageerror carries no detail', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('messageerror', { data: undefined });

    await expect(promise).rejects.toThrow('Worker failed');
    expect(worker.terminated).toBe(true);
  });

  it('should include the file and line in the error event message', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('error', { message: 'boom', filename: 'worker.js', lineno: 42 });

    await expect(promise).rejects.toThrow('boom (worker.js:42)');
    expect(worker.terminated).toBe(true);
  });

  it('should clamp progress percentages to 0-100', async () => {
    const onProgress = vi.fn();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 150 } });
    worker.emit('message', { data: { type: 'progress', percent: -5 } });
    worker.emit('message', { data: { type: 'progress', percent: '50' } });
    worker.emit('message', { data: { type: 'progress', percent: NaN } });

    // 150 clamps to 100, which is withheld until success; -5 and NaN clamp
    // to 0, '50' coerces to 50.
    expect(onProgress).not.toHaveBeenCalledWith(100);
    expect(onProgress).toHaveBeenCalledWith(0);
    expect(onProgress).toHaveBeenCalledWith(50);

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
    expect(onProgress).toHaveBeenLastCalledWith(100);
  });

  it('should reject with progress_callback_failed when onProgress throws on the final 100', async () => {
    const onProgress = vi.fn((percent: number) => {
      if (percent >= 100) {
        throw new Error('late crash');
      }
    });
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });

    const error = await promise.catch((e) => e);
    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('late crash');
  });

  it('should ignore progress messages after the result', async () => {
    const onProgress = vi.fn();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;

    worker.emit('message', { data: { type: 'progress', percent: 99 } });
    expect(onProgress).not.toHaveBeenCalledWith(99);
  });

  it('should ignore a second result message after the first', async () => {
    const firstBlob = new Blob(['first']);
    const secondBlob = new Blob(['second']);
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'result', ok: true, blob: firstBlob } });
    await expect(promise).resolves.toBe(firstBlob);

    worker.emit('message', { data: { type: 'result', ok: true, blob: secondBlob } });
    await expect(promise).resolves.toBe(firstBlob);
  });

  it('should reject and terminate the worker when onProgress throws', async () => {
    const onProgress = vi.fn(() => {
      throw new Error('progress handler crashed');
    });
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 50 } });

    const error = await promise.catch((e) => e);
    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('progress handler crashed');
    expect(worker.terminated).toBe(true);
  });

  it('should reject and terminate the worker when onProgress throws a non-Error value', async () => {
    const onProgress = vi.fn(() => {
      throw 'boom';
    });
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 50 } });

    const error = await promise.catch((e) => e);
    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('boom');
    expect(error.cause).toBe('boom');
    expect(worker.terminated).toBe(true);
  });

  it('should ignore progress messages when no onProgress callback is provided', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress' } });
    worker.emit('message', { data: { type: 'progress', percent: 50 } });

    expect(worker.terminated).toBe(false);

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should forward progress with 0 when the percent is missing', async () => {
    const onProgress = vi.fn();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/worker.js',
      onProgress,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress' } });

    expect(onProgress).toHaveBeenCalledWith(0);

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('should reject with the generic message when the worker emits an error event without a message', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    const worker = MockWorker.instances[0];
    worker.emit('error', {});

    await expect(promise).rejects.toThrow('Worker failed');
    expect(worker.terminated).toBe(true);
  });

  it('should reject and terminate the worker when postMessage throws', async () => {
    MockWorker.postError = new Error('clone error');

    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    await expect(promise).rejects.toThrow('Failed to post message to Web Worker: clone error');
    expect(MockWorker.instances[0].terminated).toBe(true);
  });

  it('should reject and terminate the worker when postMessage throws a non-Error value', async () => {
    MockWorker.postError = 'boom';

    const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });

    await expect(promise).rejects.toThrow('Failed to post message to Web Worker: boom');
    expect(MockWorker.instances[0].terminated).toBe(true);
  });

  describe('Structured error codes', () => {
    it('should tag worker construction failures with worker_create_failed', async () => {
      MockWorker.constructionError = new Error('worker script not found');

      const error = await convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/missing.js',
      }).catch((e) => e);
      expect(error.code).toBe('worker_create_failed');
    });

    it('should tag postMessage failures with worker_post_failed', async () => {
      MockWorker.postError = new Error('clone error');

      const error = await convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/worker.js',
      }).catch((e) => e);
      expect(error.code).toBe('worker_post_failed');
    });

    it('should tag timeouts with worker_timeout', async () => {
      const error = await convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/worker.js',
        timeoutMs: 5,
      }).catch((e) => e);
      expect(error.code).toBe('worker_timeout');
    });

    it('says the deadline was spent queued when no worker slot was ever granted', async () => {
      // `timeoutMs` is a per-call deadline that includes queue wait, so a batch
      // saturating the per-URL semaphore times callers out that never ran. The
      // diagnostic must not blame the image ("increase timeoutMs for large
      // images") when the answer is `maxConcurrentWorkers`.
      const holder = convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/saturated.js',
        maxConcurrentWorkers: 1,
      });
      void holder.catch(() => undefined);

      const error = await convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/saturated.js',
        maxConcurrentWorkers: 1,
        timeoutMs: 5,
      }).catch((e) => e);

      expect(error.code).toBe('worker_timeout');
      expect(error.message).toContain('before a worker slot was granted');
      expect(error.message).toContain('timeoutMs includes queue wait');
      expect(error.message).toContain('maxConcurrentWorkers');
      expect(error.message).not.toContain('progress message(s) received');
      // The queued call never constructed a worker — it waited and gave up.
      expect(MockWorker.instances).toHaveLength(1);
      MockWorker.instances[0].emit('message', {
        data: { type: 'result', ok: true, blob: new Blob(['x']) },
      });
      await holder;
    });

    it('reports the queue wait once a slot is granted mid-deadline', async () => {
      vi.useFakeTimers();
      try {
        const holder = convertHeicInWorker(new Uint8Array([1]), {
          workerUrl: '/handoff.js',
          maxConcurrentWorkers: 1,
        });
        void holder.catch(() => undefined);
        // The catch is attached at creation: attaching it after the timer fires
        // leaves the rejection unhandled for a tick and vitest reports it.
        const queued = convertHeicInWorker(new Uint8Array([1]), {
          workerUrl: '/handoff.js',
          maxConcurrentWorkers: 1,
          timeoutMs: 50,
        }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(30);

        // Free the slot 30ms in: the queued call now runs, with 20ms left.
        MockWorker.instances[0].emit('message', {
          data: { type: 'result', ok: true, blob: new Blob(['x']) },
        });
        await holder;
        await vi.advanceTimersByTimeAsync(20);

        const error = await queued;
        expect(error.code).toBe('worker_timeout');
        expect(error.message).toContain('started after 30ms queued');
        expect(error.message).not.toContain('before a worker slot was granted');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should tag failed results with worker_failed', async () => {
      const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
      MockWorker.instances[0].emit('message', { data: { type: 'result', ok: false, error: 'x' } });

      const error = await promise.catch((e) => e);
      expect(error.code).toBe('worker_failed');
    });

    it('should name the worker script in the timeout diagnostic and hint at the protocol', async () => {
      const promise = convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/slow-worker.js',
        timeoutMs: 5,
      });

      const worker = MockWorker.instances[0];
      worker.emit('message', { data: { type: 'progress', percent: 40 } });
      worker.emit('message', { data: { type: 'log', text: 'chatty' } });

      const error = await promise.catch((e) => e);
      expect(error.message).toContain('1 progress message(s) received');
      expect(error.message).toContain('last percent 40');
      expect(error.message).toContain("unknown message type 'log'");
      expect(error.message).toContain('/slow-worker.js');
      expect(error.message).toContain('progress/result protocol');
      expect(worker.terminated).toBe(true);
    });

    it('should hint at the worker URL and MIME type for messageless error events', async () => {
      const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/broken.js' });
      MockWorker.instances[0].emit('error', {});

      await expect(promise).rejects.toThrow('could not load worker script at /broken.js');
    });
  });

  describe('Bounded worker concurrency', () => {
    it('should queue calls beyond maxConcurrentWorkers and adopt the parked worker', async () => {
      const firstBlob = new Blob(['a']);
      const secondBlob = new Blob(['b']);

      const p1 = convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/worker.js',
        maxConcurrentWorkers: 1,
      });
      const p2 = convertHeicInWorker(new Uint8Array([2]), {
        workerUrl: '/worker.js',
        maxConcurrentWorkers: 1,
      });

      expect(MockWorker.instances).toHaveLength(1);

      MockWorker.instances[0].emit('message', { data: { type: 'result', ok: true, blob: firstBlob } });
      await expect(p1).resolves.toBe(firstBlob);

      // Slot freed: the queued call adopts the parked worker — no second boot.
      expect(MockWorker.instances).toHaveLength(1);
      expect(MockWorker.instances[0].posted).toHaveLength(2);
      MockWorker.instances[0].emit('message', {
        data: { type: 'result', ok: true, blob: secondBlob },
      });
      await expect(p2).resolves.toBe(secondBlob);
    });

    it('should release the slot when a queued call times out before it was granted', async () => {
      const p1 = convertHeicInWorker(new Uint8Array([1]), {
        workerUrl: '/worker.js',
        maxConcurrentWorkers: 1,
      });
      const p2 = convertHeicInWorker(new Uint8Array([2]), {
        workerUrl: '/worker.js',
        maxConcurrentWorkers: 1,
        timeoutMs: 5,
      });

      // p2 times out while still queued behind p1.
      await expect(p2).rejects.toThrow('timed out');

      // p3 queues behind p1; when p1 settles, the slot must go to p3 (a
      // leaked cancelled queue entry would hang it instead).
      const p3 = convertHeicInWorker(new Uint8Array([3]), {
        workerUrl: '/worker.js',
        maxConcurrentWorkers: 1,
        timeoutMs: 100,
      });
      expect(MockWorker.instances).toHaveLength(1); // p3 still queued

      MockWorker.instances[0].emit('message', { data: { type: 'result', ok: true, blob: new Blob(['y']) } });
      await expect(p1).resolves.toBeInstanceOf(Blob);

      // p3 adopts the worker p1 parked (timed-out workers are terminated).
      await vi.waitFor(() => expect(MockWorker.instances[0].posted).toHaveLength(2));
      MockWorker.instances[0].emit('message', { data: { type: 'result', ok: true, blob: new Blob(['x']) } });
      await expect(p3).resolves.toBeInstanceOf(Blob);
      expect(MockWorker.instances).toHaveLength(1);
    });
  });

  describe('Request correlation and pooling regressions', () => {
    it('does not let a stale duplicate result from a previous lease settle the adopted item', async () => {
      const firstBlob = new Blob(['first']);
      const secondBlob = new Blob(['second']);

      const first = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
      const worker = MockWorker.instances[0];
      const firstId = worker.requestId(0);
      worker.emit('message', { data: { type: 'result', ok: true, blob: firstBlob } });
      await expect(first).resolves.toBe(firstBlob);

      // A buggy script posts a second result for the finished request after
      // the worker was parked and adopted: it must not settle the new item.
      const second = convertHeicInWorker(new Uint8Array([2]), { workerUrl: '/worker.js' });
      expect(MockWorker.instances).toHaveLength(1); // adopted, not re-booted
      worker.emit('message', { data: { id: firstId, type: 'result', ok: true, blob: firstBlob } });
      worker.emit('message', { data: { type: 'result', ok: true, blob: secondBlob } });

      await expect(second).resolves.toBe(secondBlob);
    });

    it('ignores stale progress and reports ignored results in the timeout diagnostic', async () => {
      const onProgressA = vi.fn();
      const first = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js', onProgress: onProgressA });
      const worker = MockWorker.instances[0];
      const firstId = worker.requestId(0);
      worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob(['a']) } });
      await expect(first).resolves.toBeInstanceOf(Blob);

      const onProgressB = vi.fn();
      const second = convertHeicInWorker(new Uint8Array([2]), {
        workerUrl: '/worker.js',
        onProgress: onProgressB,
        timeoutMs: 5,
      });
      // Leftovers addressed to the finished request: neither may reach item B.
      // Two stale percentages — the counter must accumulate, not just exist.
      worker.emit('message', { data: { id: firstId, type: 'progress', percent: 50 } });
      worker.emit('message', { data: { id: firstId, type: 'progress', percent: 90 } });
      worker.emit('message', { data: { id: firstId, type: 'result', ok: true, blob: new Blob(['ghost']) } });

      const error = await second.catch((e) => e);
      expect(error.code).toBe('worker_timeout');
      expect(error.message).toContain('1 result(s) ignored for not echoing the request id');
      // A script streaming stale percentages must be distinguishable from one
      // that went genuinely silent (both look idle without this counter).
      expect(error.message).toContain('2 progress message(s) ignored for not echoing the request id');
      expect(onProgressB).not.toHaveBeenCalled();
    });

    it('treats an ok:true result without a payload as failure and terminates the worker', async () => {
      const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
      const worker = MockWorker.instances[0];
      worker.emit('message', { data: { type: 'result', ok: true } }); // no blob

      await expect(promise).rejects.toThrow('Worker conversion failed');
      // Not a clean exchange, so it must not be parked for the next caller.
      expect(worker.terminated).toBe(true);

      const next = convertHeicInWorker(new Uint8Array([2]), { workerUrl: '/worker.js' });
      expect(MockWorker.instances).toHaveLength(2); // nothing was parked to adopt
      MockWorker.instances[1].emit('message', { data: { type: 'result', ok: true, blob: new Blob(['x']) } });
      await expect(next).resolves.toBeInstanceOf(Blob);
    });

    it('terminates an adopted lease when aborted and boots fresh for the next call', async () => {
      const first = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
      const worker = MockWorker.instances[0];
      worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob(['a']) } });
      await first;

      const controller = new AbortController();
      const second = convertHeicInWorker(new Uint8Array([2]), {
        workerUrl: '/worker.js',
        signal: controller.signal,
      });
      expect(MockWorker.instances).toHaveLength(1); // adopted the parked worker
      controller.abort();

      const error = await second.catch((e) => e);
      expect(error.code).toBe('aborted');
      expect(worker.terminated).toBe(true); // aborted workers never go back to the pool

      const third = convertHeicInWorker(new Uint8Array([3]), { workerUrl: '/worker.js' });
      expect(MockWorker.instances).toHaveLength(2); // fresh boot
      MockWorker.instances[1].emit('message', { data: { type: 'result', ok: true, blob: new Blob(['c']) } });
      await expect(third).resolves.toBeInstanceOf(Blob);
    });

    it('caps parked workers per URL and terminates the evicted oldest', async () => {
      const promises = [1, 2, 3].map((n) =>
        convertHeicInWorker(new Uint8Array([n]), { workerUrl: '/worker.js', maxConcurrentWorkers: 3 })
      );
      expect(MockWorker.instances).toHaveLength(3);
      for (const w of MockWorker.instances) {
        w.emit('message', { data: { type: 'result', ok: true, blob: new Blob(['x']) } });
      }
      await Promise.all(promises);

      const parked = __semaphoreTestHooks.workerSlots.get('/worker.js|classic')?.parked ?? [];
      expect(parked).toHaveLength(__semaphoreTestHooks.MAX_PARKED_WORKERS);
      expect(MockWorker.instances[0].terminated).toBe(true); // oldest evicted
      expect(MockWorker.instances[1].terminated).toBe(false);
      expect(MockWorker.instances[2].terminated).toBe(false);
    });

    it('names the pool adoption and the self.close() trap in the adopted-lease timeout diagnostic', async () => {
      const first = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
      const worker = MockWorker.instances[0];
      worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob(['a']) } });
      await first;

      // A script that calls `self.close()` after its first reply never answers
      // the adopted lease; the timeout must say so instead of blaming the image.
      const second = convertHeicInWorker(new Uint8Array([2]), { workerUrl: '/worker.js', timeoutMs: 5 });
      const error = await second.catch((e) => e);
      expect(error.code).toBe('worker_timeout');
      expect(error.message).toContain('lease adopted from the pool');
      expect(error.message).toContain('self.close()');
    });
  });

  describe('Default timeout', () => {
    it('should apply a 60s default timeout', async () => {
      vi.useFakeTimers();
      try {
        const promise = convertHeicInWorker(new Uint8Array([1]), { workerUrl: '/worker.js' });
        // Attach the rejection handler immediately: the fake-timer flush
        // rejects the promise before the assertion below would attach one,
        // which Node reports as an unhandled rejection in the meantime.
        const settled = promise.then(
          () => null,
          (error: Error) => error
        );

        await vi.advanceTimersByTimeAsync(59_000);
        expect(MockWorker.instances[0].terminated).toBe(false);

        await vi.advanceTimersByTimeAsync(2_000);
        expect(await settled).toBeInstanceOf(Error);
        expect((await settled)!.message).toContain('timed out after 60000ms');
        expect(MockWorker.instances[0].terminated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// Direct unit tests for the per-URL worker-slot semaphore. These exercise
// state-machine branches (double release, cancelled/ignored grants) that the
// public API cannot reach, via the `@internal` test hooks.
describe('worker slot semaphore (internal hooks)', () => {
  const { reserveWorkerSlot, workerSlots } = __semaphoreTestHooks;
  const KEY = 'semaphore-test-key';

  afterEach(() => {
    __resetWorkerPool();
  });

  it('grants immediately when below the cap and prunes the entry when idle', () => {
    let captured: (() => void) | undefined;
    reserveWorkerSlot(KEY, 1, (release) => {
      captured = release;
    });
    expect(workerSlots.get(KEY)?.active).toBe(1);

    captured!();
    expect(workerSlots.has(KEY)).toBe(false);
  });

  it('is a no-op on double release', () => {
    const releases: Array<() => void> = [];
    reserveWorkerSlot(KEY, 2, (release) => releases.push(release));
    reserveWorkerSlot(KEY, 2, (release) => releases.push(release));
    expect(workerSlots.get(KEY)?.active).toBe(2);

    releases[0]();
    releases[0](); // second release must not decrement again
    expect(workerSlots.get(KEY)?.active).toBe(1);
  });

  it('queues beyond the cap and drains in order', () => {
    const order: number[] = [];
    const releases: Array<() => void> = [];
    reserveWorkerSlot(KEY, 1, (release) => {
      order.push(0);
      releases.push(release);
    });
    reserveWorkerSlot(KEY, 1, (release) => {
      order.push(1);
      releases.push(release);
    });
    expect(order).toEqual([0]);

    releases[0](); // drains the queued reservation synchronously
    expect(order).toEqual([0, 1]);
    releases[1]();
    expect(workerSlots.has(KEY)).toBe(false);
  });

  it('drops a queued reservation released before it starts', () => {
    const releases: Array<() => void> = [];
    reserveWorkerSlot(KEY, 1, (release) => releases.push(release));
    const releaseQueued = reserveWorkerSlot(KEY, 1, (release) => releases.push(release));
    expect(workerSlots.get(KEY)?.waiters).toHaveLength(1);

    releaseQueued(); // cancelled while still queued
    expect(workerSlots.get(KEY)?.waiters).toHaveLength(0);

    releases[0](); // queued reservation must not start
    expect(releases).toHaveLength(1);
    expect(workerSlots.has(KEY)).toBe(false);
  });

  it('tolerates release after its grant was already dequeued', () => {
    let releaseFirst: (() => void) | undefined;
    reserveWorkerSlot(KEY, 1, (release) => {
      releaseFirst = release;
    });
    const releaseQueued = reserveWorkerSlot(KEY, 1, () => {
      throw new Error('must not start');
    });
    workerSlots.get(KEY)!.waiters.length = 0; // grant no longer in line
    expect(() => releaseQueued()).not.toThrow();
    expect(workerSlots.get(KEY)?.active).toBe(1);
    releaseFirst!();
  });

  it('ignores a grant invoked after its release', () => {
    let started = false;
    const release = reserveWorkerSlot(KEY, 0, () => {
      started = true;
    });
    const queuedGrant = workerSlots.get(KEY)!.waiters[0];

    release();
    queuedGrant(); // must be ignored
    expect(started).toBe(false);
  });

  it('parks a recycled worker and hands it to the next grant', () => {
    const recycledWorkers: Array<Worker | undefined> = [];
    const releases: Array<(recycle?: Worker) => void> = [];
    reserveWorkerSlot(KEY, 1, (_release, recycled) => {
      recycledWorkers.push(recycled);
      releases.push(_release);
    });
    expect(recycledWorkers).toEqual([undefined]); // first call constructs

    const idle = { terminate: vi.fn() } as unknown as Worker;
    releases[0](idle); // clean exchange → parked, entry kept warm
    expect(workerSlots.get(KEY)?.parked).toEqual([idle]);

    reserveWorkerSlot(KEY, 1, (_release, recycled) => {
      recycledWorkers.push(recycled);
      releases.push(_release);
    });
    expect(recycledWorkers[1]).toBe(idle); // adopted, not re-constructed
    expect(idle.terminate).not.toHaveBeenCalled();
  });

  it('terminates parked workers once the idle window lapses', () => {
    vi.useFakeTimers();
    try {
      const releases: Array<(recycle?: Worker) => void> = [];
      reserveWorkerSlot(KEY, 1, (_release) => {
        releases.push(_release);
      });
      const idle = { terminate: vi.fn() } as unknown as Worker;
      releases[0](idle);
      expect(workerSlots.has(KEY)).toBe(true);

      vi.advanceTimersByTime(__semaphoreTestHooks.WORKER_POOL_IDLE_MS);
      expect(idle.terminate).toHaveBeenCalledOnce();
      expect(workerSlots.has(KEY)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the idle prune when a new call adopts the parked worker', () => {
    vi.useFakeTimers();
    try {
      const releases: Array<(recycle?: Worker) => void> = [];
      reserveWorkerSlot(KEY, 1, (_release) => {
        releases.push(_release);
      });
      const idle = { terminate: vi.fn() } as unknown as Worker;
      releases[0](idle);

      // Re-engage just before the prune would fire.
      vi.advanceTimersByTime(__semaphoreTestHooks.WORKER_POOL_IDLE_MS - 1);
      reserveWorkerSlot(KEY, 1, (_release, recycled) => {
        expect(recycled).toBe(idle);
        releases.push(_release);
      });
      vi.advanceTimersByTime(__semaphoreTestHooks.WORKER_POOL_IDLE_MS * 2);
      expect(idle.terminate).not.toHaveBeenCalled(); // lease still active

      releases[1](idle); // released again → armed again → pruned
      vi.advanceTimersByTime(__semaphoreTestHooks.WORKER_POOL_IDLE_MS);
      expect(idle.terminate).toHaveBeenCalledOnce();
      expect(workerSlots.has(KEY)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a released worker handed to a queued waiter is adopted, not duplicated', () => {
    const adopted: Array<Worker | undefined> = [];
    const releases: Array<(recycle?: Worker) => void> = [];
    reserveWorkerSlot(KEY, 1, (_release, recycled) => {
      adopted.push(recycled);
      releases.push(_release);
    });
    reserveWorkerSlot(KEY, 1, (_release, recycled) => {
      adopted.push(recycled);
      releases.push(_release);
    });
    expect(adopted).toEqual([undefined]); // second call queued

    const idle = { terminate: vi.fn() } as unknown as Worker;
    releases[0](idle); // frees the slot and parks the worker in one step
    expect(adopted[1]).toBe(idle); // the hand-off went straight to the waiter
    expect(workerSlots.get(KEY)?.active).toBe(1);
  });
});

describe('defaultMaxWorkers', () => {
  const { defaultMaxWorkers } = __semaphoreTestHooks;
  let originalNavigator: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  });

  afterEach(() => {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  function withNavigator(value: unknown, assert: () => void): void {
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
    try {
      assert();
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  }

  it('clamps hardwareConcurrency to 1-8', () => {
    withNavigator({ hardwareConcurrency: 2 }, () => expect(defaultMaxWorkers()).toBe(2));
    withNavigator({ hardwareConcurrency: 99 }, () => expect(defaultMaxWorkers()).toBe(8));
    withNavigator({ hardwareConcurrency: 0 }, () => expect(defaultMaxWorkers()).toBe(1));
  });

  it('falls back to 4 without a numeric core count', () => {
    withNavigator({}, () => expect(defaultMaxWorkers()).toBe(4));
    withNavigator({ hardwareConcurrency: 'many' }, () => expect(defaultMaxWorkers()).toBe(4));
    withNavigator(undefined, () => expect(defaultMaxWorkers()).toBe(4));
  });
});

describe('convertHeicInWorker - cancellation and output shapes', () => {
  let originalWorker: typeof Worker;

  beforeEach(() => {
    originalWorker = globalThis.Worker;
    MockWorker.instances.length = 0;
    MockWorker.constructionError = null;
    MockWorker.postError = null;
    __resetWorkerPool();
    globalThis.Worker = MockWorker as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('rejects an already-aborted signal with aborted and never constructs a worker', async () => {
    const controller = new AbortController();
    controller.abort();

    const error = await convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/abort-early.js',
      signal: controller.signal,
    }).catch((e) => e);

    expect(error).toMatchObject({ code: 'aborted' });
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('rejects a malformed signal with invalid_input before constructing a worker', async () => {
    const error = await convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/abort-badsignal.js',
      signal: {} as unknown as AbortSignal,
    }).catch((e) => e);

    expect(error).toMatchObject({ code: 'invalid_input' });
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('terminates the worker and rejects with aborted when the signal fires mid-flight', async () => {
    const controller = new AbortController();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/abort-mid.js',
      signal: controller.signal,
    });

    controller.abort();

    const error = await promise.catch((e) => e);
    expect(error).toMatchObject({ code: 'aborted' });
    expect(MockWorker.instances[0].terminated).toBe(true);
  });

  it('does not post the (non-cloneable) signal to the worker', async () => {
    const controller = new AbortController();
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/abort-post.js',
      signal: controller.signal,
      to: 'png',
    });

    const worker = MockWorker.instances[0];
    const posted = worker.posted[0] as { options: Record<string, unknown> };
    expect(posted.options).toEqual({ to: 'png' });

    worker.emit('message', { data: { type: 'result', ok: true, blob: new Blob() } });
    await promise;
  });

  it('resolves with a data URL string when the worker was told to emit dataUrl', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/out-dataurl.js',
      output: 'dataUrl',
    });

    MockWorker.instances[0].emit('message', {
      data: { type: 'result', ok: true, blob: 'data:image/png;base64,AAAA' },
    });

    await expect(promise).resolves.toBe('data:image/png;base64,AAAA');
  });

  it('resolves with an ArrayBuffer when the worker was told to emit arrayBuffer', async () => {
    const promise = convertHeicInWorker(new Uint8Array([1]), {
      workerUrl: '/out-arraybuffer.js',
      output: 'arrayBuffer',
    });

    const bytes = new ArrayBuffer(4);
    MockWorker.instances[0].emit('message', {
      data: { type: 'result', ok: true, blob: bytes },
    });

    await expect(promise).resolves.toBe(bytes);
  });
});

describe('convertManyInWorker', () => {
  let originalWorker: typeof Worker;
  let urlSeq = 0;

  const uniqueUrl = () => `/many-${urlSeq++}.js`;

  const emitResult = (worker: MockWorker, blob: Blob) =>
    worker.emit('message', { data: { type: 'result', ok: true, blob } });
  const emitFailure = (worker: MockWorker, error: string) =>
    worker.emit('message', { data: { type: 'result', ok: false, error } });
  const emitProgress = (worker: MockWorker, percent: number) =>
    worker.emit('message', { data: { type: 'progress', percent } });

  beforeEach(() => {
    originalWorker = globalThis.Worker;
    MockWorker.instances.length = 0;
    MockWorker.constructionError = null;
    MockWorker.postError = null;
    // Drop slot entries (and their idle-prune timers) left by earlier cases.
    __resetWorkerPool();
    globalThis.Worker = MockWorker as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('converts all inputs in input order with bounded concurrency', async () => {
    const blob = new Blob(['x'], { type: 'image/png' });
    const promise = convertManyInWorker(
      [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
      { workerUrl: uniqueUrl(), maxConcurrentWorkers: 2 }
    );

    // Two items start immediately; the third waits for a runner to free up.
    expect(MockWorker.instances).toHaveLength(2);

    emitResult(MockWorker.instances[0], blob);
    // The runner claims the queued item after the awaited promise settles
    // (microtask hops), so flush before observing the third item start.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The third item adopts the worker the first one parked: still two live
    // workers for three requests — no third boot.
    expect(MockWorker.instances).toHaveLength(2);
    expect(MockWorker.instances[0].posted).toHaveLength(2);
    emitResult(MockWorker.instances[1], blob);
    emitResult(MockWorker.instances[0], blob);

    const results = await promise;
    expect(results).toHaveLength(3);
    expect(results[0]).toBe(blob);
    expect(results[2]).toBe(blob);
  });

  it('treats a truthy non-function onProgress as absent', async () => {
    // The fourth entry point shares the one policy point (`progressCallbackFor`):
    // previously a malformed callback made every item fail with
    // `progress_callback_failed` instead of being ignored.
    const blob = new Blob(['x'], { type: 'image/png' });
    const promise = convertManyInWorker([new Uint8Array([1])], {
      workerUrl: uniqueUrl(),
      onProgress: 42 as unknown as (index: number, percent: number) => void,
    });

    const worker = MockWorker.instances[0];
    worker.emit('message', { data: { type: 'progress', percent: 40 } });
    worker.emit('message', { data: { type: 'result', ok: true, blob } });

    const results = await promise;
    expect(results).toEqual([blob]);
  });

  it('rejects with batch_item_failed naming the failing item', async () => {
    const promise = convertManyInWorker([new Uint8Array([1]), new Uint8Array([2])], {
      workerUrl: uniqueUrl(),
      maxConcurrentWorkers: 2,
    });

    emitResult(MockWorker.instances[0], new Blob(['a']));
    emitFailure(MockWorker.instances[1], 'corrupt HEIC');

    const error = await promise.catch((e) => e);
    expect(error).toMatchObject({ code: 'batch_item_failed', itemIndex: 1, itemTotal: 2 });
    expect(error.message).toContain('corrupt HEIC');
    expect(MockWorker.instances[1].terminated).toBe(true);
  });

  it('continueOnError fulfills with per-item ok/error entries', async () => {
    const blob = new Blob(['a'], { type: 'image/png' });
    const onProgress = vi.fn();
    const promise = convertManyInWorker([new Uint8Array([1]), new Uint8Array([2])], {
      workerUrl: uniqueUrl(),
      maxConcurrentWorkers: 2,
      continueOnError: true,
      onProgress,
    });

    emitProgress(MockWorker.instances[0], 40);
    emitResult(MockWorker.instances[0], blob);
    // The failing item still forwards its sub-100 percent live (documented
    // contract); only its 100% is withheld, and `continueOnError` keeps the
    // batch itself fulfilled with per-item entries.
    emitProgress(MockWorker.instances[1], 55);
    emitFailure(MockWorker.instances[1], 'one bad file');

    const results = await promise;
    expect(results[0]).toMatchObject({ index: 0, ok: true });
    expect((results[0] as { result: Blob }).result).toBe(blob);
    expect(results[1]).toMatchObject({ index: 1, ok: false });
    const failedItem = results[1];
    if (failedItem.ok) {
      throw new Error('expected item 1 to fail');
    }
    expect(failedItem.error).toBeInstanceOf(HeicConverterError);
    expect((failedItem.error as HeicConverterError).code).toBe('worker_failed');
    // Sub-100 percent arrives for both items.
    expect(onProgress).toHaveBeenCalledWith(0, 40);
    expect(onProgress).toHaveBeenCalledWith(1, 55);
    // But only the successful item gets 100%.
    const hundreds = onProgress.mock.calls.filter(([, percent]) => percent === 100);
    expect(hundreds).toEqual([[0, 100]]);
  });

  it('forwards per-item progress as (index, percent)', async () => {
    const onProgress = vi.fn();
    const promise = convertManyInWorker([new Uint8Array([1]), new Uint8Array([2])], {
      workerUrl: uniqueUrl(),
      maxConcurrentWorkers: 2,
      onProgress,
    });

    emitProgress(MockWorker.instances[1], 40);
    expect(onProgress).toHaveBeenCalledWith(1, 40);

    emitResult(MockWorker.instances[0], new Blob(['a']));
    emitResult(MockWorker.instances[1], new Blob(['b']));
    await promise;

    expect(onProgress).toHaveBeenCalledWith(0, 100);
    expect(onProgress).toHaveBeenCalledWith(1, 100);
  });

  it('strips batch-only, worker-only, and non-cloneable options from the post payload', async () => {
    const controller = new AbortController();
    const promise = convertManyInWorker([new Uint8Array([1])], {
      workerUrl: uniqueUrl(),
      workerType: 'module',
      maxConcurrentWorkers: 2,
      timeoutMs: 5000,
      continueOnError: true,
      signal: controller.signal,
      onProgress: vi.fn(),
      to: 'webp',
      output: 'dataUrl',
      quality: 0.5,
    });

    const posted = MockWorker.instances[0].posted[0] as { options: Record<string, unknown> };
    expect(posted.options).toEqual({ to: 'webp', output: 'dataUrl', quality: 0.5 });

    emitResult(MockWorker.instances[0], new Blob(['a']));
    await promise;
  });

  it('applies the output shape inside the worker (dataUrl results pass through)', async () => {
    const promise = convertManyInWorker([new Uint8Array([1]), new Uint8Array([2])], {
      workerUrl: uniqueUrl(),
      maxConcurrentWorkers: 2,
      output: 'dataUrl',
    });

    emitResult(MockWorker.instances[0], 'data:image/png;base64,AAA' as never);
    emitResult(MockWorker.instances[1], 'data:image/png;base64,BBB' as never);

    const results = await promise;
    expect(results).toEqual(['data:image/png;base64,AAA', 'data:image/png;base64,BBB']);
  });

  it('rejects mid-batch abort with aborted and terminates active workers', async () => {
    const controller = new AbortController();
    const promise = convertManyInWorker(
      [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
      { workerUrl: uniqueUrl(), maxConcurrentWorkers: 2, signal: controller.signal }
    );

    controller.abort();

    const error = await promise.catch((e) => e);
    expect(error).toMatchObject({ code: 'aborted' });
    expect(MockWorker.instances[0].terminated).toBe(true);
    expect(MockWorker.instances[1].terminated).toBe(true);
  });

  it.each([
    ['quality 5', { quality: 5 }, 'invalid_quality'],
    ['bogus output', { output: 'bogus' }, 'invalid_input'],
    ['injected decoder', { decoder: {} }, 'invalid_input'],
    ['bad continueOnError', { continueOnError: 'yes' }, 'invalid_input'],
    ['malformed crop', { crop: { x: 0, y: 0, width: 0, height: 5 } }, 'invalid_crop'],
    ['malformed signal', { signal: {} }, 'invalid_input'],
  ] as Array<[string, Record<string, unknown>, string]>)(
    'validates %s up front without constructing a worker',
    async (_label, extra, code) => {
      const error = await convertManyInWorker([new Uint8Array([1])], {
        workerUrl: uniqueUrl(),
        ...extra,
      } as never).catch((e) => e);
      expect(error).toMatchObject({ code });
      expect(MockWorker.instances).toHaveLength(0);
    }
  );

  it('rejects non-array inputs with invalid_input', async () => {
    const error = await convertManyInWorker('not-an-array' as never, {
      workerUrl: uniqueUrl(),
    }).catch((e) => e);
    expect(error).toMatchObject({ code: 'invalid_input' });
    expect(error.message).toContain('array');
  });

  it('rejects with worker_unsupported when Worker is unavailable', async () => {
    globalThis.Worker = undefined as unknown as typeof Worker;

    const error = await convertManyInWorker([new Uint8Array([1])], {
      workerUrl: uniqueUrl(),
    }).catch((e) => e);
    expect(error).toMatchObject({ code: 'worker_unsupported' });
  });
});

describe('worker entry-point validation (main thread)', () => {
  let originalWorker: typeof Worker;

  beforeEach(() => {
    originalWorker = globalThis.Worker;
    globalThis.Worker = MockWorker as unknown as typeof Worker;
    MockWorker.instances = [];
    MockWorker.constructionError = null;
    MockWorker.postError = null;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  const input = () => new Uint8Array([1]);
  let validateUrlSeq = 0;
  const validateUrl = () => `/validate-${validateUrlSeq++}.js`;

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['out-of-range quality', { quality: 5 }, 'invalid_quality'],
    ['unknown format', { to: 'tiff' }, 'invalid_format'],
    ['unknown output shape', { output: 'json' }, 'invalid_input'],
    ['zero-width crop', { crop: { x: 0, y: 0, width: 0, height: 1 } }, 'invalid_crop'],
    ['non-boolean preserveExif', { preserveExif: 'yes' }, 'invalid_input'],
    ['exif without preserveExif', { exif: {} }, 'invalid_input'],
    ['exif on webp', { preserveExif: true, exif: {}, to: 'webp' }, 'invalid_format'],
    ['malformed exif', { preserveExif: true, exif: { set: { iso: 0 } } }, 'invalid_input'],
    ['invalid colorSpace', { colorSpace: 'p3' }, 'invalid_input'],
    ['non-string background', { background: 42 }, 'invalid_input'],
    ['empty background', { background: '' }, 'invalid_input'],
    ['non-boolean nativeDecode', { nativeDecode: 'yes' }, 'invalid_input'],
    ['non-positive scale', { scale: 0 }, 'invalid_resize'],
    ['fractional maxConcurrentWorkers', { maxConcurrentWorkers: 1.5 }, 'invalid_concurrency'],
    ['negative timeoutMs', { timeoutMs: -5 }, 'invalid_input'],
    ['non-finite timeoutMs', { timeoutMs: Number.POSITIVE_INFINITY }, 'invalid_input'],
    ['NaN timeoutMs', { timeoutMs: NaN }, 'invalid_input'],
    ['string timeoutMs', { timeoutMs: '5000' }, 'invalid_input'],
    ['zero maxConcurrentWorkers', { maxConcurrentWorkers: 0 }, 'invalid_concurrency'],
    ['non-finite maxConcurrentWorkers', { maxConcurrentWorkers: Number.POSITIVE_INFINITY }, 'invalid_concurrency'],
    ['over-ceiling maxConcurrentWorkers', { maxConcurrentWorkers: 65 }, 'invalid_concurrency'],
  ];

  it.each(cases)('convertHeicInWorker rejects %s on the main thread', async (_label, options, code) => {
    const error = await convertHeicInWorker(input(), {
      workerUrl: validateUrl(),
      ...options,
    } as never).catch((e) => e);
    expect(error).toMatchObject({ code });
    expect(MockWorker.instances).toHaveLength(0);
  });

  it.each(cases)('convertManyInWorker rejects %s on the main thread', async (_label, options, code) => {
    const error = await convertManyInWorker([input()], {
      workerUrl: validateUrl(),
      ...options,
    } as never).catch((e) => e);
    expect(error).toMatchObject({ code });
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('runs the semantic background gate on the main thread before any worker boot', async () => {
    // The type check alone passes 'not-a-color'; the semantic parse (throwaway
    // canvas) must reject it BEFORE a worker boots — the typed `invalid_input`
    // the docs promise for all APIs, not stringified `worker_failed` after a
    // full boot. The document mock emulates a real engine: an unparsable
    // fillStyle assignment is ignored.
    const originalDocument = global.document;
    global.document = {
      createElement: () => {
        let fillStyle = '#000000';
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            get fillStyle() {
              return fillStyle;
            },
            set fillStyle(value: string) {
              if (/^(#[0-9a-fA-F]{3,8}$|rgba?\()/i.test(value)) fillStyle = value;
            },
          }),
        };
      },
    } as unknown as typeof document;
    try {
      const error = await convertHeicInWorker(input(), {
        workerUrl: validateUrl(),
        background: 'not-a-color',
      } as never).catch((e) => e);
      expect(error).toMatchObject({ code: 'invalid_input' });
      expect((error as Error).message).toContain('background must be a non-empty CSS color');
      expect(MockWorker.instances).toHaveLength(0); // no boot paid for a bad option

      const batchError = await convertManyInWorker([input()], {
        workerUrl: validateUrl(),
        background: 'not-a-color',
      } as never).catch((e) => e);
      expect(batchError).toMatchObject({ code: 'invalid_input' });
      expect(MockWorker.instances).toHaveLength(0);
    } finally {
      global.document = originalDocument;
    }
  });

  it('rejects malformed adjustments on the main thread before any worker boot', async () => {
    // Pure option validation — no canvas involved, so no document mock: the
    // typed `invalid_input` must arrive without booting a worker.
    const error = await convertHeicInWorker(input(), {
      workerUrl: validateUrl(),
      adjustments: { blur: -3 },
    } as never).catch((e) => e);
    expect(error).toMatchObject({ code: 'invalid_input' });
    expect((error as Error).message).toContain('invalid adjustments: blur');
    expect(MockWorker.instances).toHaveLength(0);

    const batchError = await convertManyInWorker([input()], {
      workerUrl: validateUrl(),
      adjustments: { brightness: 99 },
    } as never).catch((e) => e);
    expect(batchError).toMatchObject({ code: 'invalid_input' });
    expect((batchError as Error).message).toContain('invalid adjustments: brightness');
    expect(MockWorker.instances).toHaveLength(0);

    // The depth-mask bounds validate on the main thread too — a mis-shaped
    // mask never reaches a worker boot.
    const maskError = await convertHeicInWorker(input(), {
      workerUrl: validateUrl(),
      adjustments: { blur: 4, depthMask: { width: 2, height: 2, data: new Uint8Array(8) } },
    } as never).catch((e) => e);
    expect(maskError).toMatchObject({ code: 'invalid_input' });
    expect((maskError as Error).message).toContain('depthMask.data length');
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('convertManyInWorker validates batch knobs like convertMany does', async () => {
    // Batch-only knobs go through `validateBatchOptions`, so a malformed one
    // gets the same main-thread rejection `convertMany` gives — not a silently
    // ignored property (and not stringified `worker_failed`).
    for (const bad of ['yes', 1, {}]) {
      const error = await convertManyInWorker([input()], {
        workerUrl: validateUrl(),
        reuseDecoders: bad,
      } as never).catch((e) => e);
      expect(error).toMatchObject({ code: 'invalid_input' });
      expect((error as Error).message).toContain('reuseDecoders must be a boolean');
    }
    expect(MockWorker.instances).toHaveLength(0);
  });

  it('timeoutMs: 0 (disabled) is accepted', async () => {
    // No timeout scheduled and no reply from the mock worker: the call
    // stays pending by design — validation is what this test pins.
    void convertHeicInWorker(input(), { workerUrl: validateUrl(), timeoutMs: 0 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(MockWorker.instances).toHaveLength(1);
  });
});

describe('reserveWorkerSlot (semaphore)', () => {
  afterEach(() => {
    __resetWorkerPool();
  });

  it('cancelling a queued waiter never grants past max', () => {
    const { reserveWorkerSlot, workerSlots } = __semaphoreTestHooks;
    const key = 'semaphore-cancel-queued';
    const granted: number[] = [];
    const done: Array<() => void> = [];

    const releaseA = reserveWorkerSlot(key, 1, (finish) => {
      granted.push(1);
      done.push(finish);
    });
    const releaseB = reserveWorkerSlot(key, 1, (finish) => {
      granted.push(2);
      done.push(finish);
    });
    const releaseC = reserveWorkerSlot(key, 1, (finish) => {
      granted.push(3);
      done.push(finish);
    });

    expect(granted).toEqual([1]); // B and C queued behind A

    releaseB(); // cancelled while queued: no slot was freed, nobody may start
    expect(granted).toEqual([1]);

    releaseA(); // A's real release hands the single slot to the next waiter
    expect(granted).toEqual([1, 3]);

    // C was granted by A's hand-off; now it finishes and the emptied slot
    // entry is collected.
    releaseC();
    expect(granted).toEqual([1, 3]);
    expect(workerSlots.has(key)).toBe(false);
  });

  it('release is idempotent', () => {
    const { reserveWorkerSlot, workerSlots } = __semaphoreTestHooks;
    const key = 'semaphore-idempotent';
    const done: Array<() => void> = [];
    const release = reserveWorkerSlot(key, 1, (finish) => done.push(finish));
    expect(workerSlots.get(key)?.active).toBe(1);
    release();
    release();
    expect(workerSlots.get(key)?.active ?? 0).toBe(0);
    expect(workerSlots.has(key)).toBe(false);
  });
});
