# PNG Squeeze v2

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Brackenzig/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Brackenzig/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG compressor for make.fun `png-squeeze-01-run-20261127`.

One program, `main.ts` (Node 22, no dependencies): decodes each 1280x720 RGBA
screenshot, picks the smallest colour type per image (grey / palette / RGB /
RGBA), chooses each row's PNG filter (per-row best by MSAD and by Shannon
entropy, plus five fixed one-filter-for-all choices, plus a brute-force
per-row choice for non-palette images), and compresses the
filtered stream with zlib level 9. Writes only IHDR, PLTE, tRNS, IDAT, IEND.
Deterministic: every decision is a pure function of the input pixels.

v2 adds a zopfli-style optimal-parsing DEFLATE encoder on top of v1: dynamic
programming over the LZ77 match graph with iterative cost modelling, a
multi-candidate match finder (longest overall + longest within distance 256
and 32, so a short match at a close distance can beat the longest match at a
far one), deep hash chains (1024) with no early exit before a max-length
match (so far matches are found), and a Kraft-sum-driven Huffman
length-limiting repair (the classic "overflow -= 2" loop oversubscribes the
code — it was producing an invalid stream for i006 — so the repair is driven
by the Kraft sum until it is exactly 1). The optimal parse is spent where it
buys the most: the best filter stream of each instance, in order of (raw
stream length ascending, zlib-9 size descending), while the cumulative raw
length of the streams parsed stays within a fixed 8,000,000-byte budget — a
byte count, not a wall clock, so the output stays deterministic. zlib-9 stays
as the fallback per instance: whichever of (zlib-9, optimal) is smaller wins,
so no instance can regress below v1.

Config A (in place, same entry): an eighth filter candidate — the
brute-force per-row filter (each row's five trials compressed with zlib
level 4 against the previous 32 KiB as dictionary, smallest wins) — built
for non-palette instances only. The optimal-parse slot takes the brute
stream when its zlib-9 is within 1% of the best stream's. A LICENSE file
(MIT, copied from the kit starter) is included for submit prep.

H3-V1 (in place, same entry): the optimal-parse DP hoists its per-position
match-candidate arrays — two preallocated Float64Array(3) hold the three
(length, distance) pairs instead of a fresh array allocated at every
position. Pure speed change: the DP reads identical values, so every output
byte is unchanged. Verified by official kit grade-local (clean run, alone):
practice score EXACTLY 722,114 with identical per-instance numbers
(752.178 / 705.539 / 674.378 / 730.713 / 775.246 / 711.293 / 701.871 /
725.697), L1 regrade byte for byte. Honest wall note: the parse itself is
~32% faster (research prototype i006 3,152→2,156 ms) but the whole-entry
wall is essentially unchanged — direct run 50.2 s vs Config A's ~50 s —
because the parse is a small share of the 50 s total (filter search, match
finding and zlib-9 dominate). So this does not reduce the server timeout
risk; it only makes the parse cheaper. Repo ~47.7 KB (limit 1 MiB).
NOT applied from the structural prototype: H1 DP block splitting and H2
F=8 frontier (+6,222 pts but wall 56.9 s practice / 97.0 s fresh — the gain
does not close the ~18k gap to the paid line and the timeout risk grows).

Practice-set score (official kit grade-local): 722,114 (v2: 717,746).
Per-instance: i001 752, i002 706, i003 674, i004 731, i005 775, i006 711,
i007 702, i008 726. No instance regressed. Fresh-draw validation (a second
set from the kit generator): 721,364 (v2 on the same set: 720,268) — the
gain generalizes, driven by i006 brute parsed (+8.8 pts); the brute
candidate is kept only when smallest, so it cannot hurt. Runtime ~50 s
for all 8 files (limit 60 s); L1 regrade reproduces byte for byte. Repo
~45 KB (limit 1 MiB). Still below the paid line (rank 50 at 746,294): the
brute lever gains +35 pts, not the ~229 needed. Measured and rejected:
iter6 on i006's brute stream (+4.6 pts for +4.0 s wall) — not applied,
wall risk outweighs a gain that does not change the outcome. One selection
fix from the fresh validation: the winner is now picked by best-of-3 zlib
settings among contenders within 5% at level 9 (fresh i002's brute won
level 9 but lost best-of-3 by 413 B — picking by level 9 alone regressed
that instance).

Run locally on the practice set:

```
mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
