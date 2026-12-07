"""3.3: tilesets (flip-aware dedupe, budgets, 2bpp / CHR), frame sequences."""

import json

import numpy as np
import pytest
from click.testing import CliRunner
from PIL import Image

from pixelate import pixelate_animation
from pixelate.cli import cli
from pixelate.tiles import (
    FLIP_H,
    build_tileset,
    gb_2bpp,
    nes_chr,
    tilemap_c,
    tilemap_csv,
    tilemap_json,
)

PAL4 = [(255, 255, 255), (170, 170, 170), (85, 85, 85), (0, 0, 0)]


def _tile(seed):
    return np.random.default_rng(seed).integers(0, 4, size=(8, 8))


def _scene():
    a, b, c = _tile(1), _tile(2), _tile(3)
    rows = [
        [a, b, a[:, ::-1], c],
        [c[::-1, :], a, b[::-1, ::-1], a],
    ]
    return np.block(rows)


def test_flip_aware_dedupe_and_exact_rebuild():
    idx = _scene()
    ts = build_tileset(idx, PAL4)
    assert len(ts.tiles) == 3 and ts.tilemap.shape == (2, 4)
    assert np.array_equal(ts.render_indices(), idx)
    assert int(ts.flips[0, 2]) == FLIP_H
    plain = build_tileset(idx, PAL4, flips=False)
    assert len(plain.tiles) == 6 and np.array_equal(plain.render_indices(), idx)
    assert sum(ts.uses) == 8 and ts.limits()["NES (one pattern table)"]


def test_padding_and_tall_tiles():
    idx = _scene()[:, :29]  # not a multiple of 8
    ts = build_tileset(idx, PAL4, tile=(8, 16))
    assert ts.tile_size == (8, 16) and ts.tilemap.shape == (1, 4)
    assert np.array_equal(ts.render_indices()[:, :29], idx)


def test_max_tiles_folds_least_used():
    rng = np.random.default_rng(0)
    base = [_tile(s) for s in range(4)]
    cells = [[base[0], base[0], base[1], base[2]], [base[0], base[1], base[3], base[0]]]
    idx = np.block(cells)
    ts = build_tileset(idx, PAL4, max_tiles=2)
    assert len(ts.tiles) == 2 and ts.merged == 2
    rebuilt = ts.render_indices()
    assert np.array_equal(rebuilt[:8, :16], idx[:8, :16])  # the kept tiles are untouched
    assert rebuilt.shape == idx.shape
    with pytest.raises(ValueError):
        build_tileset(idx, PAL4, max_tiles=0)
    del rng


def test_gb_2bpp_and_nes_chr_bytes():
    row = np.array([0, 1, 2, 3, 0, 1, 2, 3])
    tile = np.tile(row, (8, 1))
    ts = build_tileset(tile, PAL4)
    gb = gb_2bpp(ts)
    assert len(gb) == 16 and gb[:2] == bytes((0x55, 0x33))  # low plane, high plane
    chr_ = nes_chr(ts)
    assert len(chr_) == 16 and chr_[:8] == bytes([0x55] * 8) and chr_[8:] == bytes([0x33] * 8)
    dark_first = build_tileset(tile, PAL4[::-1])  # GB colour 0 must still be the lightest
    assert gb_2bpp(dark_first)[:2] == bytes((0xAA, 0xCC))
    with pytest.raises(ValueError):
        gb_2bpp(build_tileset(tile, PAL4 + [(1, 2, 3)]))


def test_tilemap_exports():
    ts = build_tileset(_scene(), PAL4)
    doc = json.loads(tilemap_json(ts))
    assert doc["format"] == "pixelate-tilemap" and len(doc["tiles"]) == 3 and doc["map"][0][2] == doc["map"][0][0]
    csv = tilemap_csv(ts).strip().split("\n")
    assert len(csv) == 2 and int(csv[0].split(",")[2]) == (1 | (1 << 31))
    assert "tilemap_tiles[3][64]" in tilemap_c(ts) and ts.sheet(cols=2).size == (16, 16)


def test_frame_sequence_animation(tmp_path):
    files = []
    for k in range(4):
        p = tmp_path / f"f{k:02d}.png"
        Image.new("RGB", (32, 24), (k * 60, 120, 255 - k * 60)).save(p)
        files.append(str(p))
    frames, durations = pixelate_animation(files, palette="pico8", pixel_size=16, upscale=1, frame_duration=80)
    assert len(frames) == 4 and durations == [80] * 4


def test_cli_tiles_and_frames(tmp_path):
    src = tmp_path / "scene.png"
    Image.fromarray(np.asarray(PAL4, dtype=np.uint8)[_scene()]).save(src)
    r = CliRunner().invoke(cli, ["tiles", str(src), "--no-convert", "-o", str(tmp_path / "t.png"), "--map", str(tmp_path / "m.json"),
                                 "--chr", str(tmp_path / "t.chr"), "--2bpp", str(tmp_path / "t.2bpp"), "--preview", str(tmp_path / "p.png")])
    assert r.exit_code == 0, r.output
    assert "3 unique of 8 cells" in r.output and (tmp_path / "t.chr").stat().st_size == 48
    assert np.array_equal(np.asarray(Image.open(tmp_path / "p.png").convert("RGB")), np.asarray(Image.open(src).convert("RGB")))
    photo = tmp_path / "photo.png"
    Image.fromarray(np.random.default_rng(2).integers(0, 255, (60, 80, 3), dtype=np.uint8)).save(photo)
    r = CliRunner().invoke(cli, ["tiles", str(photo), "--palette", "gameboy", "--pixel-size", "64", "--max-tiles", "20",
                                 "--2bpp", str(tmp_path / "g.2bpp"), "-o", str(tmp_path / "g.png")])
    assert r.exit_code == 0, r.output
    size = (tmp_path / "g.2bpp").stat().st_size
    assert size % 16 == 0 and 0 < size <= 20 * 16  # never more tiles than the budget
    bad = CliRunner().invoke(cli, ["tiles", str(photo), "--palette", "pico8", "--chr", str(tmp_path / "x.chr")])
    assert bad.exit_code != 0 and "at most 4" in bad.output
    for k in range(3):
        Image.new("RGB", (20, 20), (k * 90, 30, 200)).save(tmp_path / f"frame{k}.png")
    out = tmp_path / "anim.gif"
    r = CliRunner().invoke(cli, ["frames", str(tmp_path / "frame0.png"), str(tmp_path / "frame1.png"), str(tmp_path / "frame2.png"),
                                 "-o", str(out), "--fps", "5", "--palette", "pico8", "--pixel-size", "16"])
    assert r.exit_code == 0, r.output
    gif = Image.open(out)
    assert gif.n_frames == 3 and gif.info.get("duration") == 200
