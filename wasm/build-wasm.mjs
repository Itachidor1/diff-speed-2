// Hand-written WebAssembly for the Myers core of diff-speed-2.
//
// This file assembles, at load time, a tiny WASM module (no shipped binary)
// with one exported function, `myers`, plus the module's linear memory. The
// module implements exactly makefun-diff 1.0.0's greedy search (see the
// header of the kit's vendor/makefun-diff/index.js): furthest-reaching path
// per diagonal, deletion preferred on ties, no edge pruning, every equal run
// followed. The search runs on line tables (start/length pairs into the two
// texts' UTF-8 bytes) that the caller copies into the memory.
//
// Memory layout (all offsets in bytes; the caller in solve.js uses these):
//   TEXT_A  0            cap 8 MiB     old text's UTF-8 bytes
//   TEXT_B  8 MiB        cap 8 MiB     new text's UTF-8 bytes
//   TAB_A   16 MiB       cap 1 MiB     old line table: 16-byte entries
//                                   (len i32, start i32, first8 i64)
//   TAB_B   17 MiB       cap 1 MiB     new line table
//   V_A     18 MiB       cap 2 MiB     V row A (compact diagonals, i32)
//   V_B     20 MiB       cap 2 MiB     V row B
//   OUT     22 MiB       16 bytes      [prefix, suffix, finalK] i32s
//   TRACE   22 MiB+4 KiB grows         uint16 V trace, row d at d*(d+1)/2
//
// The trace stores x+1 per diagonal (0 means x = -1) and 0xFFFF for "no
// path". Row d holds d+1 entries, so rows 0..C need (C+1)*(C+2)/2 entries.
// The initial memory covers C = 8192; myers grows the memory (doubling C,
// up to 16384) when the search outruns it, and returns -1 past that.

export const LAYOUT = Object.freeze({
  TEXT_A: 0,
  TEXT_A_CAP: 8 * 1024 * 1024,
  TEXT_B: 8 * 1024 * 1024,
  TEXT_B_CAP: 8 * 1024 * 1024,
  TAB_A: 16 * 1024 * 1024,
  TAB_A_CAP: 1024 * 1024,
  TAB_B: 17 * 1024 * 1024,
  TAB_B_CAP: 1024 * 1024,
  V_A: 18 * 1024 * 1024,
  V_B: 20 * 1024 * 1024,
  V_CAP: 2 * 1024 * 1024,
  OUT: 22 * 1024 * 1024,
  TRACE: 22 * 1024 * 1024 + 4096,
  TRACE_CAP_D_INIT: 8192,
  TRACE_CAP_D_MAX: 16384,
});

// ---------------------------------------------------------------------------
// Minimal WASM binary emitter.

const I32 = 0x7f;

class Buf {
  constructor() {
    this.b = [];
  }
  u8(v) {
    this.b.push(v & 0xff);
    return this;
  }
  raw(arr) {
    for (const v of arr) this.b.push(v & 0xff);
    return this;
  }
  u32(v) {
    // unsigned LEB128
    do {
      let x = v & 0x7f;
      v >>>= 7;
      if (v !== 0) x |= 0x80;
      this.b.push(x);
    } while (v !== 0);
    return this;
  }
  s32(v) {
    // signed LEB128
    for (;;) {
      let x = v & 0x7f;
      v >>= 7;
      const sign = x & 0x40;
      if ((v === 0 && !sign) || (v === -1 && sign)) {
        this.b.push(x);
        return this;
      }
      this.b.push(x | 0x80);
    }
  }
  bytes() {
    return new Uint8Array(this.b);
  }
}

