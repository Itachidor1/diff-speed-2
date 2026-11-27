# diff-speed-2

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-2/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-2/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

A fast drop-in for makefun-diff 1.0.0: `solve.js` returns exactly
makefun-diff's patch for every `{ old, new }` input, faster.

## How it works

- No interning: the texts are encoded once to UTF-8 and their lines are
  kept as 16-byte table entries (byte length, byte start, first 8 bytes),
  so lines are compared as byte ranges — exact for every text without
  lone surrogates, which take a string fallback instead. Most line pairs
  are rejected on length alone (98%+ on the practice set), and a first-8
  match with equal lengths is an exact match for lines up to 8 bytes.
- The Myers forward search runs in hand-written WebAssembly, assembled at
  load time from `wasm/build-wasm.mjs` (a tiny WASM binary emitter, no
  external tools, no shipped binary file): the same greedy search as
  makefun-diff 1.0.0 — furthest-reaching path per diagonal, deletion
  preferred over insertion on ties, never past either text's end, no edge
  pruning, every run of equal lines followed — with the full V trace kept
  as uint16 for an exact backtrack. The search works on the compact
  diagonal layout, so each step reads two adjacent V cells, and the
  "no path" marker is a value no real V cell can hold, so no existence
  test is needed. Mid-region sentinels (written just past each text's
  middle region, after the common prefix/suffix trim) stop the snake
  with no bounds check — and stop it at the middle region's end, never
  inside the suffix. A small synthetic diff at load time warms the WASM
  core up to TurboFan and JITs the JS phases, so the first real case
  does not pay the cold-start cost.
- The patch is built in byte space from the recovered edit script with
  makefun-diff's exact hunk and header rules, and decoded once.

## Verification

- A large differential suite against the vendored makefun-diff 1.0.0 —
  22,072 small random cases (two seeds), 68 edge cases (empty texts,
  no trailing newline, CRLF, all-identical, all-different, repeated
  lines, moved blocks, lone surrogates, oversize texts), and 8
  full-size cases drawn by the kit's own generator with two fresh seeds
  — byte-identical on every one.
- Practice set: 4/4 cases identical to the reference, byte-identical
  outputs across two runs; `grade-local --driver process` finishes
  4/4, L1 regrade reproduced byte for byte.
- Local timing on the practice set (this machine, fresh-process CPU,
  medians of 5 alternating runs): house baseline 1,753 ms, entry 1
  672 ms, entry 2 539 ms — entry 2 is ~3.25× the baseline and ~20%
  faster than entry 1. Steady-state CPU (in-process, medians of 8
  alternating rounds): entry 1 275 ms, entry 2 213 ms.

## Layout

- `solve.js` — `run(input)`, the entry point.
- `main.ts` — the harness driver: reads `/input/cases.json`, writes
  `/output/answers.json`.
- `fallback.js` — a straightforward string implementation of the same rule,
  used only for inputs the fast path cannot take (lone surrogates,
  oversize texts, a search that outgrows the trace).
- `wasm/build-wasm.mjs` — the WASM emitter (run it directly to write
  `diff.wasm` for inspection: `node wasm/build-wasm.mjs`).

## Bounty

[Diff two texts faster, 27 November 2026](https://make.fun/c/diff-speed-01-run-20261126) — make.fun bounty `diff-speed-01-run-20261126`.
