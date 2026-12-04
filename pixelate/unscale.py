"""
Restore upscaled pixel art to its true resolution, and "mode" downscaling.

Sprites shared online are usually blown up 3×, 4× or 8× (sometimes cropped
off-grid). :func:`detect_scale` finds the pixel grid from where colours
change — every boundary of a nearest-neighbour upscale lands on a multiple
of the scale (plus an offset) — and :func:`unscale` samples one colour per
grid cell (the block's most common colour by default, which shrugs off
JPEG specks). :func:`mode_resize` is the same majority vote for arbitrary
target sizes: ``--downscale mode`` keeps flat-colour art crisp where a box
filter would average edges into new colours.
"""

from __future__ import annotations

from typing import Dict, Optional, Tuple

import numpy as np
from PIL import Image


def _packed(img: Image.Image) -> Tuple[np.ndarray, str]:
    mode = "RGBA" if img.mode in ("RGBA", "LA", "PA") or "transparency" in img.info else "RGB"
    arr = np.asarray(img.convert(mode), dtype=np.int64)
    packed = (arr[..., 0] << 24) | (arr[..., 1] << 16) | (arr[..., 2] << 8)
    if mode == "RGBA":
        packed |= arr[..., 3]
    else:
        packed |= 255
    return packed, mode


def _unpack(packed: np.ndarray, mode: str) -> Image.Image:
    p = np.asarray(packed, dtype=np.int64)
    chans = [(p >> 24) & 255, (p >> 16) & 255, (p >> 8) & 255]
    if mode == "RGBA":
        chans.append(p & 255)
    return Image.fromarray(np.stack(chans, axis=-1).astype(np.uint8), mode)


def _block_mode(packed: np.ndarray, bx: np.ndarray, by: np.ndarray, nx: int, ny: int) -> np.ndarray:
    """Most common packed colour in every (by, bx) block (ties → smallest value)."""
    block = (by[:, None] * nx + bx[None, :]).astype(np.int64)
    key = (block << 32) | packed
    uniq, counts = np.unique(key.ravel(), return_counts=True)
    blk = uniq >> 32
    col = uniq & 0xFFFFFFFF
    order = np.lexsort((col, -counts, blk))
    blk_sorted = blk[order]
    first = np.r_[True, blk_sorted[1:] != blk_sorted[:-1]]
    out = np.zeros(nx * ny, dtype=np.int64)
    out[blk_sorted[first]] = col[order][first]
    return out.reshape(ny, nx)


def mode_resize(img: Image.Image, size: Tuple[int, int]) -> Image.Image:
    """Downscale by majority vote: each target pixel takes its block's most common colour."""
    tw, th = int(size[0]), int(size[1])
    packed, mode = _packed(img)
    h, w = packed.shape
    bx = (np.arange(w) * tw) // w
    by = (np.arange(h) * th) // h
    out = _unpack(_block_mode(packed, bx, by, tw, th), mode)
    return out if img.mode == mode else out.convert(img.mode) if img.mode in ("RGB", "RGBA") else out


def _axis_scale(changes: np.ndarray, length: int, max_scale: int, tolerance: float,
                forced: Optional[int]) -> Tuple[int, int, float]:
    starts = np.flatnonzero(changes) + 1  # index where a new run begins
    if forced:
        if starts.size == 0:
            return forced, 0, 1.0
        counts = np.bincount(starts % forced, minlength=forced)
        off = int(np.argmax(counts))
        return forced, off, float(counts[off] / starts.size)
    if starts.size == 0:
        return 1, 0, 1.0
    for s in range(min(max_scale, length // 2), 1, -1):
        counts = np.bincount(starts % s, minlength=s)
        off = int(np.argmax(counts))
        frac = float(counts[off] / starts.size)
        if frac >= tolerance:
            return s, off, frac
    return 1, 0, 1.0


def detect_scale(
    img: Image.Image,
    max_scale: int = 64,
    tolerance: float = 0.9,
    scale: Optional[int] = None,
) -> Dict[str, float]:
    """
    Detect the integer pixel grid of upscaled pixel art.

    Returns ``{"scale_x", "scale_y", "offset_x", "offset_y", "confidence"}``
    where the offset is where the first full block starts (a partial block
    before it is kept). Pass *scale* to force it and only find the offset.
    """
    packed, _ = _packed(img)
    col_changes = np.any(packed[:, 1:] != packed[:, :-1], axis=0)
    row_changes = np.any(packed[1:, :] != packed[:-1, :], axis=1)
    sx, ox, cx = _axis_scale(col_changes, packed.shape[1], max_scale, tolerance, scale)
    sy, oy, cy = _axis_scale(row_changes, packed.shape[0], max_scale, tolerance, scale)
    return {"scale_x": sx, "scale_y": sy, "offset_x": ox, "offset_y": oy, "confidence": round(min(cx, cy), 3)}


def _blocks(length: int, s: int, off: int) -> Tuple[np.ndarray, int]:
    lead = 1 if off > 0 else 0
    ids = (np.arange(length) - off) // s + lead
    return ids, int(ids.max()) + 1


def unscale(
    img: Image.Image,
    scale: Optional[int] = None,
    method: str = "mode",
    max_scale: int = 64,
    tolerance: float = 0.9,
) -> Tuple[Image.Image, Dict[str, float]]:
    """Restore *img* to one pixel per grid cell. Returns ``(image, detection)``."""
    det = detect_scale(img, max_scale=max_scale, tolerance=tolerance, scale=scale)
    packed, mode = _packed(img)
    h, w = packed.shape
    bx, nx = _blocks(w, int(det["scale_x"]), int(det["offset_x"]))
    by, ny = _blocks(h, int(det["scale_y"]), int(det["offset_y"]))
    key = str(method).lower().strip()
    if key == "mode":
        grid = _block_mode(packed, bx, by, nx, ny)
    elif key == "center":
        cx = np.array([int(np.flatnonzero(bx == i).mean()) for i in range(nx)])
        cy = np.array([int(np.flatnonzero(by == j).mean()) for j in range(ny)])
        grid = packed[np.ix_(cy, cx)]
    else:
        raise ValueError("method must be 'mode' or 'center'")
    out = _unpack(grid, mode)
    return out, det
