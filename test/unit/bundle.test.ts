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

// 3_350 (from 33_500): the entry is now a pure facade — every implementation
// module (convert, inspect, livp, decode, the real WASM wrapper) sits behind a
// dynamic import, so the eager graph is only the exported wrapper functions,
// the lazy LibheifDecoder facade, constants, and the error class. Measured
// 2026-12-21 pre-Portrait: ESM 2,357 B raw / 1,064 gz, CJS 2,607 B raw /
// 1,055 gz; after Portrait depth (`decodeHeicDepth` facade method + types,
// no eager implementation): ESM 2,282 B raw / 877 gz, CJS 2,419 B / 878 gz —
// roughly 10× smaller than the pre-refactor 31,220/33,276 B raw and
// 11,470/11,505 gz (raw budget ≤ 3,350 ≈ 10.8×; gzip budget 1,200 ≈ 9.6× on
// the pre-matte measurement below). `EAGER_GZ_BUDGET_BYTES` pins the gzip
// axis too; the raw budget alone would let a whitespace-friendly refactor
// hide a gzip regression.
// History (recorded before the facade refactor): 33_000 (render options + strip
// withhold), 32_000 (Live Photo wrappers), 31_500 (EXIF editing),
// 28_500 (decodeAll hardening), 27_500 (decodeHeicAll), 25_500 (decodeHeic),
// 24_500 (maxBytes), 23_500 (native-chunk fallback). Those modules moved into
// lazy chunks without changing their public contracts.
const EAGER_BUDGET_BYTES = 3_350;
// Measured pre-refactor eager gzip: ESM 11,470 B, CJS 11,505 B. After adding
// the lazy `decodeHeicMatte`, `LibheifDecoder.decodeMatte`, and
// `createPortraitPreview` facade wrappers (measured 2026-12-30: ESM 1,169 B,
// CJS 1,140 B), 1,200 leaves ~31 B headroom while staying ~9.6× smaller than
// the pre-refactor eager baseline.
const EAGER_GZ_BUDGET_BYTES = 1_200;
// A hoisted implementation leaves a re-export stub on the dynamic edge, so the
// `import()` check alone passes.
const DEFERRED_CHUNK_MIN_BYTES = 1_000;
// Prefix → floor. The native Strategy is ~1.6 KB raw; a hoist stub is <200 B.
const DEFERRED_MODULES: Array<{ prefix: string; min: number }> = [
  // Entry-level orchestration modules (fetched on first call to their API).
  { prefix: 'convert', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'inspect', min: 600 },
  { prefix: 'livp', min: 250 },
  { prefix: 'decode', min: 220 },
  { prefix: 'wrapper', min: 120 },
  // Feature modules (fetched only when that feature is used).
  { prefix: 'worker', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'exif', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'heic-decoder', min: DEFERRED_CHUNK_MIN_BYTES },
  { prefix: 'native', min: 600 },
  // The container walker is ~3.9 KB raw; the floor still catches a hoist stub.
  { prefix: 'inspect-walker', min: DEFERRED_CHUNK_MIN_BYTES },
  // The Live Photo walker is a ZIP+MOV parser (~4 KB raw); the floor catches
  // a hoist stub.
  { prefix: 'livp-walker', min: DEFERRED_CHUNK_MIN_BYTES },
  // The budget search is tiny (~270 B raw) — a floor above the sub-200 B
  // hoist-stub size, below the real chunk, with room for the ±30 B build jitter.
  { prefix: 'encode-budget', min: 220 },
  // The Portrait depth-blur renderer (~4.6 KB raw) is fetched only when
  // `portrait` is requested.
  { prefix: 'portrait', min: DEFERRED_CHUNK_MIN_BYTES },
  // The optional WebGL Vogel-disc bokeh renderer and interactive preview
  // session (~10 KB raw) stay out of both the eager and first-decode graphs.
  { prefix: 'portrait-webgl', min: DEFERRED_CHUNK_MIN_BYTES },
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
// First-decode payload (eager facade + static closure of convert-* + glue +
// WASM, gzipped). The pre-Portrait baseline was 246,768 gz measured on node
// 26.12.1; Portrait depth + auxiliary matte extraction grew it by an accepted
// 12,786 gz to 259,554 (measured on node 26.15.1): 7,830 gz from the initial
// DepthResult release plus 4,956 gz from the auxiliary matte ABI (+4,064 gz
// WASM, +24 gz glue, and +868 gz in the lazy JS closure for matte/focus/source/
// bokeh validation and orchestration). Both `portrait-*` and `portrait-webgl-*`
// are asserted absent from the first-decode file set below. The 3,000 gz
// allowance above the local measurement covers node/zlib-version drift.
const PRE_PORTRAIT_FIRST_DECODE_GZ = 246_768;
const ACCEPTED_PORTRAIT_FIRST_DECODE_GROWTH_GZ = 12_786;
const NODE_ZLIB_DRIFT_ALLOWANCE_GZ = 3_000;
const FIRST_DECODE_MAX_GZ =
  PRE_PORTRAIT_FIRST_DECODE_GZ +
  ACCEPTED_PORTRAIT_FIRST_DECODE_GROWTH_GZ +
  NODE_ZLIB_DRIFT_ALLOWANCE_GZ; // 262,554
// IIFE/CDN artifact ceilings. Measured 2026-12-30 after Portrait matte, focus,
// unblurred source, and WebGL Vogel-disc preview support: 102,635 raw /
// 33,300 gz — every lazy module INLINED. Headroom (~5% raw / ~8% gz) catches
// accidental bloat or lost minification.
const IIFE_MAX_BYTES = 108_000;
const IIFE_MAX_GZ = 36_000;

function chunkFile(prefix: string, ext = '.mjs'): string {
  // tsup chunk names are `<prefix>-<8-char hash><ext>`; pin the hash shape so
  // `inspect` cannot match `inspect-walker-*` and `livp` cannot match `livp-walker-*`.
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[A-Za-z0-9]{8}\\${ext}$`);
  const file = readdirSync(DIST).find((name) => pattern.test(name));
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
// Static + dynamic edges for reachability from the entry. Deferral still
// requires the feature chunk itself to be reached by a dynamic import only.
const ESM_REACH_DEP = new RegExp(`(?:from|import)\\s*${DEP}|import\\(\\s*${DEP}\\s*\\)`, 'g');
const CJS_REACH_DEP = new RegExp(`require\\(\\s*${DEP}\\s*\\)|import\\(\\s*${DEP}\\s*\\)`, 'g');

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

/** Files reachable from an entry along the given edge pattern. */
function reachableGraph(entry: string, depPattern: RegExp): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file) || !existsSync(`${DIST}/${file}`)) {
      continue;
    }
    const source = readFileSync(`${DIST}/${file}`, 'utf8');
    seen.set(file, source);
    for (const match of source.matchAll(depPattern)) {
      // Combined static+dynamic patterns have one capture group per alternative;
      // single-pattern callers have exactly one. Push whichever matched.
      for (const dep of match.slice(1)) {
        if (dep) queue.push(dep);
      }
    }
  }
  return seen;
}

/** Files statically reachable from an entry — its chunk graph, dynamic edges excluded. */
function staticGraph(entry: string, depPattern: RegExp): Map<string, string> {
  return reachableGraph(entry, depPattern);
}

const eagerGraph = (): Map<string, string> => staticGraph('index.mjs', ESM_DEP);
const dynamicDependency = (file: string): RegExp =>
  new RegExp(`import\\(\\s*["']\\./${file}["']\\s*\\)`);

describe('eager constants pinning', () => {
  it('keeps the inlined entry constants equal to the src/types.ts exports', async () => {
    const entry = await import('../../src/index');
    const types = await import('../../src/types');
    expect(entry.SUPPORTED_FORMATS).toEqual(types.SUPPORTED_FORMATS);
    expect(entry.DEFAULT_QUALITY).toBe(types.DEFAULT_QUALITY);
  });
});

describe.skipIf(!isBuilt && !isCI)('bundle boundaries (requires npm run build)', () => {
  // Reads happen inside the tests: vitest runs describe callbacks even when
  // the suite is skipped, so a top-level read would fail a fresh checkout
  // instead of skipping.
  // ESM and CJS are separate tsup passes — check each so one cannot regress
  // while the other stays deferred.
  it.each(DEFERRED_MODULES)('defers $prefix behind a dynamic import', ({ prefix, min }) => {
    const chunk = chunkFile(prefix);
    const reachable = reachableGraph('index.mjs', ESM_REACH_DEP);
    // The feature chunk must never appear on a STATIC edge from any reachable
    // chunk (eager or lazy): a static edge would load it whenever its importer
    // loads — e.g. convert statically importing the worker would make every
    // conversion download the worker transport.
    for (const [file, source] of reachable) {
      expect(
        new RegExp(`(?:from|import)\\s*["']\\./${chunk}["']`).test(source),
        `${file} statically imports ${chunk}`
      ).toBe(false);
    }
    // Reachability = a dynamic import from SOME chunk reachable from the entry
    // (feature chunks now hang off convert/inspect/livp/wrapper lazy modules
    // rather than index.mjs directly). This proves the chunk is still wired in.
    const referencing = [...reachable]
      .filter(([, source]) => dynamicDependency(chunk).test(source))
      .map(([file]) => file);
    expect(referencing, `${chunk} is not dynamically reachable from the entry`).not.toHaveLength(0);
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
    const files = [...eagerGraph().keys()];
    const total = files.reduce((bytes, file) => bytes + bytesOf(file), 0);
    expect(
      total,
      `eager JS is ${total} bytes (budget ${EAGER_BUDGET_BYTES}). Every byte here is paid by every ` +
        'consumer before the first call: prefer a dynamic import or a shorter message. If the growth ' +
        'is deliberate, raise the budget here and say why in the commit.'
    ).toBeLessThan(EAGER_BUDGET_BYTES);
    const totalGz = files.reduce((bytes, file) => bytes + gzOf(file), 0);
    expect(
      totalGz,
      `eager gzip is ${totalGz} bytes (budget ${EAGER_GZ_BUDGET_BYTES}) — keep the wire size 10× under ` +
        'the pre-refactor 11.5 KB baseline.'
    ).toBeLessThan(EAGER_GZ_BUDGET_BYTES);
  });

  it.each(DEFERRED_MODULES)('defers $prefix behind a dynamic import in the CJS build too', ({ prefix, min }) => {
    const chunk = chunkFile(prefix, '.js');
    const reachable = reachableGraph('index.js', CJS_REACH_DEP);
    for (const [file, source] of reachable) {
      const staticEdge = new RegExp(`require\\(\\s*["']\\./${chunk}["']\\s*\\)`);
      expect(staticEdge.test(source), `${file} statically requires ${chunk}`).toBe(false);
    }
    // Presence, not exact syntax: esbuild's CJS `import()` helper form is an
    // implementation detail; the require-walk above already proved deferral.
    const cjsReferencing = [...reachable]
      .filter(([, source]) => dynamicDependency(chunk).test(source))
      .map(([file]) => file);
    expect(cjsReferencing, `${chunk} is not dynamically reachable from the CJS entry`).not.toHaveLength(0);
    const bytes = bytesOf(chunk);
    expect(bytes, `${chunk} is ${bytes} bytes — its code was hoisted into the eager CJS chunk`).toBeGreaterThan(min);
  });

  it('keeps the eagerly loaded CJS within budget', () => {
    const files = [...staticGraph('index.js', CJS_DEP).keys()];
    const total = files.reduce((bytes, f) => bytes + bytesOf(f), 0);
    expect(
      total,
      `eager CJS is ${total} bytes (budget ${EAGER_BUDGET_BYTES}). The CJS pass carries interop helpers ` +
        'and is not byte-reproducible across builds (±30 B), so this is usually the first to trip; prefer a ' +
        'dynamic import or a shorter message. If the growth is deliberate, raise the budget and say why.'
    ).toBeLessThan(EAGER_BUDGET_BYTES);
    const totalGz = files.reduce((bytes, f) => bytes + gzOf(f), 0);
    expect(totalGz, `eager CJS gzip is ${totalGz} bytes (budget ${EAGER_GZ_BUDGET_BYTES})`).toBeLessThan(
      EAGER_GZ_BUDGET_BYTES
    );
  });

  it('keeps every deferred feature chunk independent of the other feature chunks', () => {
    // Lazy feature chunks now share the common runtime chunks (messages,
    // validation, canvas, batch) — those load together anyway. What must not
    // happen is one feature chunk STATICALLY pulling another feature chunk:
    // e.g. worker statically importing exif would make the first worker call
    // download EXIF too. Each feature chunk may only reach another feature
    // chunk through a dynamic import (already asserted to exist above).
    for (const [ext, depPattern] of [
      ['.mjs', ESM_DEP],
      ['.js', CJS_DEP],
    ] as const) {
      const graphs = DEFERRED_MODULES.map(({ prefix }) => {
        const chunk = chunkFile(prefix, ext);
        return {
          prefix,
          chunk,
          files: new Set(staticGraph(chunk, new RegExp(depPattern.source, 'g')).keys()),
        };
      });
      for (let i = 0; i < graphs.length; i++) {
        for (let j = 0; j < graphs.length; j++) {
          if (i === j) continue;
          expect(
            graphs[i].files.has(graphs[j].chunk),
            `${graphs[i].prefix} (${ext}) statically pulls ${graphs[j].prefix} (${graphs[j].chunk})`
          ).toBe(false);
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

    // The first libheif conversion loads the eager facade, the static closure
    // of the lazy conversion module (shared runtime chunks), the glue chunk,
    // and the WASM binary. The native strategy chunk is a dynamic extra only
    // when native-first tries and falls back, so it is not part of this floor.
    const convertRuntime = staticGraph(chunkFile('convert'), ESM_DEP);
    const firstDecodeFiles = new Set([...eagerGraph().keys(), ...convertRuntime.keys()]);
    expect(
      firstDecodeFiles.has(chunkFile('portrait')),
      'the Portrait renderer must stay out of the default first-decode closure'
    ).toBe(false);
    expect(
      firstDecodeFiles.has(chunkFile('portrait-webgl')),
      'the WebGL Portrait bokeh renderer must stay out of the default first-decode closure'
    ).toBe(false);
    // Shared portrait optics lives in an anonymous `chunk-*` module (both
    // renderers import it), so guard it by its exported binding rather than a
    // prefix: moving the model onto the convert static graph fails here.
    const opticsChunk = readdirSync(DIST).find(
      (name) =>
        name.endsWith('.mjs') &&
        /export\{[^}]*resolvePortraitOptics/.test(readFileSync(`${DIST}/${name}`, 'utf8'))
    );
    expect(opticsChunk, 'expected a shared portrait-optics chunk in dist/').toBeTruthy();
    const firstDecodeOptics = [...firstDecodeFiles].filter((file) =>
      readFileSync(`${DIST}/${file}`, 'utf8').includes('resolvePortraitOptics')
    );
    expect(
      firstDecodeOptics,
      'the shared portrait-optics chunk must stay out of the default first-decode closure'
    ).toEqual([]);
    // Shared validation modules consult only the pure EXIF predicates; the
    // conversion-only edit plan (planExif/resolveExifEdits) must stay out of
    // the raw-decode and worker validation closures.
    for (const relativePath of ['validate.ts', 'strategy.ts', 'render/canvas.ts']) {
      const source = readFileSync(
        fileURLToPath(new URL(`../../src/${relativePath}`, import.meta.url)),
        'utf8'
      );
      expect(
        source,
        `${relativePath} imports exif-policy; use exif-rules for shared predicates`
      ).not.toMatch(/from\s+['"](?:\.\/|\.\.\/)exif-policy['"]/);
    }
    for (const entryChunk of [chunkFile('decode'), chunkFile('worker')]) {
      for (const file of staticGraph(entryChunk, ESM_DEP).keys()) {
        const source = readFileSync(`${DIST}/${file}`, 'utf8');
        expect(source, `${file} carries EXIF edit-plan code`).not.toMatch(/failClosed|planExif/);
      }
    }
    const firstDecode =
      [...firstDecodeFiles].reduce((n, f) => n + gzOf(f), 0) + gzOf(glue) + gzOf('heic-decoder.wasm');
    expect(
      firstDecode,
      `first-decode payload is ${firstDecode} gz (budget ${FIRST_DECODE_MAX_GZ}: ` +
        `${PRE_PORTRAIT_FIRST_DECODE_GZ} pre-Portrait baseline + ` +
        `${ACCEPTED_PORTRAIT_FIRST_DECODE_GROWTH_GZ} accepted growth + ` +
        `${NODE_ZLIB_DRIFT_ALLOWANCE_GZ} zlib drift)`
    ).toBeLessThan(FIRST_DECODE_MAX_GZ);
  });
});
