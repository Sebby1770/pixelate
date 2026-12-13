"""
Native retro file formats — files that real machines, emulators and
pixel-art editors open directly, so a conversion can leave PIXELATE and
keep living somewhere else.

=============  ======================  ===========================================
suffix         format                  what is written
=============  ======================  ===========================================
``.aseprite``  Aseprite (``.ase``)     indexed sprite, every frame + its duration
``.scr``       ZX Spectrum SCREEN$     6912 bytes: 256×192 bitmap + 32×24 attributes
``.kla``       C64 Koala Painter       10003 bytes: 160×200 multicolor bitmap
``.p8``        PICO-8 cartridge        128×128 sprite sheet + a 5-line viewer
``.iff``       Amiga IFF ILBM          planar ByteRun1; HAM6 for ``amiga-ham``
=============  ======================  ===========================================

Writers take the *logical* index map and palette that
:func:`pixelate.core.pixelate_image` leaves on ``result.info``. The ZX,
Koala and PICO-8 writers enforce their machine's rules themselves (two
colours per 8×8 cell from one BRIGHT bank, background + three per 4×8
cell, sixteen of the thirty-two PICO-8 colours), so any image can be
written; art made with the matching ``--hardware`` mode comes back
pixel-for-pixel. Every format also has a reader, which is how these files
work as *sources* (``pixelate convert screen.scr ...``).
"""

from __future__ import annotations

import re
import struct
import zlib
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple, Union

import numpy as np
from PIL import Image

from pixelate.hardware import ZX_BRIGHT, ZX_NORMAL
from pixelate.palettes import C64, PICO8

RGB = Tuple[int, int, int]
PathLike = Union[str, Path]

NATIVE_SUFFIXES: Dict[str, str] = {
    ".aseprite": "aseprite", ".ase": "aseprite",
    ".scr": "zx", ".kla": "koala", ".koa": "koala",
    ".p8": "pico8", ".iff": "ilbm", ".ilbm": "ilbm", ".lbm": "ilbm",
}

#: Display size each fixed-screen format holds (width, height).
NATIVE_SCREENS: Dict[str, Tuple[int, int]] = {"zx": (256, 192), "koala": (320, 200), "pico8": (128, 128)}

ZX_PALETTE: Tuple[RGB, ...] = tuple(ZX_NORMAL) + tuple(ZX_BRIGHT)
#: PICO-8's 16 "secret" colours (128-143), usable through the screen palette.
PICO8_SECRET: Tuple[RGB, ...] = (
    (41, 24, 20), (17, 29, 53), (66, 33, 54), (18, 83, 89),
    (116, 47, 41), (73, 51, 59), (162, 136, 121), (243, 239, 125),
    (190, 18, 80), (255, 108, 36), (168, 231, 46), (0, 181, 67),
    (6, 90, 181), (117, 70, 101), (255, 110, 89), (255, 157, 129),
)
PICO8_ALL: Tuple[RGB, ...] = tuple(PICO8) + PICO8_SECRET


def native_kind(path: PathLike) -> Optional[str]:
    """Format key for *path*'s suffix (``"zx"``, ``"aseprite"``, ...) or None."""
    return NATIVE_SUFFIXES.get(Path(path).suffix.lower())


def native_screen(path: PathLike) -> Optional[Tuple[int, int]]:
    """Fixed display size (w, h) the format at *path* holds, or None if any size works."""
    kind = native_kind(path)
    return NATIVE_SCREENS.get(kind) if kind else None


def fit_long_side(src_size: Tuple[int, int], screen: Tuple[int, int]) -> int:
    """Largest ``pixel_size`` (long side) that keeps *src_size*'s aspect inside *screen*."""
    w, h = src_size
    sw, sh = screen
    a = w / max(1, h)
    if w >= h:
        return int(max(1, min(sw, int(sh * a))))
    return int(max(1, min(sh, int(sw / a))))


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def _nearest(rgb: np.ndarray, palette: Sequence[RGB]) -> np.ndarray:
    pal = np.asarray(palette, dtype=np.int64)
    flat = np.asarray(rgb, dtype=np.int64).reshape(-1, 3)
    out = np.empty(flat.shape[0], dtype=np.int64)
    for s in range(0, flat.shape[0], 65536):
        d = ((flat[s:s + 65536, None, :] - pal[None]) ** 2).sum(-1)
        out[s:s + 65536] = d.argmin(1)
    return out.reshape(np.asarray(rgb).shape[:2])


