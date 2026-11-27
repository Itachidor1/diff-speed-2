// diff-speed-2: a fast drop-in for makefun-diff 1.0.0.
//
// How it works, per case:
//  1. The two texts are encoded once to UTF-8 (native TextEncoder) and their
//     line tables — (byte start, byte length) pairs — are scanned with a
//     native indexOf loop. No interning: lines are compared as byte ranges,
//     which is exact for every text without lone surrogates (those take the
//     string fallback, since their UTF-8 encoding is lossy).
//  2. The Myers greedy search runs in hand-written WebAssembly, assembled at
//     load time from wasm/build-wasm.mjs (a tiny WASM binary emitter, no
//     external tools, no shipped binary): the same greedy search as
//     makefun-diff 1.0.0 — furthest-reaching path per diagonal, deletion
//     preferred over insertion on ties, never past either text's end, no edge
//     pruning, every run of equal lines followed — with the full V trace kept
//     as uint16 for an exact backtrack. The search works on the compact
//     diagonal layout, so each step reads two adjacent V cells.
//  3. The patch is built in byte space from the recovered edit script with
//     makefun-diff's exact hunk and header rules, and decoded once.
//
// Everything above is verified against the vendored makefun-diff 1.0.0 on a
// large differential suite (see the README): the answers are byte-identical.

import { buildWasm, LAYOUT } from './wasm/build-wasm.mjs';
import { backtrackRuns, diffPatchFallback, KEEP, DEL, INS } from './fallback.js';

/** The most lines a text may hold on the fast path (also keeps trace x+1 below 0xFFFF). */
const MAX_LINES = 60000;
/** The most bytes a text may hold on the fast path (the TEXT_A/B regions). */
const MAX_TEXT = LAYOUT.TEXT_A_CAP;

/** Lone surrogates: the only code units whose UTF-8 encoding is not injective. */
const SURROGATE_RE = /[\uD800-\uDFFF]/;

const DEBUG = typeof process !== 'undefined' && process.env.DIFF_DEBUG === '1';
/** Last run's phase timings in ms, populated only when DIFF_DEBUG=1. */
export const timings = { encode: 0, scan: 0, myers: 0, backtrack: 0, patch: 0, total: 0 };

