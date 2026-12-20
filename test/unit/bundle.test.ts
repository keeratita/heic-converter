import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guards the lazy-chunk boundaries and published artifacts: both formats defer
 * the same modules, every referenced chunk exists on disk, `dist`'s WASM
 * matches `src/wasm/public`, and the binary payload stays under its ceilings.
 * Skips without `dist/` so a fresh checkout's `npm test` is unaffected; CI
 * builds first.
 */
const DIST = fileURLToPath(new URL('../../dist', import.meta.url));
const SRC_WASM = fileURLToPath(new URL('../../src/wasm/public/heic-decoder.wasm', import.meta.url));
const isBuilt = existsSync(`${DIST}/index.mjs`);
// Same CI rule as the other real-artifact suites (`AGENTS.md`): never skip
// green — a tsup regression that stops emitting the entry while still copying
// publicDir would silently delete every guard in this file.
const isCI = !!process.env.CI;

// 40_000 (from 39_500): the full-resolution depth grading — the display-space
// canvas + orientation bake + context guard in `renderAndEncode` (the depth
// pass now grades the decoded raster BEFORE crop/resize, so the orchestration
// is eager by contract like the filter string and pass trigger). Measured
// 2026-12-20: CJS 39,490 B, ESM 37,094 B raw / 13,248 gz — only ~10 B of
// headroom under the old ceiling, which the ±30 B CJS build noise makes
// fragile; the raise buys the deliberate growth real room.
// 39_500 (from 39_000): the depth-source wiring — `effectiveDepthPlane` +
// `depthPassActive` (shared by the filter string and the depth-pass trigger)
// and the narrowed probe gate (blur > 0, not depthSource 'mask'), all eager
// by contract: the filter string and pass trigger are built before the first
// draw, and the probe gate precedes decoder work. Measured 2026-12-20: CJS
// 38,897 B, ESM 36,481 B raw — ~600 B headroom.
// Earlier: 39_000 (from 37_000): the wrapper's depth probe surface — `decodeDepth()` +
// `readDepthResult()` + the DepthResult header constants + the two extra
// export-probe entries, all eager by contract (the probe runs before decode
// completes and must not wait on a lazy chunk). Measured 2026-12-20: CJS
// 38,539 B. ~460 B headroom.
// Earlier: 37_000 (from 35_000): the depth-mask surface — `validateAdjustments`'
// depthMask/depthFalloff bounds (eager by contract: validation precedes
// decode), the lazy-import call site + degrade warning machinery in
// `renderAndEncode`, and the `DepthBlurChunkWarning` message. The depth pass
// ITSELF is deferred (dist/depth-blur-*.mjs, ~1.1 KB raw) — only its trigger
// and its failure breadcrumb are eager. Measured 2026-12-20: CJS 36,375 B,
// ESM 34,100 B raw / 12,443 gz. ~625 B headroom.
// Earlier: 35_000 (from 33_500): the image-adjustments surface — `validateAdjustments`
// (bounds-checked up front in all four entry points + worker APIs), the
// `AdjustmentsInvalid` message, `buildAdjustmentFilter` (the single source of
// the filter string), the bag wiring, and the scratch-canvas filtered draw in
// `renderAndEncode` (putImageData ignores ctx.filter, so the tuning rides a
// filtered draw at native resolution). All eager by contract: validation
// before decode, the filter string built before the first draw. Measured
// 2026-12-20: CJS 34,580 B, ESM 32,462 B raw / 11,778 gz. ~420 B headroom.
// Earlier: 33_500 (from 33_000): the review round's observable fail-closed withhold —
// `ExifStripWithheldWarning` + `notifyExifStripWithheld` + its one-shot flag +
// the `__resetExifStripWithheldWarning` test hook + the pre-pass call site.
// All irreducibly eager by contract: the warn fires from the main-thread edit
// pre-pass (the withhold decision must not wait on a lazy chunk), and a
// withheld injection that looked like "the file had no Exif item" is the exact
// indistinguishability the chunk warning exists to break — a `'safe'` caller
// silently losing the camera parameters it was promised needs the breadcrumb.
// Measured 2026-12-20: CJS 33,250 B, ESM 31,220 B raw / 11,471 gz. ~250 B of
// headroom keeps the tripwire sensitive.
// Earlier: 33_000 (from 32_000): the N6 render options' irreducible eager surface —
// `assertBackgroundColor`'s canary gate (a pre-decode contract: it must reject
// an unparsable color before any decoder work in all four entry points), the
// `colorSpace`/`background` union+type validators, two message builders, and
// the conditional render-options tail in `convertHeic` — plus the review
// round's fail-closed strip verification (`formatCarriesExif` gate + the
// withhold logic in the pre-pass, both main-thread by contract). Measured
// 2026-12-19: CJS 32,851 B, ESM 30,709 B raw / 11,316 gz. Audited: the bag
// rides ONLY when an option is set (nine-positional call shape preserved),
// and nothing here is deferrable — validation-before-decode and the privacy
// withhold are pre-decode by contract. ~149 B of headroom keeps the tripwire
// maximally sensitive.
// Earlier: 32_000 (from 31_500): the Live Photo wrappers (`src/livp.ts`) — the thin
// eager side of `isLivp`/`heicFromLivp` (input-type resolution, the lazy
// `livp-walker` fetch, and the `LivpLoadFailed` builder). Measured 2026-12-19:
// CJS 31,415 B, ESM 29,356 B raw / 10,887 gz. Audited: the ZIP/EOCD/CD parser,
// extraction, and MOV metadata reader all stayed in the lazy `livp-walker-*.mjs`
// chunk (5,183 B raw / 2,254 gz) — the eager growth is the irreducible
// chunk-fetch mapping both wrappers share. ~585 B of headroom keeps the
// tripwire sensitive.
// Earlier: 31_500 (from 28_500): EXIF editing's eager surface — `validateExifEdits` and
// its helpers (rational/exposure/ASCII/strip checks) plus three message
// builders in the shared validation/messages chunk, and the ~190 B pre-render
// edit pre-pass in `src/index.ts`. Measured 2026-12-19: CJS 30,749 B, ESM
// 28,734 B raw / 10,747 gz. Audited because growth exceeded the ~1.5 KB
// estimate: the editing machinery itself stayed in the lazy `exif-*.mjs`
// chunk (9,195 B raw / 3,310 gz) — none of `EXIF_TAGS`, the TIFF scan or the
// writers appear in the eager graph; the remaining growth is irreducible
// up-front validation (it must reject bad options before decode in all four
// entry points) already Terser-minified. The move leaves ~750 B of headroom
// over CJS, matching the previous ~2% tripwire sensitivity. The follow-up
// `preserveExif: 'safe'` union (+~200 B CJS) fit inside the ceiling without a
// second raise.
// Earlier: 28_500 (from 27_500): the review-cycle hardening of decodeAll —
// guarded cleanup (a finally trap must never replace the in-flight typed
// error), the aggregate payload budget with its pre-copy header peek,
// per-image position diagnostics, macrotask yields, the shared upload/fault
// helpers, and two message builders — grew the eager graph by ~670 B CJS.
// Measured 2026-12-19: CJS 27,873 B, ESM 26,010 B raw / 9,788 gz. Third raise
// this cycle, each recorded per this test's own instruction for deliberate
// growth; ~620 B of headroom keeps the tripwire sensitive.
// Earlier: 27_500 (from 25_500): decodeHeicAll's irreducible eager surface —
// the multi-image entry point validates, resolves, gates progress, and
// orchestrates the owned-decoder lifecycle on the main thread by contract,
// like every other entry point; measured CJS 27,204 B, ESM 25,257 B.
// Earlier: 25_500 (from 24_500): decodeHeic's irreducible eager surface —
// main-thread validation, input resolution, the shared progress gate, and
// decoder-lifecycle orchestration; CJS landed at 25,017 B (ESM 23,370).
// Earlier: 24_500 (from 23_500): maxBytes' eager surface — main-thread option
// validation (it runs before any worker boot, by contract), its messages,
// and the render-stage branch that fetches the lazy encode-budget chunk —
// cannot be deferred, and the CJS pass amplifies it through interop helpers.
// The budget search itself IS deferred (dist/encode-budget-*.mjs). ESM (what
// browsers load) sits at ~22.6 K; one shared ceiling covers both formats.
// Earlier history: 23_500 (from 23_000)
// covered the native-chunk breadcrumb and fallback error-class
// discrimination, which are entry-thread logic for the same reason.
const EAGER_BUDGET_BYTES = 40_000;
// A hoisted implementation leaves a re-export stub on the dynamic edge, so the
// `import()` check alone passes.
const DEFERRED_CHUNK_MIN_BYTES = 1_000;
// Prefix → floor. The native Strategy is ~1.6 KB raw; a hoist stub is <200 B.
const DEFERRED_MODULES: Array<{ prefix: string; min: number }> = [
  { prefix: 'worker', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'exif', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'heic-decoder', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'native', min: 600 },
  // The container walker is ~3.9 KB raw; the floor still catches a hoist stub.
  { prefix: 'inspect-walker', min: DEFERRED_CHUNK_MIN_BYTES },
  // The Live Photo walker is a ZIP+MOV parser (~4 KB raw); the floor catches
  // a hoist stub.
  { prefix: 'livp-walker', min: DEFERRED_CHUNK_MIN_BYTES },
  // The depth-blur pass is opt-in machinery (~2.5 KB raw ESM); fetched only
  // when a conversion carries a depth source (a usable container plane or a
  // painted matte) — same deferral shape as the budget search and the EXIF
  // editing machinery.
  { prefix: 'depth-blur', min: 600 },
  // The budget search is tiny (~270 B raw) — a floor above the sub-200 B
  // hoist-stub size, below the real chunk, with room for the ±30 B build jitter.
  { prefix: 'encode-budget', min: 220 },
];

