import { describe, expect, it } from 'vitest';
import { createProgressGate } from '../../src/progress';

/**
 * The shared progress gate's contract, tested directly (the convert/worker
 * suites exercise it through their entry points; these tests pin the
 * sentinel semantics the review cycle hardened): a `throw undefined` is
 * still a throw, the FIRST host failure is the recorded one, and 100% is
 * withheld until success.
 */
describe('createProgressGate', () => {
  it('records a `throw undefined` host callback and surfaces it at completion', () => {
    const gate = createProgressGate(() => {
      throw undefined;
    });

    gate.report(50);

    const pending = gate.pendingError();
    expect(pending).toBeDefined();
    expect(pending!.code).toBe('progress_callback_failed');
    expect(pending!.cause).toBeUndefined();
    expect(() => gate.complete()).toThrow(/onProgress callback threw/);
  });

  it('keeps the FIRST host error when the callback throws repeatedly', () => {
    let calls = 0;
    const gate = createProgressGate(() => {
      calls += 1;
      throw calls === 1 ? 'first' : 'second';
    });

    gate.report(40);
    gate.report(60);

    // The premise itself: the gate keeps receiving live events after a
    // recorded throw (documented contract — "don't keep calling a throwing
    // callback" would be a silent break), and the FIRST error is the one
    // recorded.
    expect(calls).toBe(2);
    const pending = gate.pendingError();
    expect(pending).toBeDefined();
    expect(pending!.cause).toBe('first');
  });

  it('withholds 100 until complete, emits it once, and is idempotent', () => {
    const seen: number[] = [];
    const gate = createProgressGate((percent) => seen.push(percent));

    gate.report(50);
    gate.report(100); // withheld
    expect(seen).toEqual([50]);

    gate.complete();
    expect(seen).toEqual([50, 100]);

    gate.complete(); // idempotent
    expect(seen).toEqual([50, 100]);
  });

  it('surfaces a throwing 100% emission as progress_callback_failed', () => {
    const gate = createProgressGate((percent) => {
      if (percent >= 100) {
        throw new Error('late boom');
      }
    });

    gate.report(50);
    expect(() => gate.complete()).toThrow(/onProgress callback threw/);
    expect(() => gate.complete()).not.toThrow(); // done guard
  });
});