// A function body under construction: raw instruction bytes plus a local list.
class Fn {
  constructor() {
    this.b = new Buf();
    this.locals = []; // array of valtypes, one per local (params excluded)
  }
  local(t = I32) {
    this.locals.push(t);
    return this.locals.length - 1; // index among locals (params come first)
  }
  op(c) {
    this.b.u8(c);
    return this;
  }
  u8(v) {
    this.b.u8(v);
    return this;
  }
  u32(v) {
    this.b.u32(v);
    return this;
  }
  s32(v) {
    this.b.s32(v);
    return this;
  }
  // -- structured control --
  block() {
    return this.op(0x02).op(0x40);
  }
  loop() {
    return this.op(0x03).op(0x40);
  }
  if_() {
    return this.op(0x04).op(0x40);
  }
  else_() {
    return this.op(0x05);
  }
  end() {
    return this.op(0x0b);
  }
  br(d) {
    return this.op(0x0c).u32(d);
  }
  brIf(d) {
    return this.op(0x0d).u32(d);
  }
  ret() {
    return this.op(0x0f);
  }
  call(i) {
    return this.op(0x10).u32(i);
  }
  drop() {
    return this.op(0x1a);
  }
  select() {
    return this.op(0x1b);
  }
  // -- locals --
  get(i) {
    return this.op(0x20).u32(i);
  }
  set(i) {
    return this.op(0x21).u32(i);
  }
  // -- constants --
  i32(v) {
    return this.op(0x41).s32(v);
  }
  i64(v) {
    return this.op(0x42).s64(v);
  }
  s64(v) {
    this.b.s32(v);
    return this;
  }
  // -- memory --
  memSize() {
    return this.op(0x3f).u8(0);
  }
  memGrow() {
    return this.op(0x40).u8(0);
  }
  load(op, align, off = 0) {
    return this.op(op).u32(align).u32(off);
  }
  store(op, align, off = 0) {
    return this.op(op).u32(align).u32(off);
  }
  i32load() {
    return this.load(0x28, 2);
  }
  i64load() {
    return this.load(0x29, 3);
  }
  i32load8u() {
    return this.load(0x2d, 0);
  }
  i32store() {
    return this.store(0x36, 2);
  }
  i32store16() {
    return this.store(0x3b, 1);
  }
  i64store() {
    return this.store(0x37, 3);
  }
  // -- integer ops --
  eqz() {
    return this.op(0x45);
  }
  i32eq() {
    return this.op(0x46);
  }
  i32ne() {
    return this.op(0x47);
  }
  i32ltS() {
    return this.op(0x48);
  }
  i32geS() {
    return this.op(0x4e);
  }
  i32gtS() {
    return this.op(0x4a);
  }
  i32leS() {
    return this.op(0x4c);
  }
  i64ne() {
    return this.op(0x52);
  }
  i64sub() {
    return this.op(0x7d);
  }
  i64and() {
    return this.op(0x83);
  }
  i64shl() {
    return this.op(0x86);
  }
  i64extendU() {
    return this.op(0xad);
  }
  i32add() {
    return this.op(0x6a);
  }
  i32sub() {
    return this.op(0x6b);
  }
  i32mul() {
    return this.op(0x6c);
  }
  i32and() {
    return this.op(0x71);
  }
  i32or() {
    return this.op(0x72);
  }
  i32shl() {
    return this.op(0x74);
  }
  i32shrU() {
    return this.op(0x76);
  }
  // Emit the finished body: locals vector + code + end.
  body() {
    const out = new Buf();
    out.u32(this.locals.length);
    for (const t of this.locals) {
      out.u32(1).u8(t);
    }
    out.raw(this.b.b);
    out.u8(0x0b);
    return out.bytes();
  }
}

// -- section helpers --
function section(id, payload) {
  const s = new Buf();
  s.u8(id).u32(payload.length).raw(payload);
  return s.bytes();
}
function vec(items) {
  const s = new Buf();
  s.u32(items.length);
  for (const it of items) s.raw(it);
  return s.bytes();
}
function name(str) {
  const b = new TextEncoder().encode(str);
  const s = new Buf();
  s.u32(b.length).raw(b);
  return s.bytes();
}

// ---------------------------------------------------------------------------
// $lineEq(aT, bT, aS, aL, bS, bL) -> 1 when the two lines are byte-equal.
// Params: 0 aT, 1 bT, 2 aS, 3 aL, 4 bS, 5 bL. Local: 6 i (0-based in Fn, so
// local index 0 here means the first declared local, addressed as param
// count + 0 by the emitter user; Fn.local() returns the local's own index,
// and callers add the param count).

