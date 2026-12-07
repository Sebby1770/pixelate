"""
Tilesets for homebrew: deduplicate 8x8 tiles, fit a tile budget, export
tile data the real hardware reads.

Consoles draw backgrounds from a small bank of tiles plus a map that says
which tile goes where (often with horizontal / vertical flip bits, so a
mirrored tile costs nothing). :func:`build_tileset` turns an index map into
exactly that: unique tiles (flip-aware), a tile map and flip flags. With
``max_tiles`` the least-used tiles are folded into their closest kept
tile (CIELAB distance, flips considered) until the bank fits — the NES and
Game Boy hold 256 background tiles.

Exports: tileset PNG, tile map as JSON / CSV / C, Game Boy 2bpp (``.2bpp``,
colour 0 = lightest, as the DMG expects) and NES CHR (``.chr``, palette
index order: index 0 is the background colour).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image

from pixelate.colorspace import srgb_to_lab

RGB = Tuple[int, int, int]
FLIP_H, FLIP_V = 1, 2
HARDWARE_TILE_LIMITS = {"NES (one pattern table)": 256, "Game Boy (background)": 256, "Game Boy Color (2 banks)": 512, "SNES / Mega Drive (VRAM)": 2048}


@dataclass
class Tileset:
    tiles: List[np.ndarray]  # each (th, tw) palette indices
    tilemap: np.ndarray  # (rows, cols) tile ids
    flips: np.ndarray  # (rows, cols) FLIP_H | FLIP_V flags
    palette: Tuple[RGB, ...]
    tile_size: Tuple[int, int]  # (width, height)
    uses: List[int]  # how many map cells use each tile
    merged: int = 0  # tiles folded away by max_tiles

    @property
    def size(self) -> Tuple[int, int]:
        return (self.tilemap.shape[1] * self.tile_size[0], self.tilemap.shape[0] * self.tile_size[1])

    def render_indices(self) -> np.ndarray:
        """Rebuild the full index map from tiles + map + flips."""
        tw, th = self.tile_size
        rows, cols = self.tilemap.shape
        out = np.empty((rows * th, cols * tw), dtype=np.int64)
        for r in range(rows):
            for c in range(cols):
                t = self.tiles[int(self.tilemap[r, c])]
                f = int(self.flips[r, c])
                if f & FLIP_H:
                    t = t[:, ::-1]
                if f & FLIP_V:
                    t = t[::-1, :]
                out[r * th:(r + 1) * th, c * tw:(c + 1) * tw] = t
        return out

    def render(self) -> Image.Image:
        pal = np.asarray(self.palette, dtype=np.uint8)
        return Image.fromarray(pal[self.render_indices()], "RGB")

    def sheet(self, cols: int = 16, gap: int = 0, bg: RGB = (0, 0, 0)) -> Image.Image:
        """All unique tiles in a grid (the tileset PNG)."""
        tw, th = self.tile_size
        n = max(1, len(self.tiles))
        cols = max(1, min(cols, n))
        rows = -(-n // cols)
        pal = np.asarray(self.palette, dtype=np.uint8)
        img = Image.new("RGB", (cols * (tw + gap) - gap, rows * (th + gap) - gap), bg)
        for i, t in enumerate(self.tiles):
            r, c = divmod(i, cols)
            img.paste(Image.fromarray(pal[t], "RGB"), (c * (tw + gap), r * (th + gap)))
        return img

    def limits(self) -> Dict[str, bool]:
        return {name: len(self.tiles) <= cap for name, cap in HARDWARE_TILE_LIMITS.items()}


def _variants(tile: np.ndarray, flips: bool):
    yield 0, tile
    if flips:
        yield FLIP_H, tile[:, ::-1]
        yield FLIP_V, tile[::-1, :]
        yield FLIP_H | FLIP_V, tile[::-1, ::-1]


def build_tileset(
    indices: np.ndarray,
    palette: Sequence[Sequence[int]],
    tile: Tuple[int, int] = (8, 8),
    flips: bool = True,
    max_tiles: Optional[int] = None,
) -> Tileset:
    """Split *indices* into tiles, deduplicate (flip-aware) and optionally fit *max_tiles*."""
    idx = np.asarray(indices, dtype=np.int64)
    tw, th = int(tile[0]), int(tile[1])
    if tw < 1 or th < 1:
        raise ValueError("tile size must be positive")
    h, w = idx.shape
    ph, pw = -(-h // th) * th, -(-w // tw) * tw
    if (ph, pw) != (h, w):
        fill = int(np.bincount(idx.ravel()).argmax())
        idx = np.pad(idx, ((0, ph - h), (0, pw - w)), constant_values=fill)
    rows, cols = ph // th, pw // tw
    seen: Dict[bytes, Tuple[int, int]] = {}  # variant bytes -> (tile id, flip that maps tile -> variant)
    tiles: List[np.ndarray] = []
    uses: List[int] = []
    tilemap = np.zeros((rows, cols), dtype=np.int64)
    flipmap = np.zeros((rows, cols), dtype=np.int64)
    for r in range(rows):
        for c in range(cols):
            block = idx[r * th:(r + 1) * th, c * tw:(c + 1) * tw]
            key = block.tobytes()
            if key in seen:
                tid, f = seen[key]
            else:
                tid, f = len(tiles), 0
                tiles.append(block.copy())
                uses.append(0)
                for flag, var in _variants(block, flips and tw == th or flips):
                    seen.setdefault(var.tobytes(), (tid, flag))
            tilemap[r, c], flipmap[r, c] = tid, f
            uses[tid] += 1
    pal: Tuple[RGB, ...] = tuple((int(p[0]), int(p[1]), int(p[2])) for p in palette)
    ts = Tileset(tiles, tilemap, flipmap, pal, (tw, th), uses)
    if max_tiles is not None and len(tiles) > max_tiles:
        ts = reduce_tiles(ts, max_tiles, flips=flips)
    return ts


def reduce_tiles(ts: Tileset, max_tiles: int, flips: bool = True) -> Tileset:
    """Keep the *max_tiles* most-used tiles; re-point every other tile at its closest kept one."""
    if max_tiles < 1:
        raise ValueError("max_tiles must be >= 1")
    n = len(ts.tiles)
    if n <= max_tiles:
        return ts
    pal_lab = srgb_to_lab(np.asarray(ts.palette, dtype=np.float64))
    order = sorted(range(n), key=lambda i: (-ts.uses[i], i))
    keep = sorted(order[:max_tiles])
    kept_set = set(keep)
    new_id = {old: k for k, old in enumerate(keep)}
    variants = []  # (kept index, flag, flattened lab)
    for old in keep:
        for flag, var in _variants(ts.tiles[old], flips):
            variants.append((new_id[old], flag, pal_lab[var].reshape(-1)))
    var_ids = np.array([v[0] for v in variants])
    var_flags = np.array([v[1] for v in variants])
    var_lab = np.stack([v[2] for v in variants])
    remap: Dict[int, Tuple[int, int]] = {old: (new_id[old], 0) for old in keep}
    for old in range(n):
        if old in kept_set:
            continue
        vec = pal_lab[ts.tiles[old]].reshape(-1)
        best = int(((var_lab - vec) ** 2).sum(axis=1).argmin())
        remap[old] = (int(var_ids[best]), int(var_flags[best]))
    tilemap = np.empty_like(ts.tilemap)
    flipmap = np.empty_like(ts.flips)
    uses = [0] * len(keep)
    for r in range(ts.tilemap.shape[0]):
        for c in range(ts.tilemap.shape[1]):
            tid, f = remap[int(ts.tilemap[r, c])]
            # the cell showed old tile with flip F0; old ≈ kept tile flipped by f → compose
            tilemap[r, c] = tid
            flipmap[r, c] = int(ts.flips[r, c]) ^ f
            uses[tid] += 1
    return Tileset([ts.tiles[o] for o in keep], tilemap, flipmap, ts.palette, ts.tile_size, uses, merged=n - len(keep))


# ------------------------------------------------------------------ exports
def tilemap_json(ts: Tileset) -> str:
    return json.dumps({
        "format": "pixelate-tilemap", "version": 1,
        "tile_size": list(ts.tile_size), "columns": int(ts.tilemap.shape[1]), "rows": int(ts.tilemap.shape[0]),
        "palette": ["#{:02x}{:02x}{:02x}".format(*c) for c in ts.palette],
        "tiles": [t.astype(int).ravel().tolist() for t in ts.tiles],
        "map": ts.tilemap.astype(int).tolist(),
        "flips": ts.flips.astype(int).tolist(),
    }, separators=(",", ":")) + "\n"


def tilemap_csv(ts: Tileset) -> str:
    """Tiled-style CSV: tile id per cell (flip bits in the top two bits of a 32-bit gid)."""
    gid = ts.tilemap.astype(np.int64) + 1
    gid = gid | ((ts.flips & FLIP_H) > 0).astype(np.int64) << 31 | ((ts.flips & FLIP_V) > 0).astype(np.int64) << 30
    return "\n".join(",".join(str(int(v)) for v in row) for row in gid) + "\n"


def tilemap_c(ts: Tileset, name: str = "tilemap") -> str:
    ident = re.sub(r"[^0-9a-zA-Z_]", "_", name).strip("_").lower() or "tilemap"
    ident = "_" + ident if ident[0].isdigit() else ident
    rows, cols = ts.tilemap.shape
    tw, th = ts.tile_size
    out = ["/* Generated by pixelate */", "#include <stdint.h>", "",
           f"#define {ident.upper()}_TILES {len(ts.tiles)}", f"#define {ident.upper()}_COLS {cols}", f"#define {ident.upper()}_ROWS {rows}", "",
           f"static const uint8_t {ident}_tiles[{len(ts.tiles)}][{tw * th}] = {{"]
    out += ["    {" + ", ".join(str(int(v)) for v in t.ravel()) + "}," for t in ts.tiles]
    out += ["};", "", f"static const uint16_t {ident}_map[{rows * cols}] = {{"]
    out += ["    " + ", ".join(str(int(t) | (int(f) << 14)) for t, f in zip(rt, rf)) + "," for rt, rf in zip(ts.tilemap, ts.flips)]
    out += ["};", ""]
    return "\n".join(out)


def _two_bit(ts: Tileset, order: Sequence[int]) -> List[np.ndarray]:
    if len(ts.palette) > 4:
        raise ValueError(f"2-bit tile data needs at most 4 colours (palette has {len(ts.palette)})")
    if ts.tile_size[0] != 8:
        raise ValueError("2-bit tile data needs 8-pixel-wide tiles")
    lut = np.zeros(max(4, len(ts.palette)), dtype=np.int64)
    for value, pal_index in enumerate(order):
        lut[pal_index] = value
    return [lut[t] for t in ts.tiles]


def _bits(row: np.ndarray, plane: int) -> int:
    v = 0
    for px in row:
        v = (v << 1) | ((int(px) >> plane) & 1)
    return v


def gb_2bpp(ts: Tileset) -> bytes:
    """Game Boy tile data: per row a low-bit byte then a high-bit byte; colour 0 = lightest."""
    luma = [0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] for c in ts.palette]
    order = sorted(range(len(ts.palette)), key=lambda i: -luma[i])
    out = bytearray()
    for t in _two_bit(ts, order):
        for row in t:
            out += bytes((_bits(row, 0), _bits(row, 1)))
    return bytes(out)


def nes_chr(ts: Tileset) -> bytes:
    """NES CHR tile data: 8 bytes of bit plane 0, then 8 bytes of plane 1 per tile; palette index order."""
    out = bytearray()
    for t in _two_bit(ts, list(range(len(ts.palette)))):
        out += bytes(_bits(row, 0) for row in t)
        out += bytes(_bits(row, 1) for row in t)
    return bytes(out)
