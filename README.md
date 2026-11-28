[![make.fun badge](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/kuroro0125/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/kuroro0125/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# makefun-png-squeeze

A lossless PNG re-compressor for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty. It reads 8 screenshots (1280x720 RGBA) from `/input/<id>/image.png` and writes each one back losslessly, in as few bytes as it can, to `/output/<id>/image.png`.

Practice score: **711,511** (grade-local, all 8 instances exact, deterministic across two runs; house baseline is about 420,000).

## How it works

For each image, the program tries several PNG representations and keeps the
smallest file:

- **Form reduction** — palette (frequency-ordered, at most 256 distinct
  colours), grey, grey+alpha, RGB, and tRNS-key forms where they apply.
  Transparent pixels keep their RGB exactly. Forms that cannot beat a
  simpler one are pruned before filtering.
- **Filtering** — uniform filters 0, 1, 2, 4 per form, plus an
  entropy-chosen per-row filter stream for the best form, each compressed
  with zlib level 9 (plain and Z_FILTERED).
- **Optimal-parse DEFLATE** — the winning zlib stream is re-encoded with a
  shortest-path parse: a hash-chain match finder with a Pareto frontier of
  up to 4 (length, distance) pairs per position, iterated Huffman cost
  models, light block splitting, and a dynamic-vs-fixed block choice. The
  match frontiers are computed once and reused by every cost-model
  iteration, so the parse stays fast enough for the 60-second wall budget
  (about 46 s for all 8 images on this machine).

Per-theme tuning (chain / good-match length / cost iterations) keeps the
work inside the budget: flat and grey streams are small and highly
compressible, so they get a heavier tier; rich and alpha streams get a
shorter chain. A "good match" cut shortens the chain walk once a 64-byte
match is in hand. The program is fully deterministic: it never reads the
clock, the environment (other than the standard `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` overrides the harness sets), or any file outside
`/bot`, `/input`, `/output`, `/tmp`.

## Run

```sh
node main.ts
```

It reads `/input/i001..i008/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`). Plain JavaScript in a
`.ts` file — Node strips the types natively, no dependencies, no build step.

## License

MIT — see [LICENSE](LICENSE).