function buildLineEq() {
  const P = 6; // param count
  const f = new Fn();
  const i = P + f.local();
  // if (aL != bL) return 0;
  f.get(3).get(5).i32ne().if_().i32(0).ret().end();
  // i = 0
  f.i32(0).set(i);
  // 8-byte chunks
  f.block().loop();
  f.get(i).i32(8).i32add().get(3).i32gtS().brIf(1);
  f.get(0).get(2).i32add().get(i).i32add().i64load();
  f.get(1).get(4).i32add().get(i).i32add().i64load();
  f.i64ne().if_().i32(0).ret().end();
  f.get(i).i32(8).i32add().set(i);
  f.br(0);
  f.end().end();
  // tail bytes
  f.block().loop();
  f.get(i).get(3).i32geS().brIf(1);
  f.get(0).get(2).i32add().get(i).i32add().i32load8u();
  f.get(1).get(4).i32add().get(i).i32add().i32load8u();
  f.i32ne().if_().i32(0).ret().end();
  f.get(i).i32(1).i32add().set(i);
  f.br(0);
  f.end().end();
  f.i32(1);
  return f.body();
}

// ---------------------------------------------------------------------------
// $snake(aT, bT, aTab, bTab, prefix, N, M, x, y) -> new x after following the
// run of equal lines from (x, y). y follows as x - k, so only x is returned.
// Params: 0 aT, 1 bT, 2 aTab, 3 bTab, 4 prefix, 5 N, 6 M, 7 x, 8 y.
// Locals: aIdx, bIdx.
function buildSnake() {
  const P = 9;
  const f = new Fn();
  const aIdx = P + f.local();
  const bIdx = P + f.local();
  f.block().loop();
  // if (x + 1 >= N || y + 1 >= M) break;
  f.get(7).i32(1).i32add().get(5).i32geS().brIf(1);
  f.get(8).i32(1).i32add().get(6).i32geS().brIf(1);
  // aIdx = prefix + x + 1; bIdx = prefix + y + 1
  f.get(4).get(7).i32add().i32(1).i32add().set(aIdx);
  f.get(4).get(8).i32add().i32(1).i32add().set(bIdx);
  // lineEq(aT, bT, tabA[aIdx], tabB[bIdx]) — table entries are 16 bytes:
  // (len, start, first8); len at +0, start at +4.
  f.get(0).get(1);
  f.get(2).get(aIdx).i32(4).i32shl().i32add().i32(4).i32add().i32load();
  f.get(2).get(aIdx).i32(4).i32shl().i32add().i32load();
  f.get(3).get(bIdx).i32(4).i32shl().i32add().i32(4).i32add().i32load();
  f.get(3).get(bIdx).i32(4).i32shl().i32add().i32load();
  f.call(0);
  f.eqz();
  f.brIf(1);
  f.get(7).i32(1).i32add().set(7);
  f.get(8).i32(1).i32add().set(8);
  f.br(0);
  f.end().end();
  f.get(7);
  return f.body();
}

// ---------------------------------------------------------------------------
// $prep(text, tab, n): fill each line-table entry's first8 slot with the
// line's first min(len, 8) bytes, zero-padded. Table entries are 16 bytes:
// (len i32, start i32, first8 i64). A first8 match with equal lengths is an
// exact line match when len <= 8, and a filter otherwise.
// Params: 0 text, 1 tab, 2 n. Locals: i, start, len (i32), f8 (i64).
function buildPrep() {
  const P = 3;
  const f = new Fn();
  const i = P + f.local();
  const start = P + f.local();
  const len = P + f.local();
  const f8 = P + f.local(0x7e);
  f.i32(0).set(i);
  f.block().loop();
  f.get(i).get(2).i32geS().brIf(1);
  // start = tab[i*16+4]; len = tab[i*16]
  f.get(1).get(i).i32(4).i32shl().i32add().i32(4).i32add().i32load().set(start);
  f.get(1).get(i).i32(4).i32shl().i32add().i32load().set(len);
  // f8 = i64.load(text + start)
  f.get(0).get(start).i32add().i64load().set(f8);
  // if (len < 8) f8 &= (1 << (len*8)) - 1
  f.get(len).i32(8).i32ltS().if_();
  f.get(f8);
  f.i64(1);
  f.get(len).i32(3).i32shl().i64extendU();
  f.i64shl();
  f.i64(1);
  f.i64sub();
  f.i64and();
  f.set(f8);
  f.end();
  // i64.store(tab + i*16 + 8, f8)
  f.get(1).get(i).i32(4).i32shl().i32add().i32(8).i32add().get(f8).i64store();
  f.get(i).i32(1).i32add().set(i);
  f.br(0);
  f.end().end();
  return f.body();
}

