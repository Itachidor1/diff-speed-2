// fallback.js — a straightforward, correct implementation of makefun-diff
// 1.0.0's rule, written from the rule stated in the kit's RULES.txt and the
// vendor header (not copied from the vendor's code). It runs only when the
// input cannot take the WASM fast path in solve.js: a text holding a lone
// surrogate (whose UTF-8 encoding is lossy), an oversize text, or a search
// whose edit distance outgrows the WASM trace. It is the safety net, so it
// is kept simple and is differential-tested against the vendor like the fast
// path is.

export const KEEP = 0;
export const DEL = 1;
export const INS = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * Backtrack the edit script from a V trace. `v(d, k)` is the furthest old
 * position reached with d edits on diagonal k, or -2 when that diagonal
 * holds no path; D and finalK are where the search stopped; N and M are the
 * middle region's line counts. Returns the runs [{ kind, count }] of the
 * middle region, in order. The forward rule is replayed exactly: at each
 * step the predecessor is the deletion when its reach is at least the
 * insertion's, so the recovered path is the greedy search's own path.
 */
export function backtrackRuns(v, D, finalK, N, M) {
  const rev = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = rev[rev.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else rev.push({ kind, count });
  };
  let d = D;
  let k = finalK;
  let x = N - 1;
  let y = M - 1;
  while (d > 0) {
    const del = v(d - 1, k - 1);
    const ins = v(d - 1, k + 1);
    const canDel = del !== -2 && del + 1 < N;
    const canIns = ins !== -2 && ins - k < M;
    const byDel = canDel ? del + 1 : -2;
    const byIns = canIns ? ins : -2;
    if (!canDel && !canIns) throw new Error('makefun-diff: the search ended without reaching both ends');
    if (byDel >= byIns) {
      push(KEEP, x - (del + 1));
      push(DEL, 1);
      x = del;
      y = del - (k - 1);
      k = k - 1;
    } else {
      push(KEEP, x - ins);
      push(INS, 1);
      x = ins;
      y = ins - (k + 1);
      k = k + 1;
    }
    d--;
  }
  push(KEEP, x + 1);
  rev.reverse();
  return rev;
}

/** The runs of the edit script of a into b (the greedy rule, full trace). */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  const maxEdit = n + m;
  const rows = [];
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  rows.push(new Int32Array([x]));
  if (x + 1 >= n && y + 1 >= m) return backtrackRuns((dd, kk) => (kk === 0 ? rows[0][0] : -2), 0, 0, n, m);
  for (let d = 1; d <= maxEdit; d++) {
    const prev = rows[d - 1];
    const cur = new Int32Array(d + 1).fill(-2);
    for (let j = 0; j <= d; j++) {
      const k = 2 * j - d;
      const del = j - 1 >= 0 ? prev[j - 1] : -2;
      const ins = j <= d - 1 ? prev[j] : -2;
      const canDel = del !== -2 && del + 1 < n;
      const canIns = ins !== -2 && ins - k < m;
      if (!canDel && !canIns) continue;
      const byDel = canDel ? del + 1 : -2;
      const byIns = canIns ? ins : -2;
      let xx = byDel >= byIns ? byDel : byIns;
      let yy = xx - k;
      while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
        xx++;
        yy++;
      }
      cur[j] = xx;
      if (xx + 1 >= n && yy + 1 >= m) {
        rows.push(cur);
        return backtrackRuns(
          (dd, kk) => (kk < -dd || kk > dd ? -2 : rows[dd][(kk + dd) / 2]),
          d,
          k,
          n,
          m,
        );
      }
    }
    rows.push(cur);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input (the fallback path). */
export function diffPatchFallback(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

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

  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