// Deliberately loose (~15-20%): catches a dropped build flag, not version drift
// — losing `-s FILESYSTEM=0` trips the glue ceilings, losing the `-Oz` archives
// or codec exclusions trips the WASM one.
// Raw C ABI (no `--bind`, see `build-wasm/wrapper/main.cpp`). Measured pair
// 2026-12-16 (`emsdk` 7.0.5, archives at `-Oz -DNDEBUG`): glue
// 7,720 raw / 3,205 gz; wasm 233,864 gz; first-decode 246,011 gz (eager grew
// with the inspect verdict and the maxBytes validation surface; glue/wasm
// unchanged). Re-measured 2026-12-19 (node 26.12.1): post-link `--flatten
// --rereloop` — glue 7,720 raw / 3,202 gz; wasm 622,887 raw / 231,230 gz /
// 188,036 br; first-decode 243,409 gz / 198,950 br; eager 8,977 gz. Then the
// multi-image exports (563d047): wasm 624,243 raw / 232,231 gz / 188,818 br;
// the review-hardening batch: glue 7,766 raw / 3,221 gz; eager 26,010 B
// raw / 9,788 gz (ESM; CJS 27,873); first-decode 245,240 gz / 200,498 br.
// EXIF editing: eager 28,734 B raw / 10,747 gz ESM (CJS 30,749);
// first-decode 246,199 gz / 201,340 br; glue and wasm unchanged. `preserveExif:
// 'safe'` then added ~200 B CJS (dedicated union validator + message builder +
// eligibility arm): eager 28,930 B raw / 10,778 gz ESM (CJS 30,964),
// first-decode 246,230 gz / 201,380 br — still inside the 31,500 ceiling with
// ~536 B CJS headroom, so no second raise was needed. The Live Photo wrappers
// (`isLivp`/`heicFromLivp` + `LivpLoadFailed`) then grew the eager graph to
// 29,356 B raw / 10,887 gz ESM (CJS 31,415 — budget raised to 32,000; the ZIP
// parser stayed in the lazy `livp-walker-*.mjs`, 5,183 raw / 2,254 gz) and
// first-decode to 246,339 gz (glue/wasm unchanged). The N6 render options
// (`assertBackgroundColor` canary gate + union/type validators + conditional
// bag tail) then grew the eager graph to 30,407 B raw / 11,202 gz ESM
// (CJS 32,581 — budget raised to 33,000) and first-decode to 246,654 gz. The
// N7 flip added ~71 B CJS (`batchPoolEligible` + the eligibility arm) →
// 30,482 B raw / 11,219 gz ESM (CJS 32,652), first-decode 246,671 gz. The
// review round's fail-closed strip verification (`formatCarriesExif` + the
// pre-pass withhold) then grew it to 30,709 B raw / 11,316 gz ESM (CJS 32,851
// — inside 33,000, ~149 B headroom), first-decode 246,768 gz.
// Dropping
// `-DNDEBUG` costs 5,877 B gz — below these ceilings' resolution, so that flag
// is pinned by build-wasm-script.test.ts instead. Ceilings sit well under the
// embind shapes (glue 28,657 raw / 10,215 gz; first-decode 265,693), so a
// re-added `--bind` trips them.
const GLUE_MAX_BYTES = 14_000;
const GLUE_MAX_GZ = 6_000;
const WASM_MAX_GZ = 300_000;
const FIRST_DECODE_MAX_GZ = 300_000;
// IIFE/CDN artifact ceilings. Measured 2026-12-19: 69,657 raw / 23,551 gz —
// every lazy module INLINED (esbuild IIFE cannot emit chunk files). The
// headroom (~7.7% raw / ~10% gz) catches a module addition or a lost
// minification; the artifact is a single-file CDN drop, so its ceilings are
// deliberately looser than the per-chunk ones. 2026-12-20: raw raised
// 75,000 → 76,000 — the depth-blur chunk inlines into the single-file
// artifact (75,016 raw / 24,861 gz measured; gz unchanged in range). Later
// the same day: 76,000 → 79,000 — the wrapper's depth probe and the rebuilt
// glue inline as well (78,625 raw measured; gz unchanged in range). Later the
// same day: 79,000 → 80,000 — the depth-source wiring in the eager graph plus
// 16-bit row indexing in the inlined depth-blur chunk (79,071 raw measured; gz
// unchanged in range). 2026-12-20 (review pass): gz 26,000 → 27,000 — the
// effectiveDepthPlane/depthPassActive guards and the pre-draw chunk fetch added
// ~94 B gz (79,457 raw / 26,069 gz at the guard change; 79,567 / 26,085 after
// the C++ hardening rebuild grew the inlined glue — node 26.12.1).
const IIFE_MAX_BYTES = 80_000;
const IIFE_MAX_GZ = 27_000;