// ---------------------------------------------------------------------------
// $myers(aT, bT, aTab, bTab, n, m, vA, vB, trace, capD, out) -> D, or -1 when
// the search would outgrow the trace (caller falls back) or cannot finish.
// Params: 0 aT, 1 bT, 2 aTab, 3 bTab, 4 n, 5 m, 6 vA, 7 vB, 8 trace,
//         9 capD, 10 out.
// V rows use the compact layout: row d holds d+1 entries at slots 1..d+1 of
// its array (slot j+1 is compact j), with slots 0 and d+2 kept at -2.
// The trace holds row d at d*(d+1)/2 as uint16s of x+1 (0xFFFF = no path).
function buildMyers() {
  const P = 11;
  const f = new Fn();
  const prefix = P + f.local();
  const suffix = P + f.local();
  const N = P + f.local();
  const M = P + f.local();
  const d = P + f.local();
  const j = P + f.local();
  const k = P + f.local();
  const x = P + f.local();
  const y = P + f.local();
  const del = P + f.local();
  const ins = P + f.local();
  const byDel = P + f.local();
  const byIns = P + f.local();
  const canDel = P + f.local();
  const canIns = P + f.local();
  const rowStart = P + f.local();
  const aIdx = P + f.local();
  const bIdx = P + f.local();
  const lenA = P + f.local();
  const lenB = P + f.local();
  const pPrev = P + f.local();
  const pCur = P + f.local();
  const pTrace = P + f.local();
  const pEnd = P + f.local();
  const sentinel = P + f.local();
  const base = P + f.local();
  const tmp = P + f.local();
  const newCap = P + f.local();
  const needEnd = P + f.local();
  const have = P + f.local();

  const lineEqAt = (tabA, tabB, ia, ib) => {
    // pushes lineEq(aT, bT, tabA[ia], tabB[ib]) — leaves 1/0 on the stack.
    // Table entries are 16 bytes: (len, start, first8); len at +0, start at +4.
    f.get(0).get(1);
    f.get(tabA).get(ia).i32(4).i32shl().i32add().i32(4).i32add().i32load();
    f.get(tabA).get(ia).i32(4).i32shl().i32add().i32load();
    f.get(tabB).get(ib).i32(4).i32shl().i32add().i32(4).i32add().i32load();
    f.get(tabB).get(ib).i32(4).i32shl().i32add().i32load();
    f.call(0);
  };

  // ---- common prefix ----
  f.i32(0).set(prefix);
  f.block().loop();
  f.get(prefix).get(4).i32geS().brIf(1);
  f.get(prefix).get(5).i32geS().brIf(1);
  lineEqAt(2, 3, prefix, prefix);
  f.op(0x45).brIf(1); // eqz
  f.get(prefix).i32(1).i32add().set(prefix);
  f.br(0);
  f.end().end();

  // ---- common suffix ----
  f.i32(0).set(suffix);
  f.block().loop();
  f.get(suffix).get(4).get(prefix).i32sub().i32geS().brIf(1);
  f.get(suffix).get(5).get(prefix).i32sub().i32geS().brIf(1);
  f.get(4).i32(1).i32sub().get(suffix).i32sub().set(aIdx);
  f.get(5).i32(1).i32sub().get(suffix).i32sub().set(bIdx);
  lineEqAt(2, 3, aIdx, bIdx);
  f.op(0x45).brIf(1);
  f.get(suffix).i32(1).i32add().set(suffix);
  f.br(0);
  f.end().end();

  // N = n - prefix - suffix; M = m - prefix - suffix
  f.get(4).get(prefix).i32sub().get(suffix).i32sub().set(N);
  f.get(5).get(prefix).i32sub().get(suffix).i32sub().set(M);
  // Mid-region sentinels: overwrite the table entries just past each
  // text's middle region — TAB_A[prefix+N] (len -1, first8 0) and
  // TAB_B[prefix+M] (len -1, first8 1) — so the snake's fast path stops
  // there with no bounds check. The entry just past the middle is the
  // first suffix line (or the table's own end sentinel when suffix is 0),
  // and the snake must never consume a suffix line as a middle line:
  // a length of -1 matches no real line (every real line has length >= 1),
  // and the two first8 values never match each other. This overwrites
  // only the WASM copy of the tables; solve.js re-copies them fresh on
  // every run, and its own copies (which the patch builder reads) are
  // untouched.
  f.get(2).get(prefix).get(N).i32add().i32(4).i32shl().i32add().i32(-1).i32store();
  f.get(2).get(prefix).get(N).i32add().i32(4).i32shl().i32add().i32(8).i32add().i64(0).i64store();
  f.get(3).get(prefix).get(M).i32add().i32(4).i32shl().i32add().i32(-1).i32store();
  f.get(3).get(prefix).get(M).i32add().i32(4).i32shl().i32add().i32(8).i32add().i64(1).i64store();
  // The "no path" sentinel for the V rows: S = N + 2*M. A real V value is
  // at most N-1, so S is never one; and with it the validity checks need no
  // separate existence test: del+1 < N is false for del = S, and ins-k < M
  // is false for ins = S (k <= N+M, so S-k >= M).
  f.get(N).get(M).i32(2).i32mul().i32add().set(sentinel);
  // base = prefix + 1: the first middle line's index; aIdx = base + x.
  f.get(prefix).i32(1).i32add().set(base);
  // out[0] = prefix; out[1] = suffix
  f.get(10).get(prefix).i32store();
  f.get(10).i32(4).i32add().get(suffix).i32store();

  // ---- d = 0: snake from (-1, -1) ----
  f.i32(-1).set(x);
  f.i32(-1).set(y);
  f.get(0).get(1).get(2).get(3).get(prefix).get(N).get(M).get(x).get(y).call(1).set(x);
  f.get(x).set(y); // k = 0, so y == x
  // trace[0] = x + 1
  f.get(8).get(x).i32(1).i32add().i32store16();
  // V row 0: vA[0] = S, vA[slot 1] = x, vA[slot 2] = S (row 1 reads it)
  f.get(6).get(sentinel).i32store();
  f.get(6).i32(4).i32add().get(x).i32store();
  f.get(6).i32(8).i32add().get(sentinel).i32store();
  // if (x+1 >= N && y+1 >= M) { out[2] = 0; return 0; }
  f.get(x).i32(1).i32add().get(N).i32geS();
  f.get(y).i32(1).i32add().get(M).i32geS();
  f.i32and().if_();
  f.get(10).i32(8).i32add().i32(0).i32store();
  f.i32(0).ret();
  f.end();

  // ---- main loop ----
  f.i32(1).set(rowStart);
  f.i32(1).set(d);
  f.block().loop();
  // if (d > N + M) return -1;
  f.get(d).get(N).get(M).i32add().i32gtS().if_().i32(-1).ret().end();
  // if (d > capD) grow the trace (or return -1 past the max cap).
  f.get(d).get(9).i32gtS().if_();
  f.get(9).i32(LAYOUT.TRACE_CAP_D_MAX).i32geS().if_().i32(-1).ret().end();
  f.get(9).i32(2).i32mul().set(newCap);
  // needEnd = trace + (newCap+1)*(newCap+2)
  f.get(8).get(newCap).i32(1).i32add().get(newCap).i32(2).i32add().i32mul().i32add().set(needEnd);
  f.memSize().i32(16).i32shl().set(have);
  f.get(needEnd).get(have).i32gtS().if_();
  f.get(needEnd).get(have).i32sub().i32(65535).i32add().i32(16).i32shrU().memGrow();
  f.i32(-1).i32eq().if_().i32(-1).ret().end();
  f.end();
  f.get(newCap).set(9);
  f.end();
  // cur-row sentinels: vB[0] = S, vB[(d+2)*4] = S
  f.get(7).get(sentinel).i32store();
  f.get(7).get(d).i32(2).i32add().i32(2).i32shl().i32add().get(sentinel).i32store();
  // Per-row walking pointers: pPrev walks the prev row's slots (slot j at
  // pPrev), pCur walks the cur row's slots (slot j+1 at pCur), pTrace walks
  // the trace row (entry j at pTrace); pEnd ends the prev row's slots.
  f.get(6).set(pPrev);
  f.get(7).i32(4).i32add().set(pCur);
  f.get(8).get(rowStart).i32(1).i32shl().i32add().set(pTrace);
  f.get(6).get(d).i32(1).i32add().i32(2).i32shl().i32add().set(pEnd);
  f.get(d).i32(-1).i32mul().set(k);
  f.block().loop();
  // del = prev[j-1] (slot j); ins = prev[j] (slot j+1)
  f.get(pPrev).i32load().set(del);
  f.get(pPrev).i32(4).i32add().i32load().set(ins);
  // canDel = del+1 < N; canIns = ins-k < M (false for the sentinel, above).
  f.get(del).i32(1).i32add().get(N).i32ltS().set(canDel);
  f.get(ins).get(k).i32sub().get(M).i32ltS().set(canIns);
  // if (canDel || canIns) { ... } else { none }
  f.get(canDel).get(canIns).i32or().if_();
  // byDel = canDel ? del+1 : -2; byIns = canIns ? ins : -2
  f.get(del).i32(1).i32add().i32(-2).get(canDel).select().set(byDel);
  f.get(ins).i32(-2).get(canIns).select().set(byIns);
  // x = byDel >= byIns ? byDel : byIns — deletion wins ties.
  f.get(byDel).get(byIns).get(byDel).get(byIns).i32geS().select().set(x);
  // y = x - k
  f.get(x).get(k).i32sub().set(y);
  // ---- inline snake fast path ----
  // The line tables carry a sentinel entry at index n (len -1, first8 0)
  // and index m (len -1, first8 1): a line index past the end reads the
  // sentinel, whose length matches nothing real and whose first8 matches
  // nothing on the other side, so no bounds check is needed here.
  f.block().loop(); // $sn
  // aIdx = base + x; bIdx = base + y
  f.get(base).get(x).i32add().set(aIdx);
  f.get(base).get(y).i32add().set(bIdx);
  // lenA, lenB — 98%+ of pairs die here on length alone.
  f.get(2).get(aIdx).i32(4).i32shl().i32add().i32load().set(lenA);
  f.get(3).get(bIdx).i32(4).i32shl().i32add().i32load().set(lenB);
  f.get(lenA).get(lenB).i32ne().brIf(1);
  // first8 — equal lengths and equal first8 means equal lines when len <= 8.
  f.get(2).get(aIdx).i32(4).i32shl().i32add().i32(8).i32add().i64load();
  f.get(3).get(bIdx).i32(4).i32shl().i32add().i32(8).i32add().i64load();
  f.i64ne().brIf(1);
  // len > 8: the full check (rare) — $snake verifies this pair and finishes.
  f.get(lenA).i32(8).i32gtS().if_();
  f.get(0).get(1).get(2).get(3).get(prefix).get(N).get(M).get(x).get(y).call(1).set(x);
  f.get(x).get(k).i32sub().set(y);
  f.br(2);
  f.end();
  // lines equal: advance and check the next pair.
  f.get(x).i32(1).i32add().set(x);
  f.get(y).i32(1).i32add().set(y);
  f.br(0);
  f.end().end();
  // cur[j] = x
  f.get(pCur).get(x).i32store();
  // trace[j] = x + 1
  f.get(pTrace).get(x).i32(1).i32add().i32store16();
  // if (x+1 >= N && y+1 >= M) { out[2] = k; return d; }
  f.get(x).i32(1).i32add().get(N).i32geS().if_();
  f.get(y).i32(1).i32add().get(M).i32geS().if_();
  f.get(10).i32(8).i32add().get(k).i32store();
  f.get(d).ret();
  f.end();
  f.end();
  f.else_();
  // cur[j] = S; trace[j] = 0xFFFF
  f.get(pCur).get(sentinel).i32store();
  f.get(pTrace).i32(0xffff).i32store16();
  f.end();
  // advance the walking pointers and k; continue while pPrev < pEnd.
  f.get(pPrev).i32(4).i32add().set(pPrev);
  f.get(pCur).i32(4).i32add().set(pCur);
  f.get(pTrace).i32(2).i32add().set(pTrace);
  f.get(k).i32(2).i32add().set(k);
  f.get(pPrev).get(pEnd).i32ltS().brIf(0);
  f.end().end();
  // swap vA and vB; rowStart += d + 1; d++
  f.get(6).set(tmp);
  f.get(7).set(6);
  f.get(tmp).set(7);
  f.get(rowStart).get(d).i32(1).i32add().i32add().set(rowStart);
  f.get(d).i32(1).i32add().set(d);
  f.br(0);
  f.end().end();
  f.i32(-1);
  return f.body();
}

