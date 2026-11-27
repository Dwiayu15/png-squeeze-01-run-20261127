# png-squeeze — smallest lossless PNG for 1280×720 screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Dwiayu15/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Dwiayu15/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

`main.ts` (Node 22, built-ins only) re-encodes each screenshot in `/input/<id>/image.png`
as the smallest exact PNG it can find, writing `/output/<id>/image.png`.

How it works:

- Decodes the stored input PNG (all five PNG filters handled) to RGBA.
- Picks the cheapest exact colour form per image: palette (≤256 colours,
  tried in count order and luminance order, transparent entries first with a
  short tRNS), grey / grey+alpha, RGB / RGBA, or RGB/grey with a tRNS key when
  the image has a single fully-transparent colour.
- Picks filters per scanline: minimum-sum and fewest-pairs heuristics, every
  fixed filter (0–2, 4), and a brute-force search that compresses each row's
  five filtered forms at level 4 with the previous 32 KiB as dictionary.
  Candidates are screened at zlib level 6; the winner is written at level 9
  (default and filtered strategies, smaller kept).
- Deterministic: the work depends only on the pixels, never on the clock.

Practice set (kit's scorer): total **560,354 bytes** vs the house baseline
fixed-paeth's **708,151** and the starter's ~29.5 MB; score **703,048** vs the
baseline's 420,399; all 8 instances exact, passed 8/8; ~15 s for the set on
this machine, byte-identical across runs.