function chunkFile(prefix: string, ext = '.mjs'): string {
  const file = readdirSync(DIST).find((name) => name.startsWith(`${prefix}-`) && name.endsWith(ext));
  if (!file) {
    throw new Error(`expected a "${prefix}" chunk in dist/ — was it inlined into the entry?`);
  }
  return file;
}

const bytesOf = (file: string): number => readFileSync(`${DIST}/${file}`).byteLength;
const gzOf = (file: string): number => gzipSync(readFileSync(`${DIST}/${file}`), { level: 9 }).length;
const sha256Prefix = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex').slice(0, 12);

// Quote style is minifier-dependent — terser emits `"`, esbuild's minifier
// emits `'` — so nothing below may hard-code one. Building with `minify: true`
// kept all 15 guards green while the static-edge walk found zero edges at all:
// every check here passed vacuously. A bare `import'./x'` is a static edge too
// (side-effect import, no `from`), and matching only `from` hides exactly the
// hoist these guards exist to catch — an injected `import'./worker-*.mjs'`
// sailed through until both forms were covered. `\.m?js` on purpose: an ESM
// chunk emitted as `.js`, or a cross-extension static edge, must not slip past
// the boundary check and byte budget. `matchAll` clones the regex, so sharing
// these is safe.
const DEP = `["']\\.\\/([^"']+\\.m?js)["']`;
const ESM_DEP = new RegExp(`(?:from|import)\\s*${DEP}`, 'g');
const CJS_DEP = new RegExp(`require\\(\\s*${DEP}\\s*\\)`, 'g');
const DYN_DEP = new RegExp(`import\\(\\s*${DEP}\\s*\\)`, 'g');