// ---------------------------------------------------------------------------
// Assemble the module.

export function buildWasm() {
  const lineEq = buildLineEq();
  const snake = buildSnake();
  const myers = buildMyers();
  const prep = buildPrep();

  const types = vec([
    (() => {
      const t = new Buf();
      t.u8(0x60).u32(6).raw([I32, I32, I32, I32, I32, I32]).u32(1).u8(I32);
      return t.bytes();
    })(),
    (() => {
      const t = new Buf();
      t.u8(0x60).u32(9).raw([I32, I32, I32, I32, I32, I32, I32, I32, I32]).u32(1).u8(I32);
      return t.bytes();
    })(),
    (() => {
      const t = new Buf();
      t.u8(0x60).u32(11).raw([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32]).u32(1).u8(I32);
      return t.bytes();
    })(),
    (() => {
      const t = new Buf();
      t.u8(0x60).u32(3).raw([I32, I32, I32]).u32(0);
      return t.bytes();
    })(),
  ]);

  const funcs = vec([
    new Buf().u32(0).bytes(),
    new Buf().u32(1).bytes(),
    new Buf().u32(2).bytes(),
    new Buf().u32(3).bytes(),
  ]);

  const memInitPages = Math.ceil(
    (LAYOUT.TRACE + (LAYOUT.TRACE_CAP_D_INIT + 1) * (LAYOUT.TRACE_CAP_D_INIT + 2)) / 65536,
  );
  const memory = (() => {
    const m = new Buf();
    m.u32(1);
    m.u8(0x01).u32(memInitPages).u32(16384);
    return m.bytes();
  })();

  const exports = vec([
    (() => {
      const e = new Buf();
      e.raw(name('memory')).u8(0x02).u32(0);
      return e.bytes();
    })(),
    (() => {
      const e = new Buf();
      e.raw(name('myers')).u8(0x00).u32(2);
      return e.bytes();
    })(),
    (() => {
      const e = new Buf();
      e.raw(name('prep')).u8(0x00).u32(3);
      return e.bytes();
    })(),
  ]);

  const sized = (body) => {
    const s = new Buf();
    s.u32(body.length).raw(body);
    return s.bytes();
  };
  const code = vec([sized(lineEq), sized(snake), sized(myers), sized(prep)]);

  const mod = new Buf();
  mod.raw([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  mod.raw(section(1, types));
  mod.raw(section(3, funcs));
  mod.raw(section(5, memory));
  mod.raw(section(7, exports));
  mod.raw(section(10, code));
  return mod.bytes();
}

// Run directly to dump the module for inspection: `node wasm/build-wasm.mjs`.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(new URL('./diff.wasm', import.meta.url), buildWasm());
  console.log('wrote diff.wasm');
}