let wasm = null;
function ensureWasm() {
  if (wasm !== null) return wasm;
  const mod = new WebAssembly.Module(buildWasm());
  const instance = new WebAssembly.Instance(mod, {});
  wasm = instance.exports;
  return wasm;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A text's lines as 16-byte table entries (len, start, first8lo, first8hi)
 * into its UTF-8 bytes, plus one sentinel entry past the last line: len -1
 * and first8 `sentinelF8`. The WASM search reads the sentinel when a line
 * index runs past the end; its length matches nothing real, and the two
 * texts' sentinels (first8 0 vs 1) never match each other, so the snake
 * stops there without a bounds check.
 */
function scanLines(bytes, sentinelF8) {
  const starts = [0];
  let p = -1;
  while ((p = bytes.indexOf(10, p + 1)) !== -1) starts.push(p + 1);
  const n = starts.length - (bytes.length === starts[starts.length - 1] ? 1 : 0);
  const tab = new Int32Array((n + 1) * 4);
  for (let i = 0; i < n; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : bytes.length;
    tab[i * 4] = end - starts[i];
    tab[i * 4 + 1] = starts[i];
  }
  tab[n * 4] = -1;
  tab[n * 4 + 2] = sentinelF8;
  return { tab, n };
}

/**
 * Build makefun-diff's patch in byte space from the edit script.
 * aBytes/bBytes are the texts' UTF-8 bytes; A/B their line tables;
 * prefix/suffix the trimmed common lines; midRuns the middle region's runs.
 */
function buildPatch(aBytes, bBytes, A, B, prefix, suffix, midRuns) {
  const n = A.n;
  const m = B.n;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const aEndsNL = aBytes.length > 0 && aBytes[aBytes.length - 1] === 10;
  const bEndsNL = bBytes.length > 0 && bBytes[bBytes.length - 1] === 10;

  // The plan, one segment per hunk: its header bytes and its emitted lines
  // as flat triples (op 0/1/2, text 0/1, line index).
  const segments = [];
  const headerBytes = encoder.encode(
    `makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`,
  );
  let total = headerBytes.length;
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    const head = encoder.encode(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    const ops = [];
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) ops.push(0, 0, at);
      for (let i = 0; i < c.dels; i++) ops.push(1, 0, c.o + i);
      for (let i = 0; i < c.ins; i++) ops.push(2, 1, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) ops.push(0, 0, at);
    total += head.length;
    for (let i = 0; i < ops.length; i += 3) {
      const text = ops[i + 1];
      const idx = ops[i + 2];
      const tab = text === 0 ? A.tab : B.tab;
      total += 1 + tab[idx * 4];
      const bare = text === 0 ? idx === n - 1 && !aEndsNL : idx === m - 1 && !bEndsNL;
      if (bare) total += 3; // "\n%\n"
    }
    segments.push({ head, ops });
  }

  const out = new Uint8Array(total);
  let pos = 0;
  out.set(headerBytes, pos);
  pos += headerBytes.length;
  const opByte = [61, 45, 43]; // '=', '-', '+'
  const percent = [10, 37, 10]; // "\n%\n"
  for (const seg of segments) {
    out.set(seg.head, pos);
    pos += seg.head.length;
    const ops = seg.ops;
    for (let i = 0; i < ops.length; i += 3) {
      const op = ops[i];
      const text = ops[i + 1];
      const idx = ops[i + 2];
      const bytes = text === 0 ? aBytes : bBytes;
      const tab = text === 0 ? A.tab : B.tab;
      const start = tab[idx * 4 + 1];
      const len = tab[idx * 4];
      out[pos++] = opByte[op];
      out.set(bytes.subarray(start, start + len), pos);
      pos += len;
      const bare =
        text === 0 ? idx === n - 1 && !aEndsNL : idx === m - 1 && !bEndsNL;
      if (bare) {
        out[pos++] = percent[0];
        out[pos++] = percent[1];
        out[pos++] = percent[2];
      }
    }
  }
  return decoder.decode(out);
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  const t0 = DEBUG ? performance.now() : 0;
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const { old, new: neu } = input;
  if (SURROGATE_RE.test(old) || SURROGATE_RE.test(neu)) return diffPatchFallback(input);
  const { memory, myers, prep } = ensureWasm();
  const t1 = DEBUG ? performance.now() : 0;
  const aBytes = encoder.encode(old);
  const bBytes = encoder.encode(neu);
  if (aBytes.length > MAX_TEXT || bBytes.length > MAX_TEXT) return diffPatchFallback(input);
  const A = scanLines(aBytes, 0);
  const B = scanLines(bBytes, 1);
  if (A.n > MAX_LINES || B.n > MAX_LINES) return diffPatchFallback(input);
  const t2 = DEBUG ? performance.now() : 0;
  // Copy the texts and line tables into the WASM memory (fresh views: the
  // memory may have grown since the last call), then fill each table's
  // first8 slots.
  let mem = memory.buffer;
  new Uint8Array(mem).set(aBytes, LAYOUT.TEXT_A);
  new Uint8Array(mem).set(bBytes, LAYOUT.TEXT_B);
  new Int32Array(mem).set(A.tab, LAYOUT.TAB_A / 4);
  new Int32Array(mem).set(B.tab, LAYOUT.TAB_B / 4);
  prep(LAYOUT.TEXT_A, LAYOUT.TAB_A, A.n);
  prep(LAYOUT.TEXT_B, LAYOUT.TAB_B, B.n);
  const D = myers(
    LAYOUT.TEXT_A,
    LAYOUT.TEXT_B,
    LAYOUT.TAB_A,
    LAYOUT.TAB_B,
    A.n,
    B.n,
    LAYOUT.V_A,
    LAYOUT.V_B,
    LAYOUT.TRACE,
    LAYOUT.TRACE_CAP_D_INIT,
    LAYOUT.OUT,
  );
  if (D < 0) return diffPatchFallback(input);
  const t3 = DEBUG ? performance.now() : 0;
  mem = memory.buffer; // re-fetch: myers may have grown the memory
  const out = new Int32Array(mem, LAYOUT.OUT, 3);
  const prefix = out[0];
  const suffix = out[1];
  const finalK = out[2];
  const N = A.n - prefix - suffix;
  const M = B.n - prefix - suffix;
  const trace = new Uint16Array(mem, LAYOUT.TRACE, (D * (D + 1)) / 2);
  const v = (dd, kk) => {
    if (kk < -dd || kk > dd) return -2;
    const val = trace[(dd * (dd + 1)) / 2 + (kk + dd) / 2];
    return val === 0xffff ? -2 : val - 1;
  };
  const midRuns = backtrackRuns(v, D, finalK, N, M);
  const t4 = DEBUG ? performance.now() : 0;
  const answer = buildPatch(aBytes, bBytes, A, B, prefix, suffix, midRuns);
  if (DEBUG) {
    const t5 = performance.now();
    timings.encode = t1 - t0;
    timings.scan = t2 - t1;
    timings.myers = t3 - t2;
    timings.backtrack = t4 - t3;
    timings.patch = t5 - t4;
    timings.total = t5 - t0;
  }
  return answer;
}

// Load-time warm-up: run one small synthetic diff so V8 compiles the
// WASM core (Liftoff -> TurboFan tier-up) and JITs the JS phases before
// the real cases. A 500-line diff costs ~5 ms here and saves ~70 ms on
// the first real case, which would otherwise run interpreted/Liftoff.
// Deterministic fixed input; its result is discarded.
{
  const oldLines = Array.from({ length: 500 }, (_, i) => `line ${i} abcdefghijklmnop`);
  const newLines = oldLines.slice();
  for (let i = 0; i < 125; i++) newLines[i * 3] = `changed ${i} xyzwxyz`;
  run({ old: oldLines.join('\n') + '\n', new: newLines.join('\n') + '\n' });
  timings.encode = timings.scan = timings.myers = timings.backtrack = timings.patch = timings.total = 0;
}
