#!/usr/bin/env python3
"""Compare equally named PNGs by perceptible difference.

Mirrors visShot's pixel gate: a pixel counts only past a 0.1 color-distance
threshold (OKLab, matching pixelmatch's default), which sits above the
sub-level antialiasing jitter Chromium's rasterizer emits even between two
runs of the same story, and far below the deltas of real regressions
(font, weight, layout: hundreds of gray levels on thousands of pixels).
Alpha changes count proportionally.

A strict-mismatch pixel is dropped when the other image holds a matching
pixel within a ±1px neighborhood (whole-line rasterizer shifts, crbug
919955); real content changes leave pixels no neighborhood can re-match.
"""

import argparse
from pathlib import Path
import sys

from PIL import Image, ImageChops


def _linear(c):
    c /= 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _oklab(rgb):
    r, g, b = (_linear(c) for c in rgb)
    l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) ** (1 / 3)
    m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) ** (1 / 3)
    s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) ** (1 / 3)
    return (
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    )


def _perceptual_distance(c1, c2):
    """Color distance (OKLab) or alpha distance, whichever is larger, in 0..1."""
    a1, a2 = c1[3] / 255.0, c2[3] / 255.0
    l1, a1c, b1c = _oklab(c1[:3])
    l2, a2c, b2c = _oklab(c2[:3])
    return max(((l1 - l2) ** 2 + (a1c - a2c) ** 2 + (b1c - b2c) ** 2) ** 0.5, abs(a1 - a2))


def _near(adata: bytes, bdata: bytes, width: int, height: int, x: int, y: int, dist) -> bool:
    """True when the pixel at (x, y) in `a` has a matching counterpart in `b`
    within the ±1px neighborhood (or the reverse pairing at that offset)."""
    index = (y * width + x) * 4
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            x2, y2 = x + dx, y + dy
            if not (0 <= x2 < width and 0 <= y2 < height):
                continue
            other = (y2 * width + x2) * 4
            if dist(adata[index:index + 4], bdata[other:other + 4]) < 0.1:
                return True
    return False


def compare(before: Path, after: Path, max_different: int = 0, accepted_text_raster=()) -> bool:
    originals = {path.name for path in before.glob('*.png')}
    candidates = {path.name for path in after.glob('*.png')}
    if not originals or originals != candidates:
        print(f'Image set mismatch: missing={sorted(originals - candidates)}, extra={sorted(candidates - originals)}')
        return False
    passed = True
    for name in sorted(originals):
        with Image.open(before / name) as original, Image.open(after / name) as candidate:
            if original.size != candidate.size:
                print(f'{name}: size mismatch {original.size} != {candidate.size}')
                passed = False
                continue
            difference = ImageChops.difference(original.convert('RGBA'), candidate.convert('RGBA'))
            channels = iter(difference.tobytes())
            raw = sum(any(pixel) for pixel in zip(channels, channels, channels, channels))
            count = strict = 0
            if raw:
                oimg = original.convert('RGBA')
                cimg = candidate.convert('RGBA')
                odata = oimg.tobytes()
                cdata = cimg.tobytes()
                width, height = oimg.size
                mismatched = [
                    i for i in range(0, len(odata), 4)
                    if odata[i:i + 4] != cdata[i:i + 4]
                    and _perceptual_distance(odata[i:i + 4], cdata[i:i + 4]) >= 0.1
                ]
                strict = len(mismatched)
                count = sum(
                    1
                    for i in mismatched
                    if not _near(odata, cdata, width, height, (i // 4) % width, (i // 4) // width, _perceptual_distance)
                    and not _near(cdata, odata, width, height, (i // 4) % width, (i // 4) // width, _perceptual_distance)
                )
            shift_note = f' ({strict} strict)' if count != strict else ''
            print(f'{name}: {count} differing pixels{shift_note} ({raw} raw, gate {max_different})')
            accepted = count > max_different and name in accepted_text_raster
            if accepted:
                print(f'{name}: accepted text rasterization; raw screenshots retained')
            passed &= count <= max_different or accepted
    return passed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('--max-different', type=int, default=0, help='Maximum differing pixels per image')
    parser.add_argument('--accepted-text-raster', action='append', default=[],
                        help='Image classified by the shared DOM and text-raster gate (internal)')
    args = parser.parse_args()
    if args.max_different < 0:
        parser.error('--max-different must be non-negative')
    return 0 if compare(args.before, args.after, args.max_different, set(args.accepted_text_raster)) else 1


if __name__ == '__main__':
    sys.exit(main())
