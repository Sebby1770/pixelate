"""
Perceptual quality: how close does pixel art *look* to its source?

Dithering is judged the way the eye sees it — from a distance, where
neighbouring dots blend. :func:`perceived_error` blurs both images with a
small Gaussian in linear light (where light physically mixes), converts
back to CIELAB and returns the mean ΔE (CIE76). Lower is better.

Built on that: ``dither="auto"`` (:func:`auto_dither`) renders a handful of
dithers and keeps the one that looks closest, and :func:`rank` scores
palette × dither combinations for ``pixelate analyze``.
"""

from __future__ import annotations

from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple, Union

import numpy as np
from PIL import Image

from pixelate.colorspace import srgb_to_lab

AUTO_CANDIDATES: Tuple[str, ...] = (
    "none", "floyd", "atkinson", "sierra-lite", "bayer", "pattern", "bluenoise",
)
HARDWARE_AUTO_CANDIDATES: Tuple[str, ...] = ("none", "floyd", "pattern")
DEFAULT_ANALYZE_PALETTES: Tuple[str, ...] = (
    "gameboy", "pico8", "sweetie16", "db16", "endesga32", "nes", "c64", "cga",
    "macintosh", "slso8", "grayscale", "1bit",
)


def _linear(rgb: np.ndarray) -> np.ndarray:
    c = np.clip(np.asarray(rgb, dtype=np.float64), 0, 255) / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def _encode(lin: np.ndarray) -> np.ndarray:
    lin = np.clip(lin, 0.0, 1.0)
    return 255.0 * np.where(lin <= 0.0031308, lin * 12.92, 1.055 * lin ** (1 / 2.4) - 0.055)


def _gauss_1d(sigma: float) -> np.ndarray:
    radius = max(1, int(np.ceil(2.0 * sigma)))
    x = np.arange(-radius, radius + 1, dtype=np.float64)
    k = np.exp(-(x * x) / (2.0 * sigma * sigma))
    return k / k.sum()


def eye_blur(rgb: np.ndarray, sigma: float = 1.0) -> np.ndarray:
    """Gaussian-blur an ``(H, W, 3)`` sRGB image in linear light (edges clamped)."""
    if sigma <= 0:
        return np.asarray(rgb, dtype=np.float64)
    k = _gauss_1d(sigma)
    r = len(k) // 2
    lin = _linear(rgb)
    padded = np.pad(lin, ((0, 0), (r, r), (0, 0)), mode="edge")
    tmp = sum(k[i] * padded[:, i:i + lin.shape[1]] for i in range(len(k)))
    padded = np.pad(tmp, ((r, r), (0, 0), (0, 0)), mode="edge")
    out = sum(k[i] * padded[i:i + lin.shape[0]] for i in range(len(k)))
    return _encode(out)


def perceived_error(reference: np.ndarray, candidate: np.ndarray, sigma: float = 1.0) -> float:
    """Mean CIE76 ΔE between eye-blurred *reference* and *candidate* (same shape)."""
    a = np.asarray(reference, dtype=np.float64)
    b = np.asarray(candidate, dtype=np.float64)
    if a.shape != b.shape:
        raise ValueError(f"shape mismatch: {a.shape} vs {b.shape}")
    la = srgb_to_lab(eye_blur(a, sigma).reshape(-1, 3))
    lb = srgb_to_lab(eye_blur(b, sigma).reshape(-1, 3))
    return float(np.sqrt(((la - lb) ** 2).sum(axis=1)).mean())


def auto_dither(
    image: np.ndarray,
    palette: np.ndarray,
    space: str = "lab",
    serpentine: bool = True,
    bayer_size: int = 4,
    candidates: Sequence[str] = AUTO_CANDIDATES,
) -> Tuple[np.ndarray, str, Dict[str, float]]:
    """Render every candidate dither and keep the one that looks closest."""
    from pixelate.dithering import dither_indices

    pal = np.asarray(palette, dtype=np.float64).reshape(-1, 3)
    ref = np.clip(np.asarray(image, dtype=np.float64), 0, 255)
    best: Optional[Tuple[float, str, np.ndarray]] = None
    scores: Dict[str, float] = {}
    for name in candidates:
        idx = dither_indices(ref, pal, name, space=space, serpentine=serpentine, bayer_size=bayer_size)
        score = perceived_error(ref, pal[idx])
        scores[name] = round(score, 4)
        if best is None or score < best[0] - 1e-9:
            best = (score, name, idx)
    assert best is not None
    return best[2].astype(np.int64), best[1], scores


def auto_hardware(image: np.ndarray, mode, space: str = "lab", serpentine: bool = True, bayer_size: int = 4):
    """``dither="auto"`` for hardware modes: try a few dithers inside the cell rules."""
    from pixelate.hardware import apply_hardware

    ref = np.clip(np.asarray(image, dtype=np.float64), 0, 255)
    best = None
    scores: Dict[str, float] = {}
    for name in HARDWARE_AUTO_CANDIDATES:
        res = apply_hardware(ref, mode, dither=name, space=space, serpentine=serpentine, bayer_size=bayer_size)
        score = perceived_error(ref, res.image)
        scores[name] = round(score, 4)
        if best is None or score < best[0] - 1e-9:
            best = (score, name, res)
    assert best is not None
    res = best[2]
    res.extra = dict(res.extra or {}, dither=best[1])
    return res, best[1], scores


def rank(
    src: Union[str, Path, Image.Image],
    palettes: Sequence[str] = DEFAULT_ANALYZE_PALETTES,
    dithers: Sequence[str] = AUTO_CANDIDATES,
    pixel_size: int = 96,
    **kwargs,
) -> List[Dict[str, object]]:
    """
    Score every palette × dither combination on *src* (lower = closer).

    Palettes may include ``"hw:<mode>"`` entries. Extra keyword arguments go
    to :func:`pixelate.core.pixelate_image` (``saturation`` defaults to 1.0
    here so every combination is compared against the untouched source).
    """
    from pixelate.core import PALETTE_INFO_KEY, _resize_keep_aspect, pixelate_image
    from pixelate.native import open_image

    img = open_image(src) if isinstance(src, (str, Path)) else src
    img = img.convert("RGB")
    kwargs.setdefault("saturation", 1.0)
    rows: List[Dict[str, object]] = []
    for pal in palettes:
        for d in dithers:
            opts = dict(kwargs, pixel_size=pixel_size, dither=d, upscale=1, scale=1)
            if pal.lower().startswith("hw:"):
                out = pixelate_image(img, hardware=pal[3:], **opts)
            else:
                out = pixelate_image(img, palette=pal, **opts)
            ref = np.asarray(_resize_keep_aspect(img, max(out.size), filter="box").resize(out.size, Image.Resampling.BOX), dtype=np.float64)
            arr = np.asarray(out.convert("RGB"), dtype=np.float64)
            rows.append({
                "palette": pal,
                "dither": d,
                "score": round(perceived_error(ref, arr), 3),
                "colors": int(len(np.unique(arr.reshape(-1, 3), axis=0))),
                "palette_size": len(out.info.get(PALETTE_INFO_KEY, ())),
            })
    rows.sort(key=lambda r: (r["score"], str(r["palette"]), str(r["dither"])))
    return rows
