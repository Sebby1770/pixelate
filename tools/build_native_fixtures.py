"""Generate web/tests/native_fixtures.json: index maps + the bytes Python writes for them.

``web/tests/native.test.cjs`` checks that web/native.js writes byte-identical
.scr / .kla / .p8 files. Run ``python tools/build_native_fixtures.py`` after
changing pixelate/native.py; ``tests/test_v34_native.py`` fails when it is stale.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pixelate import pixelate_image  # noqa: E402
from pixelate.native import PICO8_SECRET, to_koala, to_pico8, to_zx_scr  # noqa: E402
from pixelate.palettes import PICO8  # noqa: E402

OUT = ROOT / "web" / "tests" / "native_fixtures.json"


def _scene() -> Image.Image:
    y, x = np.mgrid[0:120, 0:160]
    arr = np.stack([x * 255 / 159, y * 255 / 119, 128 + 127 * np.sin((x + y) / 9.0)], -1)
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))


def _case(name, kind, idx, pal):
    idx = np.asarray(idx, dtype=np.int64)
    h, w = idx.shape
    pal = [tuple(int(v) for v in c[:3]) for c in pal]
    rgb = np.asarray(pal, dtype=np.uint8)[idx]
    if kind == "zx":
        data = to_zx_scr(rgb)
    elif kind == "koala":
        data = to_koala(rgb)
    else:
        data = to_pico8(idx, pal, name=name).encode("utf-8")
    return {"name": name, "kind": kind, "w": w, "h": h, "palette": [list(c) for c in pal],
            "indices": idx.ravel().tolist(), "sha256": hashlib.sha256(data).hexdigest()}


def build() -> dict:
    src = _scene()
    rng = np.random.default_rng(34)
    cases = []
    r = pixelate_image(src, hardware="zx", dither="floyd", pixel_size=96, upscale=1)
    cases.append(_case("zx-hardware", "zx", r.info["pixelate_indices"], r.info["pixelate_palette"]))
    free = rng.integers(0, 256, size=(20, 3))
    cases.append(_case("zx-any", "zx", rng.integers(0, 20, size=(37, 50)), free))
    r = pixelate_image(src, hardware="c64-multi", dither="bayer", pixel_size=120, upscale=1)
    cases.append(_case("koala-hardware", "koala", r.info["pixelate_indices"], r.info["pixelate_palette"]))
    cases.append(_case("koala-any", "koala", rng.integers(0, 12, size=(90, 70)), rng.integers(0, 256, size=(12, 3))))
    r = pixelate_image(src, palette="pico8", dither="bluenoise", pixel_size=64, upscale=1)
    cases.append(_case("pico8-postcard", "pico8", r.info["pixelate_indices"], r.info["pixelate_palette"]))
    mixed = [PICO8[0], PICO8[7], PICO8_SECRET[3], PICO8_SECRET[11], (250, 10, 10), (12, 200, 90)]
    cases.append(_case("pico8-secret", "pico8", rng.integers(0, 6, size=(24, 40)), mixed))
    return {"cases": cases}


def main() -> None:
    OUT.write_text(json.dumps(build(), separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
