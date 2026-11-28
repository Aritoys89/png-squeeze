# png-squeeze — Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Aritoys89/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Aritoys89/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the make.fun bounty [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
one program that takes each stored 1280×720 RGBA screenshot PNG (about 3.7 MB) and writes the same image
again as a lossless PNG in as few bytes as it can — every pixel exact, including the RGB of fully
transparent pixels.

## How it works

`main.ts` (TypeScript, Node 22, no dependencies) processes every instance in the input directory:

1. **Decode** the stored input PNG (colour type 6, all five PNG filters supported).
2. **Analyse** the pixels: opacity, greyness, the colour census (when the image holds at most 256
   colours), and whether a single fully transparent colour can serve as a tRNS key.
3. **Pick candidate layouts** that hold the image exactly: a palette (colour type 3, transparent
   entries first so tRNS stays short; orderings by frequency and by luminance) for ≤256 colours,
   grey (type 0) or grey+alpha (type 4) for grey images, RGB (type 2) for opaque images, RGBA
   (type 6) otherwise, plus tRNS forms when one transparent colour is the only transparency.
4. **Filter**: for each layout, build seven filtered streams in one pass — the five fixed filters,
   a per-row minimum-sum (MSAD) choice, and a per-row entropy choice — then screen them with zlib
   level 6 and re-deflate the best two at level 9 (default and FILTERED strategies, an RLE pass for
   palettes, and a memLevel-9 pass on the winner). The smallest finished PNG wins.

The program is deterministic: the same input always produces the same bytes.

## Practice-set results

Measured on the kit's practice set (official scorer, all 8 answers pixel-exact, score 701,156 of
1,000,000; the house baseline fixed-paeth scores ≈420,000 on the same set):

| instance | theme | input bytes | output bytes | encode time |
|---|---|---:|---:|---:|
| i001 | flat | 3,687,468 | 12,496 | 1.10 s |
| i002 | rich | 3,687,468 | 51,852 | 1.11 s |
| i003 | transparent | 3,687,468 | 106,935 | 2.05 s |
| i004 | grey | 3,687,468 | 110,875 | 2.02 s |
| i005 | flat | 3,687,468 | 16,552 | 1.85 s |
| i006 | rich | 3,687,468 | 178,823 | 3.85 s |
| i007 | transparent | 3,687,468 | 60,890 | 2.96 s |
| i008 | grey | 3,687,468 | 24,897 | 0.96 s |

Whole set: about 12.5 s wall, inside the 60 s budget.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
# reads <input>/<id>/image.png, writes <output>/<id>/image.png
# defaults: /input and /output
```
