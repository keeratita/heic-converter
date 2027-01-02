/**
 * Constructible per-URL worker-slot semaphore with parked-worker pooling.
 *
 * `worker.ts` holds one production `WorkerPool` instance. Direct semaphore
 * tests construct fresh `WorkerPool` objects; transport tests dispose the
 * shared production pool in `beforeEach` through `disposeAll()`. The pool's
 * lifecycle methods and `slots` map are this module's interface, not test
 * hooks bolted onto the transport chunk.
 */

// Hands the lease back; a `recycle` worker is parked for the next grant.
export type WorkerReleaser = (recycle?: Worker) => void;

export interface WorkerSlot {
  active: number;
  waiters: Array<() => void>;
  parked: Worker[];
  idleTimer?: ReturnType<typeof setTimeout>;
}

// How long an idle slot may keep parked workers alive before terminating them.
export const WORKER_POOL_IDLE_MS = 5000;

// Parked workers per URL cap: each keeps a grown WASM heap alive for
// WORKER_POOL_IDLE_MS, so beyond a couple the memory cost outweighs the boot
// saved. Oldest evicted first.
export const MAX_PARKED_WORKERS = 2;

export class WorkerPool {
  readonly slots = new Map<string, WorkerSlot>();

  /**
   * Reserves one slot under `key`: grants synchronously when below `max`,
   * otherwise queues until a release hands the slot over. A cleanly exchanged
   * worker is parked and adopted by the next grant instead of paying boot.
   */
  reserve(
    key: string,
    max: number,
    start: (release: WorkerReleaser, recycled: Worker | undefined) => void
  ): WorkerReleaser {
    const slots = this.slots;
    let slot = slots.get(key);
    if (!slot) {
      slot = { active: 0, waiters: [], parked: [] };
      slots.set(key, slot);
    }
    const state = { granted: false, released: false };

    const collectIfIdle = (): void => {
      if (slot!.active !== 0 || slot!.waiters.length !== 0) {
        return;
      }
      if (slot!.parked.length === 0) {
        slots.delete(key);
        return;
      }
      // Keep the pool warm: the next sequential-batch call arrives within a
      // microtask. Only `grant()` makes the slot busy again and it cancels
      // this timer, so firing means "still idle".
      slot!.idleTimer = setTimeout(() => {
        slot!.idleTimer = undefined;
        for (const parked of slot!.parked.splice(0)) {
          parked.terminate();
        }
        slots.delete(key);
      }, WORKER_POOL_IDLE_MS);
    };

    const release = (recycle?: Worker): void => {
      if (state.released) {
        return;
      }
      state.released = true;
      if (recycle) {
        if (slot!.parked.length >= MAX_PARKED_WORKERS) {
          slot!.parked.shift()!.terminate();
        }
        slot!.parked.push(recycle);
      }
      if (state.granted) {
        state.granted = false;
        slot!.active -= 1;
        const next = slot!.waiters.shift();
        if (next) {
          next();
        } else {
          collectIfIdle();
        }
      } else {
        // Cancelled while still queued: drop our place in line. No active
        // slot was ever held, so we must NOT hand a grant to the next waiter —
        // that would push `active` past `max`. Only collect an emptied slot
        // entry.
        const idx = slot!.waiters.indexOf(grant);
        if (idx !== -1) {
          slot!.waiters.splice(idx, 1);
        }
        collectIfIdle();
      }
    };

    const grant = (): void => {
      if (state.released) {
        return;
      }
      // The pool is busy again: cancel any pending idle prune.
      if (slot!.idleTimer !== undefined) {
        clearTimeout(slot!.idleTimer);
        slot!.idleTimer = undefined;
      }
      state.granted = true;
      slot!.active += 1;
      // The release callback is handed to start() directly: start may throw
      // synchronously, before the caller stores the returned release. A
      // parked worker is adopted; start() attaches listeners and posts either
      // way.
      start(release, slot!.parked.pop());
    };

    if (slot.active < max) {
      // Grant synchronously when a slot is free so single conversions behave
      // exactly like the unpooled path.
      grant();
    } else {
      slot.waiters.push(grant);
    }
    return release;
  }

  /** Terminates parked workers, cancels idle prunes and drops every slot entry. */
  disposeAll(): void {
    for (const slot of this.slots.values()) {
      if (slot.idleTimer !== undefined) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = undefined;
      }
      for (const parked of slot.parked.splice(0)) {
        parked.terminate();
      }
    }
    this.slots.clear();
  }
}

/** Production per-URL slot pool shared by the worker transport's calls. */
export const workerPool = new WorkerPool();

/** Default worker concurrency: `navigator.hardwareConcurrency` clamped to 1–8. */
export function defaultMaxWorkers(): number {
  const cores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 4;
  return Math.max(1, Math.min(cores, 8));
}