def _place(rgb: np.ndarray, size: Tuple[int, int], what: str, hint: str,
           align: Tuple[int, int] = (1, 1)) -> np.ndarray:
    """
    Centre *rgb* on a (w, h) screen filled with its most common edge colour.
    The offset snaps to *align* so hardware cells stay on the machine's grid.
    """
    h, w = rgb.shape[:2]
    sw, sh = size
    if w > sw or h > sh:
        raise ValueError(f"{what} holds {sw}×{sh} pixels; this art is {w}×{h}. {hint}")
    if (w, h) == (sw, sh):
        return rgb
    edge = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]]).reshape(-1, 3)
    # finish partial cells by repeating the edge (as the hardware modes do),
    # so the fill colour never lands inside a cell the art already uses
    ph, pw = min(sh, -(-h // align[1]) * align[1]), min(sw, -(-w // align[0]) * align[0])
    rgb = np.pad(rgb, ((0, ph - h), (0, pw - w), (0, 0)), mode="edge")
    h, w = ph, pw
    colors, counts = np.unique(edge, axis=0, return_counts=True)
    out = np.empty((sh, sw, 3), dtype=rgb.dtype)
    out[:] = colors[counts.argmax()]
    y0 = (sh - h) // 2 // align[1] * align[1]
    x0 = (sw - w) // 2 // align[0] * align[0]
    out[y0:y0 + h, x0:x0 + w] = rgb
    return out


def _undouble(rgb: np.ndarray, max_w: int) -> np.ndarray:
    """Halve double-wide art (C64 multicolor results repeat every column)."""
    w = rgb.shape[1]
    if w <= max_w:
        return rgb
    if w % 2 == 0 and np.array_equal(rgb[:, 0::2], rgb[:, 1::2]):
        return rgb[:, 0::2]
    if w <= 2 * max_w:
        return rgb[:, 0::2]
    return rgb


def _rgb_of(indices: np.ndarray, palette: Sequence[RGB]) -> np.ndarray:
    pal = np.asarray([tuple(int(v) for v in c[:3]) for c in palette], dtype=np.uint8)
    return pal[np.asarray(indices, dtype=np.int64)]


# ---------------------------------------------------------------------------
# ZX Spectrum SCREEN$ (.scr)
# ---------------------------------------------------------------------------

def _zx_offset(y: int) -> int:
    return ((y & 0xC0) << 5) | ((y & 0x07) << 8) | ((y & 0x38) << 2)


def to_zx_scr(rgb: np.ndarray) -> bytes:
    """
    Encode RGB art (up to 256×192, centred) as a 6912-byte SCREEN$.

    Each 8×8 cell gets the ink + paper pair (both from the same BRIGHT bank)
    that best covers its pixels; ``--hardware zx`` art is reproduced exactly.
    """
    img = _place(np.asarray(rgb, dtype=np.uint8), (256, 192), "A ZX Spectrum screen",
                 "Use --hardware zx, or --pixel-size 256 (192 for portrait images).", align=(8, 8))
    pal = np.asarray(ZX_PALETTE, dtype=np.int64)
    pairs: List[Tuple[int, int]] = []
    for bank in (0, 8):
        for a in range(8):
            for b in range(a, 8):
                pairs.append((bank + a, bank + b))
    pa = np.array([p[0] for p in pairs])
    pb = np.array([p[1] for p in pairs])
    out = bytearray(6912)
    for cy in range(24):
        for cx in range(32):
            cell = img[cy * 8:cy * 8 + 8, cx * 8:cx * 8 + 8].reshape(-1, 3).astype(np.int64)
            d = ((cell[:, None, :] - pal[None]) ** 2).sum(-1)  # (64, 16)
            err = np.minimum(d[:, pa], d[:, pb]).sum(0)
            best = int(err.argmin())
            a, b = int(pa[best]), int(pb[best])
            ink_mask = d[:, b] < d[:, a]  # pixels closer to b
            if ink_mask.sum() > 32:  # paper = the colour covering more of the cell
                a, b, ink_mask = b, a, ~ink_mask
            bright = 1 if a >= 8 and a % 8 or b >= 8 and b % 8 else 0
            out[6144 + cy * 32 + cx] = (bright << 6) | ((a % 8) << 3) | (b % 8)
            bits = ink_mask.reshape(8, 8)
            for r in range(8):
                out[_zx_offset(cy * 8 + r) + cx] = int(np.packbits(bits[r])[0])
    return bytes(out)


def from_zx_scr(data: bytes) -> np.ndarray:
    """Decode a SCREEN$ (FLASH ignored) to a (192, 256, 3) RGB array."""
    if len(data) < 6912:
        raise ValueError(f"A .scr file is 6912 bytes; got {len(data)}")
    pal = np.asarray(ZX_PALETTE, dtype=np.uint8)
    out = np.empty((192, 256, 3), dtype=np.uint8)
    for y in range(192):
        row = np.frombuffer(data, dtype=np.uint8, count=32, offset=_zx_offset(y))
        bits = np.unpackbits(row).astype(bool)
        attrs = np.frombuffer(data, dtype=np.uint8, count=32, offset=6144 + (y >> 3) * 32)
        bright = ((attrs >> 6) & 1).astype(np.int64) * 8
        ink = np.repeat(bright + (attrs & 7), 8)
        paper = np.repeat(bright + ((attrs >> 3) & 7), 8)
        out[y] = pal[np.where(bits, ink, paper)]
    return out


# ---------------------------------------------------------------------------
# C64 Koala Painter (.kla)
# ---------------------------------------------------------------------------

def to_koala(rgb: np.ndarray) -> bytes:
    """
    Encode multicolor art as a Koala Painter file (load address $6000).

    Accepts the 160×200 logical image or the double-wide 320×200 result of
    ``--hardware c64-multi``. The shared background is the colour that lets
    the most cells fit; every 4×8 cell keeps its three most used others.
    """
    img = _undouble(np.asarray(rgb, dtype=np.uint8), 160)
    img = _place(img, (160, 200), "A Koala Painter picture",
                 "Use --hardware c64-multi (or --pixel-size 320 for landscape art).", align=(4, 8))
    idx = _nearest(img, C64)
    counts = np.bincount(idx.ravel(), minlength=16)
    # background: the colour that leaves the fewest cells needing > 3 others
    present = np.zeros((1000, 16), dtype=bool)
    cells = idx.reshape(25, 8, 40, 4).transpose(0, 2, 1, 3).reshape(1000, 32)
    present[np.repeat(np.arange(1000), 32), cells.ravel()] = True
    over = ((present.sum(1)[:, None] - present) > 3).sum(0)
    bg = int(np.lexsort((-counts, over))[0])
    pal = np.asarray(C64, dtype=np.int64)
    bitmap, screen, color = bytearray(8000), bytearray(1000), bytearray(1000)
    for cy in range(25):
        for cx in range(40):
            cell = idx[cy * 8:cy * 8 + 8, cx * 4:cx * 4 + 4]
            c = np.bincount(cell.ravel(), minlength=16)
            c[bg] = 0
            top = [int(i) for i in np.argsort(-c, kind="stable")[:3] if c[i] > 0]
            while len(top) < 3:
                top.append(bg if not top else top[-1])
            slots = [bg] + top  # bit pairs 00, 01, 10, 11
            spal = pal[slots]
            src = img[cy * 8:cy * 8 + 8, cx * 4:cx * 4 + 4].reshape(-1, 3).astype(np.int64)
            exact = np.array([slots.index(int(v)) if int(v) in slots else -1 for v in cell.ravel()])
            near = ((src[:, None, :] - spal[None]) ** 2).sum(-1).argmin(1)
            code = np.where(exact >= 0, exact, near).reshape(8, 4)
            base = (cy * 40 + cx) * 8
            for r in range(8):
                q = code[r]
                bitmap[base + r] = int((q[0] << 6) | (q[1] << 4) | (q[2] << 2) | q[3])
            screen[cy * 40 + cx] = (slots[1] << 4) | slots[2]
            color[cy * 40 + cx] = slots[3]
    return b"\x00\x60" + bytes(bitmap) + bytes(screen) + bytes(color) + bytes([bg])


def from_koala(data: bytes) -> np.ndarray:
    """Decode a Koala picture to its (200, 160, 3) logical RGB array."""
    if len(data) >= 10003:
        data = data[2:]
    elif len(data) != 10001:
        raise ValueError(f"A Koala file is 10003 bytes; got {len(data)}")
    pal = np.asarray(C64, dtype=np.uint8)
    bitmap = np.frombuffer(data, dtype=np.uint8, count=8000)
    screen = np.frombuffer(data, dtype=np.uint8, count=1000, offset=8000)
    color = np.frombuffer(data, dtype=np.uint8, count=1000, offset=9000)
    bg = data[10000] & 15
    out = np.empty((200, 160, 3), dtype=np.uint8)
    for cell in range(1000):
        cy, cx = divmod(cell, 40)
        slots = [bg, screen[cell] >> 4, screen[cell] & 15, color[cell] & 15]
        for r in range(8):
            byte = int(bitmap[cell * 8 + r])
            for p in range(4):
                out[cy * 8 + r, cx * 4 + p] = pal[slots[(byte >> (6 - 2 * p)) & 3]]
    return out


# ---------------------------------------------------------------------------
# PICO-8 cartridge (.p8)
# ---------------------------------------------------------------------------

def pico8_slots(colors: Sequence[RGB]) -> Tuple[List[int], Dict[int, int]]:
    """
    Map *colors* onto PICO-8: returns (slot per colour, {slot: secret colour id}).

    Each colour snaps to the nearest of the 32 PICO-8 colours; standard
    colours keep their own slot and secret colours (128-143) borrow free
    slots through the screen palette. More than 16 distinct colours fall
    back to the standard 16.
    """
    ids = [int(i) for i in _nearest(np.asarray(colors, dtype=np.int64).reshape(-1, 1, 3), PICO8_ALL).ravel()]
    if len(set(ids)) > 16:
        ids = [int(i) for i in _nearest(np.asarray(colors, dtype=np.int64).reshape(-1, 1, 3), PICO8).ravel()]
    used = {i for i in ids if i < 16}
    free = [s for s in range(16) if s not in used]
    remap: Dict[int, int] = {}
    screen: Dict[int, int] = {}
    for i in ids:
        if i >= 16 and i not in remap:
            slot = free.pop(0)
            remap[i] = slot
            screen[slot] = 128 + (i - 16)
    return [remap.get(i, i) for i in ids], screen


def to_pico8(indices: np.ndarray, palette: Sequence[RGB], name: str = "pixelate") -> str:
    """Write art (up to 128×128, centred) as a ``.p8`` cartridge that shows it."""
    rgb = _place(_rgb_of(indices, palette), (128, 128), "A PICO-8 sprite sheet",
                 "Use --pixel-size 128 (the pico8-postcard preset does).")
    colors, inverse = np.unique(rgb.reshape(-1, 3), axis=0, return_inverse=True)
    slots, screen = pico8_slots([(int(c[0]), int(c[1]), int(c[2])) for c in colors])
    grid = np.asarray(slots, dtype=np.int64)[inverse.reshape(-1)].reshape(128, 128)
    title = re.sub(r"[^a-z0-9 _.-]", "", name.lower())[:30] or "pixelate"
    lua = [f"-- {title}", "-- made with pixelate", "palt(0,false)"]
    lua += [f"pal({s},{c},1)" for s, c in sorted(screen.items())]
    lua += ["cls()", "spr(0,0,0,16,16)", "::_:: flip() goto _"]
    gfx = ["".join("0123456789abcdef"[v] for v in row) for row in grid]
    return "\n".join(["pico-8 cartridge // http://www.pico-8.com", "version 41", "__lua__",
                      *lua, "__gfx__", *gfx, ""])


def from_pico8(text: str) -> np.ndarray:
    """Decode a ``.p8`` sprite sheet (with any ``pal(slot, c, 1)`` screen palette)."""
    lines = text.splitlines()
    try:
        start = lines.index("__gfx__") + 1
    except ValueError as exc:
        raise ValueError("No __gfx__ section in this .p8 file") from exc
    rows = []
    for line in lines[start:start + 128]:
        if line.startswith("__") and line.endswith("__"):
            break
        rows.append([int(ch, 16) for ch in line.strip()[:128].ljust(128, "0")])
    rows += [[0] * 128] * (128 - len(rows))
    colors = list(PICO8)
    lua = "\n".join(lines[:start])
    for slot, c in re.findall(r"pal\(\s*(\d+)\s*,\s*(\d+)\s*,\s*1\s*\)", lua):
        s, c_ = int(slot), int(c)
        if 0 <= s < 16:
            colors[s] = PICO8_SECRET[c_ - 128] if 128 <= c_ < 144 else PICO8[c_ % 16]
    return np.asarray(colors, dtype=np.uint8)[np.asarray(rows, dtype=np.int64)]


# ---------------------------------------------------------------------------
# Amiga IFF ILBM (.iff)
# ---------------------------------------------------------------------------

def byterun1_encode(row: bytes) -> bytes:
    """PackBits / ByteRun1 compression of one row."""
    out = bytearray()
    i, n = 0, len(row)
    while i < n:
        j = i
        while j + 1 < n and row[j + 1] == row[i] and j - i < 127:
            j += 1
        if j > i:  # run of j - i + 1 equal bytes
            out += bytes([257 - (j - i + 1), row[i]])
            i = j + 1
            continue
        j = i + 1
        while j < n and j - i < 128 and not (j + 1 < n and row[j] == row[j + 1]):
            j += 1
        out += bytes([j - i - 1]) + row[i:j]
        i = j
    return bytes(out)


def byterun1_decode(data: bytes, pos: int, size: int) -> Tuple[bytes, int]:
    """Decode *size* bytes of ByteRun1 starting at *pos*; returns (bytes, new pos)."""
    out = bytearray()
    while len(out) < size:
        n = data[pos]
        pos += 1
        if n < 128:
            out += data[pos:pos + n + 1]
            pos += n + 1
        elif n > 128:
            out += bytes([data[pos]]) * (257 - n)
            pos += 1
    return bytes(out[:size]), pos


def _ham_encode(rgb: np.ndarray, base: Sequence[RGB]) -> np.ndarray:
    """HAM6 control+value codes reproducing *rgb* (4-bit levels) from *base*."""
    lv = np.round(np.asarray(rgb, dtype=np.float64) / 17.0).astype(np.int64)
    base_lv = np.round(np.asarray(base, dtype=np.float64) / 17.0).astype(np.int64)
    lookup = {tuple(int(v) for v in c): i for i, c in enumerate(base_lv)}
    h, w = lv.shape[:2]
    codes = np.zeros((h, w), dtype=np.int64)
    ctrl = (2, 3, 1)  # modify red, green, blue
    for y in range(h):
        prev = base_lv[0].copy()
        for x in range(w):
            c = lv[y, x]
            key = (int(c[0]), int(c[1]), int(c[2]))
            if key in lookup:
                codes[y, x] = lookup[key]
                prev = base_lv[lookup[key]].copy()
                continue
            diff = np.nonzero(c != prev)[0]
            if len(diff) <= 1:
                ch = int(diff[0]) if len(diff) else 2
                codes[y, x] = (ctrl[ch] << 4) | int(c[ch])
                prev = c.copy()
                continue
            # not reachable in one step: best of base colours / one-channel edits
            cands = [(int(((base_lv[i] - c) ** 2).sum()), i, base_lv[i]) for i in range(len(base_lv))]
            for ch in range(3):
                alt = prev.copy()
                alt[ch] = c[ch]
                cands.append((int(((alt - c) ** 2).sum()), (ctrl[ch] << 4) | int(c[ch]), alt))
            _, code, col = min(cands, key=lambda t: t[0])
            codes[y, x] = code
            prev = np.asarray(col).copy()
    return codes


def _ham_decode(values: np.ndarray, cmap: np.ndarray, planes: int) -> np.ndarray:
    vbits = planes - 2
    h, w = values.shape
    out = np.empty((h, w, 3), dtype=np.uint8)
    for y in range(h):
        prev = cmap[0].astype(np.int64).copy()
        for x in range(w):
            v = int(values[y, x])
            c, val = v >> vbits, v & ((1 << vbits) - 1)
            if c == 0:
                prev = cmap[val % len(cmap)].astype(np.int64).copy()
            else:
                full = val * 17 if vbits == 4 else (val << 2) | (val >> 4)
                prev[{1: 2, 2: 0, 3: 1}[c]] = full
            out[y, x] = prev
    return out


def to_ilbm(indices: np.ndarray, palette: Sequence[RGB], *, ham_base: Optional[Sequence[RGB]] = None,
            compress: bool = True) -> bytes:
    """
    Write an IFF ILBM (DeluxePaint) picture: 1-8 bitplanes, or HAM6 (CAMG
    0x800, 6 planes) when *ham_base* — the 16 HAM base colours — is given.
    """
    idx = np.asarray(indices, dtype=np.int64)
    h, w = idx.shape
    if ham_base is not None:
        values = _ham_encode(_rgb_of(idx, palette), ham_base)
        planes = 6
        cmap: List[RGB] = [(int(c[0]), int(c[1]), int(c[2])) for c in ham_base][:16]
        cmap += [(0, 0, 0)] * (16 - len(cmap))
    else:
        n = len(palette)
        if n > 256:
            raise ValueError("ILBM holds at most 256 colours (8 bitplanes)")
        planes = max(1, int(np.ceil(np.log2(max(2, n)))))
        values = idx
        cmap = [(int(c[0]), int(c[1]), int(c[2])) for c in palette]
        cmap += [(0, 0, 0)] * ((1 << planes) - n)
    row_bytes = ((w + 15) // 16) * 2
    body = bytearray()
    padded = np.zeros((h, row_bytes * 8), dtype=np.int64)
    padded[:, :w] = values
    for y in range(h):
        for p in range(planes):
            raw = np.packbits(((padded[y] >> p) & 1).astype(np.uint8)).tobytes()
            body += byterun1_encode(raw) if compress else raw

    def chunk(tag: bytes, data: bytes) -> bytes:
        return tag + struct.pack(">I", len(data)) + data + (b"\x00" if len(data) % 2 else b"")

    bmhd = struct.pack(">HHhhBBBBHBBhh", w, h, 0, 0, planes, 0, 1 if compress else 0, 0, 0, 1, 1, w, h)
    parts = chunk(b"BMHD", bmhd) + chunk(b"CMAP", bytes(v for c in cmap for v in c))
    if ham_base is not None:
        parts += chunk(b"CAMG", struct.pack(">I", 0x800))
    parts += chunk(b"BODY", bytes(body))
    return b"FORM" + struct.pack(">I", 4 + len(parts)) + b"ILBM" + parts


def from_ilbm(data: bytes) -> np.ndarray:
    """Decode an ILBM (1-8 planes, EHB, HAM6 / HAM8, ByteRun1, mask plane) to RGB."""
    if data[:4] != b"FORM" or data[8:12] not in (b"ILBM", b"PBM "):
        raise ValueError("Not an IFF ILBM picture")
    pbm = data[8:12] == b"PBM "
    pos, end = 12, 8 + struct.unpack(">I", data[4:8])[0]
    bmhd: Optional[tuple] = None
    cmap = np.zeros((0, 3), dtype=np.uint8)
    camg = 0
    body = b""
    while pos + 8 <= min(end, len(data)):
        tag, size = data[pos:pos + 4], struct.unpack(">I", data[pos + 4:pos + 8])[0]
        chunk = data[pos + 8:pos + 8 + size]
        if tag == b"BMHD":
            bmhd = struct.unpack(">HHhhBBBBHBBhh", chunk[:20])
        elif tag == b"CMAP":
            cmap = np.frombuffer(chunk[:size - size % 3], dtype=np.uint8).reshape(-1, 3)
        elif tag == b"CAMG":
            camg = struct.unpack(">I", chunk[:4])[0]
        elif tag == b"BODY":
            body = chunk
        pos += 8 + size + (size & 1)
    if bmhd is None:
        raise ValueError("ILBM without a BMHD header")
    w, h, _, _, planes, masking, comp = bmhd[:7]
    if planes > 8 and not pbm:
        raise ValueError(f"{planes}-bitplane (deep) ILBM is not supported")
    values = np.zeros((h, w), dtype=np.int64)
    bpos = 0
    if pbm:  # chunky 8-bit (DeluxePaint PC)
        rb = w + (w & 1)
        for y in range(h):
            row, bpos = byterun1_decode(body, bpos, rb) if comp else (body[bpos:bpos + rb], bpos + rb)
            values[y] = np.frombuffer(row, dtype=np.uint8)[:w]
    else:
        rb = ((w + 15) // 16) * 2
        stored = planes + (1 if masking == 1 else 0)
        for y in range(h):
            for p in range(stored):
                row, bpos = byterun1_decode(body, bpos, rb) if comp else (body[bpos:bpos + rb], bpos + rb)
                if p < planes:
                    bits = np.unpackbits(np.frombuffer(row, dtype=np.uint8))[:w].astype(np.int64)
                    values[y] |= bits << p
    if camg & 0x800 and planes in (6, 8):
        return _ham_decode(values, cmap if len(cmap) else np.zeros((16, 3), np.uint8), planes)
    if camg & 0x80 and len(cmap) >= 32:  # Extra Half-Brite
        cmap = np.concatenate([cmap[:32], cmap[:32] // 2])
    if len(cmap) == 0:
        cmap = np.stack([np.linspace(0, 255, 1 << planes).astype(np.uint8)] * 3, axis=1)
    return cmap[np.clip(values, 0, len(cmap) - 1)]


# ---------------------------------------------------------------------------
# Aseprite (.aseprite / .ase)
# ---------------------------------------------------------------------------

def _ase_chunk(kind: int, payload: bytes) -> bytes:
    return struct.pack("<IH", 6 + len(payload), kind) + payload


def to_aseprite(frames: Sequence[np.ndarray], palette: Sequence[RGB], durations: Optional[Sequence[int]] = None,
                *, transparent: Optional[Sequence[Optional[np.ndarray]]] = None, layer: str = "pixelate",
                grid: int = 8) -> bytes:
    """
    Write an indexed-colour Aseprite file: one layer, one cel per frame,
    the palette, and each frame's duration (ms). *transparent* (one bool
    mask per frame) becomes Aseprite's transparent palette entry.
    """
    frames = [np.asarray(f, dtype=np.int64) for f in frames]
    if not frames:
        raise ValueError("No frames to write")
    h, w = frames[0].shape
    if any(f.shape != (h, w) for f in frames):
        raise ValueError("Every frame must be the same size")
    pal = [tuple(int(v) for v in c[:3]) for c in palette]
    masks = list(transparent) if transparent is not None else [None] * len(frames)
    has_alpha = any(m is not None and bool(np.any(m)) for m in masks)
    if len(pal) > 256 or (has_alpha and len(pal) > 255):
        raise ValueError("Aseprite indexed sprites hold at most 256 colours")
    opaque_bg = len(pal) == 256  # no spare entry: use a Background layer instead
    t_index = 0 if opaque_bg else len(pal)
    entries = pal + ([] if opaque_bg else [(0, 0, 0)])
    durs = list(durations or [100])
    durs = [max(1, min(65535, int(durs[i] if i < len(durs) else durs[-1]))) for i in range(len(frames))]

    pal_chunk = struct.pack("<III8x", len(entries), 0, len(entries) - 1) + b"".join(
        struct.pack("<HBBBB", 0, r, g, b, 0 if (i == t_index and not opaque_bg) else 255)
        for i, (r, g, b) in enumerate(entries)
    )
    name = layer.encode("utf-8")
    flags = 1 | 2 | (8 if opaque_bg else 0)  # visible, editable, background
    layer_chunk = struct.pack("<HHHHHHB3x", flags, 0, 0, 0, 0, 0, 255) + struct.pack("<H", len(name)) + name

    body = bytearray()
    for i, f in enumerate(frames):
        px = f.astype(np.uint8)
        m = masks[i] if i < len(masks) else None
        if m is not None and not opaque_bg:
            px = np.where(np.asarray(m, dtype=bool), t_index, px).astype(np.uint8)
        cel = struct.pack("<HhhBHh5xHH", 0, 0, 0, 255, 2, 0, w, h) + zlib.compress(px.tobytes(), 9)
        chunks = [_ase_chunk(0x2019, pal_chunk), _ase_chunk(0x2004, layer_chunk)] if i == 0 else []
        chunks.append(_ase_chunk(0x2005, cel))
        data = b"".join(chunks)
        body += struct.pack("<IHHH2xI", 16 + len(data), 0xF1FA, len(chunks), durs[i], len(chunks)) + data

    header = struct.pack(
        "<IHHHHHIHIIB3xHBBhhHH84x",
        128 + len(body), 0xA5E0, len(frames), w, h, 8, 1, durs[0], 0, 0,
        t_index, len(entries) % 256, 1, 1, 0, 0, grid, grid,
    )
    return header + bytes(body)


def from_aseprite(data: bytes) -> Tuple[List[Image.Image], List[int]]:
    """
    Read an Aseprite file (RGBA, grayscale or indexed; compressed, raw and
    linked cels; visible layers composited in order) into RGBA frames.
    """
    if len(data) < 128:
        raise ValueError("Truncated Aseprite file")
    (_, magic, nframes, w, h, depth, flags, _, _, _, t_index, _ncolors,
     _pw, _ph, _gx, _gy, _gw, _gh) = struct.unpack_from("<IHHHHHIHIIB3xHBBhhHH", data, 0)
    if magic != 0xA5E0:
        raise ValueError("Not an Aseprite file")
    palette = np.zeros((256, 4), dtype=np.uint8)
    palette[:, 3] = 255
    layers: List[Dict[str, int]] = []
    cels: Dict[Tuple[int, int], Tuple[int, int, int, np.ndarray]] = {}
    frames: List[Image.Image] = []
    durations: List[int] = []
    pos = 128
    for fi in range(nframes):
        fsize, fmagic, old_n, dur, new_n = struct.unpack_from("<IHHH2xI", data, pos)
        if fmagic != 0xF1FA:
            raise ValueError("Corrupt Aseprite frame")
        n = new_n or old_n
        cpos = pos + 16
        frame_cels: List[Tuple[int, int, int, int, np.ndarray]] = []
        for _ in range(n):
            csize, ctype = struct.unpack_from("<IH", data, cpos)
            p = cpos + 6
            if ctype == 0x2019:
                count, first, last = struct.unpack_from("<III", data, p)
                q = p + 20
                for k in range(first, last + 1):
                    eflags, r, g, b, a = struct.unpack_from("<HBBBB", data, q)
                    q += 6
                    if eflags & 1:
                        q += 2 + struct.unpack_from("<H", data, q)[0]
                    if k < 256:
                        palette[k] = (r, g, b, a)
            elif ctype in (0x0004, 0x0011) and not any(palette[:, :3].ravel()):
                packets = struct.unpack_from("<H", data, p)[0]
                q, k = p + 2, 0
                for _ in range(packets):
                    k += data[q]
                    cnt = data[q + 1] or 256
                    q += 2
                    for _ in range(cnt):
                        rgb = data[q:q + 3]
                        if ctype == 0x0011:
                            rgb = bytes(min(255, v * 4) for v in rgb)
                        if k < 256:
                            palette[k, :3] = tuple(rgb)
                        k += 1
                        q += 3
            elif ctype == 0x2004:
                lflags, ltype, _child, _dw, _dh, blend, opacity = struct.unpack_from("<HHHHHHB", data, p)
                layers.append({"flags": lflags, "type": ltype, "opacity": opacity if flags & 1 else 255})
            elif ctype == 0x2005:
                li, x, y, opacity, ctype2, _z = struct.unpack_from("<HhhBHh", data, p)
                q = p + 16
                if ctype2 == 1:  # linked
                    src = struct.unpack_from("<H", data, q)[0]
                    if (src, li) in cels:
                        sx, sy, sop, arr = cels[(src, li)]
                        frame_cels.append((li, sx, sy, sop, arr))
                        cels[(fi, li)] = (sx, sy, sop, arr)
                elif ctype2 in (0, 2):
                    cw, ch = struct.unpack_from("<HH", data, q)
                    raw = data[q + 4:cpos + csize]
                    if ctype2 == 2:
                        raw = zlib.decompress(raw)
                    bpp = {32: 4, 16: 2, 8: 1}[depth]
                    arr = np.frombuffer(raw[:cw * ch * bpp], dtype=np.uint8).reshape(ch, cw, bpp)
                    frame_cels.append((li, x, y, opacity, arr))
                    cels[(fi, li)] = (x, y, opacity, arr)
            cpos += csize
        canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        for li, x, y, opacity, arr in sorted(frame_cels, key=lambda t: t[0]):
            layer_info = layers[li] if li < len(layers) else {"flags": 1, "type": 0, "opacity": 255}
            if not layer_info["flags"] & 1 or layer_info["type"] != 0:
                continue
            if depth == 32:
                rgba = arr.copy()
            elif depth == 16:
                rgba = np.concatenate([np.repeat(arr[..., :1], 3, axis=2), arr[..., 1:2]], axis=2)
            else:
                rgba = palette[arr[..., 0]].copy()
                if not layer_info["flags"] & 8:
                    rgba[arr[..., 0] == t_index, 3] = 0
            alpha = rgba[..., 3].astype(np.float64) * (opacity / 255.0) * (layer_info["opacity"] / 255.0)
            rgba[..., 3] = np.round(alpha).astype(np.uint8)
            layer_img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            layer_img.paste(Image.fromarray(np.ascontiguousarray(rgba)), (x, y))
            canvas = Image.alpha_composite(canvas, layer_img)
        frames.append(canvas)
        durations.append(int(dur) or 100)
        pos += fsize
    return frames, durations


# ---------------------------------------------------------------------------
# dispatch
# ---------------------------------------------------------------------------

def encode_native(
    path: PathLike,
    frames: Sequence[np.ndarray],
    palette: Sequence[RGB],
    *,
    durations: Optional[Sequence[int]] = None,
    transparent: Optional[Sequence[Optional[np.ndarray]]] = None,
    ham_base: Optional[Sequence[RGB]] = None,
) -> bytes:
    """Encode logical index-map *frames* for the format named by *path*'s suffix."""
    kind = native_kind(path)
    if kind is None:
        raise ValueError(f"'{Path(path).suffix}' is not a native retro format")
    if kind == "aseprite":
        return to_aseprite(frames, palette, durations, transparent=transparent)
    first = np.asarray(frames[0], dtype=np.int64)
    if kind == "zx":
        return to_zx_scr(_rgb_of(first, palette))
    if kind == "koala":
        return to_koala(_rgb_of(first, palette))
    if kind == "pico8":
        return to_pico8(first, palette, name=Path(path).stem).encode("utf-8")
    return to_ilbm(first, palette, ham_base=ham_base)


def save_native(path: PathLike, frames: Sequence[np.ndarray], palette: Sequence[RGB], **kwargs) -> Path:
    """Write :func:`encode_native` output to *path* (parents created)."""
    p = Path(path)
    data = encode_native(p, frames, palette, **kwargs)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return p


def read_native(path: PathLike) -> Tuple[List[Image.Image], List[int]]:
    """Decode a native file into display frames (RGB / RGBA) and durations (ms)."""
    p = Path(path)
    kind = native_kind(p)
    data = p.read_bytes()
    if kind == "aseprite":
        frames, durations = from_aseprite(data)
        return frames, durations
    if kind == "zx":
        arr = from_zx_scr(data)
    elif kind == "koala":
        arr = np.repeat(from_koala(data), 2, axis=1)  # double-wide pixels
    elif kind == "pico8":
        arr = from_pico8(data.decode("utf-8", errors="replace"))
    elif kind == "ilbm":
        arr = from_ilbm(data)
    else:
        raise ValueError(f"'{p.suffix}' is not a native retro format")
    return [Image.fromarray(np.ascontiguousarray(arr))], [100]


def open_image(src: PathLike) -> Image.Image:
    """``Image.open`` that also understands the native formats (first frame)."""
    if native_kind(src):
        frames, durations = read_native(src)
        img = frames[0]
        img.info["duration"] = durations[0]
        return img
    return Image.open(src)