/**
 * Static text in a chunk-local message file (`src/messages/worker.ts`,
 * `src/messages/livp.ts`, …), extracted from source so the guard covers
 * entries added later. `Messages` is one object literal esbuild cannot
 * tree-shake per property, so chunk-local text reaching the eager graph is a
 * silent size regression — and `messages.test.ts` compares key names, blind to
 * where the text lands. The which-chunk-throws rule makes every non-core
 * message file chunk-local; the leak guard enumerates them all.
 */
function chunkLocalMessageFragments(messageFile: string): string[] {
  const source = readFileSync(fileURLToPath(new URL(`../../src/messages/${messageFile}`, import.meta.url)), 'utf8');
  const literals = [
    ...[...source.matchAll(/'((?:[^'\\\n]|\\.){20,})'/g)].map(([, text]) => text),
    // Template literals: keep only the static pieces around `${...}` holes.
    ...[...source.matchAll(/`([^`\n]{20,})`/g)].flatMap(([, text]) => text.split(/\$\{[^}]*\}/))
  ];
  // The pure-identifier filter excludes backtick-quoted code words inside
  // doc comments (e.g. `unsupported_environment` in livp.ts's JSDoc) — those
  // are not message text, and the error-code string itself lives everywhere
  // in the eager graph by design, so without the filter the guard false-
  // positives on its own documentation.
  return literals
    .map((text) => text.replace(/\\'/g, "'"))
    .filter((text) => text.length >= 20 && !text.includes('\\') && !/^[a-z_]+$/.test(text));
}

/** Files statically reachable from an entry — its chunk graph, dynamic edges excluded. */
function staticGraph(entry: string, depPattern: RegExp): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file) || !existsSync(`${DIST}/${file}`)) {
      continue;
    }
    const source = readFileSync(`${DIST}/${file}`, 'utf8');
    seen.set(file, source);
    for (const [, dep] of source.matchAll(depPattern)) {
      queue.push(dep);
    }
  }
  return seen;
}

const eagerGraph = (): Map<string, string> => staticGraph('index.mjs', ESM_DEP);

describe.skipIf(!isBuilt && !isCI)('bundle boundaries (requires npm run build)', () => {
  // Reads happen inside the tests: vitest runs describe callbacks even when
  // the suite is skipped, so a top-level read would fail a fresh checkout
  // instead of skipping.
  // ESM and CJS are separate tsup passes — check each so one cannot regress
  // while the other stays deferred.
  it.each(DEFERRED_MODULES)('defers $prefix behind a dynamic import', ({ prefix, min }) => {
    const chunk = chunkFile(prefix);
    for (const [file, source] of eagerGraph()) {
      expect(new RegExp(`(?:from|import)\\s*["']\\./${chunk}["']`).test(source), `${file} statically imports ${chunk}`).toBe(false);
    }
    // Reachability = a dynamic reference from SOME file of the eager graph,
    // not necessarily index.mjs itself: esbuild hoists a module into a shared
    // chunk once a lazy module imports it too (the worker wrapper's canvas
    // import did exactly that), which moves the dynamic reference out of the
    // entry. The static-import check above is the invariant; this proves the
    // chunk is still wired to the eager graph at all.
    const referencing = [...eagerGraph()]
      .filter(([, source]) => source.includes(`./${chunk}`))
      .map(([file]) => file);
    expect(referencing, `${chunk} is not reachable from the eager graph`).not.toHaveLength(0);
    const bytes = bytesOf(chunk);
    expect(bytes, `${chunk} is ${bytes} bytes — its code was hoisted into the eager chunk`).toBeGreaterThan(min);
  });

  it('keeps chunk-local error text out of the eagerly loaded graph', () => {
    // Every non-core file under src/messages/ is chunk-local by the
    // which-chunk-throws rule (worker.ts → the worker chunk, livp.ts → the
    // livp-walker chunk). A static import from an eager module would silently
    // ship chunk-local text to every consumer; the leak (~250-300 B for
    // livp.ts) fits inside the remaining eager headroom, so no budget guard
    // trips — this one does. New message files are covered without edits.
    const messagesDir = fileURLToPath(new URL('../../src/messages/', import.meta.url));
    const messageFiles = readdirSync(messagesDir).filter(
      (name) => name.endsWith('.ts') && name !== 'core.ts'
    );
    // Anti-vacuity tripwires calibrated to their purpose: the enumeration
    // must find something, and each file must contribute guardable text —
    // but a legitimate consolidation to one message file must not fail an
    // unrelated guard.
    expect(messageFiles.length, 'no chunk-local message files found to guard').toBeGreaterThan(0);
    const eager = [...eagerGraph().values(), ...staticGraph('index.js', CJS_DEP).values()].join('\n');
    // Charset-independent matching: Terser re-emits non-ASCII raw, but
    // esbuild's minifier escapes it to \uXXXX — comparing source literals
    // verbatim would silently lose detection for every non-ASCII message
    // under an esbuild-minified build (the same vacuous-pass family the DEP
    // regexes were hardened against). Stripping non-ASCII from both sides
    // keeps every message's ASCII prose detectable under either minifier.
    // The eager side ALSO sheds its \uXXXX escapes first — those escapes are
    // ASCII and would survive the strip, splitting the ASCII run (a
    // mid-fragment em-dash: the fragment side drops the character, the eager
    // side keeps the escape). Stripping escapes only widens detection — the
    // safe direction for a leak guard.
    const asciiOnly = (text: string): string => text.replace(/[^\x20-\x7e]/g, '');
    const eagerAscii = asciiOnly(eager.replace(/\\u[0-9a-fA-F]{4}/g, ''));
    for (const file of messageFiles) {
      const fragments = chunkLocalMessageFragments(file);
      expect(fragments.length, `no ${file} message text found to guard`).toBeGreaterThan(0);
      const leaked = fragments.filter((fragment) => {
        const stripped = asciiOnly(fragment);
        // A fragment that is (nearly) all non-ASCII cannot be matched
        // charset-independently — skipped rather than matched vacuously.
        return stripped.length >= 12 && eagerAscii.includes(stripped);
      });
      expect(
        leaked.map((fragment) => `"${fragment.slice(0, 48)}…"`),
        `${file} text reached the eager chunks — the throwing module must stay lazy`
      ).toEqual([]);
    }
  });

  it('keeps the eagerly loaded JS within budget', () => {
    const total = [...eagerGraph().keys()].reduce((bytes, file) => bytes + bytesOf(file), 0);
    expect(
      total,
      `eager JS is ${total} bytes (budget ${EAGER_BUDGET_BYTES}). Every byte here is paid by every ` +
        'consumer before the first decode: prefer a dynamic import (see the three deferred modules) or a ' +
        'shorter message. If the growth is deliberate, raise the budget here and say why in the commit.'
    ).toBeLessThan(EAGER_BUDGET_BYTES);
  });

  it.each(DEFERRED_MODULES)('defers $prefix behind a dynamic import in the CJS build too', ({ prefix, min }) => {
    const chunk = chunkFile(prefix, '.js');
    for (const [file, source] of staticGraph('index.js', CJS_DEP)) {
      expect(
        new RegExp(`require\\("\\./${chunk}"\\)`).test(source),
        `${file} statically requires ${chunk}`
      ).toBe(false);
    }
    // Presence, not exact syntax: esbuild's CJS `import()` helper form is an
    // implementation detail; the require-walk above already proved deferral.
    // Reachability scans the whole CJS eager graph (shared-chunk hoisting can
    // move the dynamic reference out of index.js — see the ESM test's note).
    const cjsReferencing = [...staticGraph('index.js', CJS_DEP)]
      .filter(([, source]) => source.includes(`./${chunk}`))
      .map(([file]) => file);
    expect(cjsReferencing, `${chunk} is not reachable from the CJS eager graph`).not.toHaveLength(0);
    const bytes = bytesOf(chunk);
    expect(bytes, `${chunk} is ${bytes} bytes — its code was hoisted into the eager CJS chunk`).toBeGreaterThan(min);
  });

  it('keeps the eagerly loaded CJS within budget', () => {
    const total = [...staticGraph('index.js', CJS_DEP).keys()].reduce((bytes, f) => bytes + bytesOf(f), 0);
    expect(
      total,
      `eager CJS is ${total} bytes (budget ${EAGER_BUDGET_BYTES}). The CJS pass carries interop helpers ` +
        'and is not byte-reproducible across builds (±30 B), so this is usually the first to trip; prefer a ' +
        'dynamic import or a shorter message. If the growth is deliberate, raise the budget and say why.'
    ).toBeLessThan(EAGER_BUDGET_BYTES);
  });

  it('keeps the lazy chunks from statically sharing code outside the eager graph', () => {
    // The four lazy payloads defer independently; a static edge from one to
    // another (the worker chunk requiring the EXIF injectors) collapses two
    // deferrals into one — the first worker call would download EXIF too.
    // esbuild honours such an edge by hoisting the shared code into a
    // content-hash-named `chunk-*` file that a prefix filter misses (this was
    // a real hole). Robust rule: two lazy chunks may share a file only when
    // the eager entry graph uses it statically too; a file reachable from two
    // distinct lazy chunks but not from the entry is lazy-to-lazy coupling.
    for (const [ext, depPattern] of [
      ['.mjs', ESM_DEP],
      ['.js', CJS_DEP],
    ] as const) {
      const eager = new Set(staticGraph(`index${ext}`, depPattern).keys());
      const graphs = DEFERRED_MODULES.map(({ prefix }) => ({
        prefix,
        files: new Set(staticGraph(chunkFile(prefix, ext), new RegExp(depPattern.source, 'g')).keys()),
      }));
      for (let i = 0; i < graphs.length; i++) {
        for (let j = i + 1; j < graphs.length; j++) {
          // A chunk's own file appears only in its own graph; it reaches
          // another lazy chunk's graph solely through the leak, so no
          // exclusion is needed — one would mask the direct edge.
          const shared = [...graphs[i].files].filter((f) => graphs[j].files.has(f) && !eager.has(f));
          expect(
            shared,
            `${graphs[i].prefix} and ${graphs[j].prefix} (${ext}) statically share code not in the eager graph: ${shared.join(', ')}`
          ).toEqual([]);
        }
      }
    }
  });

  it('publishes every chunk the built files reference', () => {
    // A dangling reference is invisible until a browser 404s on it.
    const missing: string[] = [];
    for (const file of readdirSync(DIST).filter((n) => n.endsWith('.mjs') || n.endsWith('.js'))) {
      const source = readFileSync(`${DIST}/${file}`, 'utf8');
      const refs = [...source.matchAll(ESM_DEP), ...source.matchAll(DYN_DEP), ...source.matchAll(CJS_DEP)];
      for (const [, dep] of refs) {
        if (!existsSync(`${DIST}/${dep}`)) {
          missing.push(`${file} -> ./${dep}`);
        }
      }
    }
    expect(missing, 'dangling chunk references').toEqual([]);
  });

  it('publishes the IIFE/CDN artifact under the pinned guards', () => {
    const file = 'index.iife.js';
    expect(existsSync(`${DIST}/${file}`), `missing ${DIST}/${file} — was the IIFE pass run?`).toBe(true);
    const source = readFileSync(`${DIST}/${file}`, 'utf8');
    // The global name classic <script> consumers bind to.
    expect(source, 'IIFE global missing').toContain('var HeicConverter=');
    // esbuild's IIFE shims `import.meta.url` with a load-time
    // `document.currentScript` capture — no unresolved `import.meta` may
    // survive, or the glue's sibling wasm resolution breaks.
    expect(source.match(/import\.meta/g)).toEqual(null);
    // The CSP story holds for the inlined artifact too: the WASM build's
    // DYNAMIC_EXECUTION=0 guarantee means no eval/new Function anywhere.
    expect(source.match(/[^.\w]eval\s*\(/g)).toEqual(null);
    expect(source.match(/new Function\s*\(/g)).toEqual(null);
    // IIFE cannot split: every lazy module must be INLINED (a `./chunk-*`
    // reference would dangle — no chunk files exist next to the artifact).
    expect(source.match(/["']\.\/chunk-/g)).toEqual(null);
    // Size stamps with headroom (see the constants' comment).
    expect(bytesOf(file), 'IIFE raw').toBeLessThan(IIFE_MAX_BYTES);
    expect(gzOf(file), 'IIFE gz').toBeLessThan(IIFE_MAX_GZ);
    // The package exports stay the module entries — CDN consumers load the
    // raw file, which `files: ["dist"]` ships; the exports map never names it.
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')
    );
    expect(JSON.stringify(pkg.exports['.'])).not.toContain('iife');
    expect(pkg.files).toContain('dist');
  });

  it('ships the WASM that src/wasm/public currently holds', () => {
    // tsup copies the binary verbatim, so a mismatch means `dist/` predates the
    // last `npm run build:wasm` — a stale dist has shipped a wrong decoder past
    // local verification before.
    expect(existsSync(SRC_WASM), `missing ${SRC_WASM}`).toBe(true);
    const published = readFileSync(`${DIST}/heic-decoder.wasm`);
    const source = readFileSync(SRC_WASM);
    // `equals()` is memcmp; `toEqual` on ~800 KB Buffers deep-compares and timed out.
    if (!published.equals(source)) {
      throw new Error(
        `dist/heic-decoder.wasm (${published.length} B, ${sha256Prefix(published)}) differs from ` +
          `src/wasm/public/heic-decoder.wasm (${source.length} B, ${sha256Prefix(source)}) — ` +
          'dist/ is stale, run `npm run build`'
      );
    }
  });

  it('keeps the binary payload within its size ceilings', () => {
    const glue = chunkFile('heic-decoder');
    expect(bytesOf(glue), `glue chunk is ${bytesOf(glue)} raw`).toBeLessThan(GLUE_MAX_BYTES);
    expect(gzOf(glue), `glue chunk is ${gzOf(glue)} gz`).toBeLessThan(GLUE_MAX_GZ);
    expect(gzOf('heic-decoder.wasm'), 'wasm gzipped').toBeLessThan(WASM_MAX_GZ);

    const firstDecode =
      [...eagerGraph().keys()].reduce((n, f) => n + gzOf(f), 0) + gzOf(glue) + gzOf('heic-decoder.wasm');
    expect(
      firstDecode,
      `first-decode payload is ${firstDecode} gz (budget ${FIRST_DECODE_MAX_GZ})`
    ).toBeLessThan(FIRST_DECODE_MAX_GZ);
  });
});
