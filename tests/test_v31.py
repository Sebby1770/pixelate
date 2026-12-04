"""3.1: perceptual scoring, dither=auto, analyze, unscale, mode downscale."""

import json

import numpy as np
import pytest
from click.testing import CliRunner
from PIL import Image

from pixelate import pixelate_image
from pixelate.cli import cli
from pixelate.core import DITHER_INFO_KEY, HARDWARE_INFO_KEY
from pixelate.dithering import dither_image, dither_indices
from pixelate.palettes import get_palette
from pixelate.quality import AUTO_CANDIDATES, auto_dither, eye_blur, perceived_error, rank
from pixelate.unscale import detect_scale, mode_resize, unscale


def _photo(w=80, h=56):
    x = np.linspace(0, 255, w)
    y = np.linspace(0, 255, h)
    arr = np.zeros((h, w, 3))
    arr[..., 0] = x[None, :]
    arr[..., 1] = y[:, None]
    arr[..., 2] = 255 - x[None, :] * 0.6
    return arr


def _sprite(w=7, h=5, seed=0):
    rng = np.random.default_rng(seed)
    pal = np.array(get_palette("pico8"), dtype=np.uint8)
    return pal[rng.integers(0, 16, size=(h, w))]


def test_perceived_error_basics():
    a = _photo()
    assert perceived_error(a, a) == 0
    checker = (np.indices((16, 16)).sum(axis=0) % 2 * 255)[..., None].repeat(3, axis=2).astype(float)
    mid = np.full_like(checker, 188.0)  # sRGB of 50% linear grey
    black = np.zeros_like(checker)
    assert perceived_error(checker, mid) < 3 < perceived_error(checker, black)
    assert eye_blur(a, 0).shape == a.shape
    with pytest.raises(ValueError):
        perceived_error(a, a[:10])


def test_auto_dither_picks_the_lowest_score():
    pal = np.array(get_palette("pico8"), dtype=float)
    idx, name, scores = auto_dither(_photo(), pal)
    assert name in AUTO_CANDIDATES and set(scores) == set(AUTO_CANDIDATES)
    assert scores[name] == min(scores.values())
    assert idx.shape == (56, 80) and idx.max() < 16
    assert np.array_equal(dither_indices(_photo(), pal, "auto"), idx.astype(np.uint8))
    assert dither_image(_photo(), pal, "auto").shape == (56, 80, 3)


def test_pipeline_auto_dither_and_hardware_auto():
    img = Image.fromarray(_photo().astype(np.uint8))
    out = pixelate_image(img, palette="gameboy", dither="auto", pixel_size=40, upscale=1)
    assert out.info[DITHER_INFO_KEY] in AUTO_CANDIDATES
    hw = pixelate_image(img, hardware="zx", dither="auto", pixel_size=48, upscale=1)
    assert hw.info[HARDWARE_INFO_KEY]["dither"] in ("none", "floyd", "pattern")
    assert hw.info[DITHER_INFO_KEY] == hw.info[HARDWARE_INFO_KEY]["dither"]
    assert pixelate_image(img, palette="gameboy", dither="floyd", upscale=1).info[DITHER_INFO_KEY] == "floyd"


def test_rank_sorts_and_supports_hardware():
    img = Image.fromarray(_photo().astype(np.uint8))
    rows = rank(img, ["gameboy", "pico8", "hw:c64"], ["none", "floyd"], pixel_size=32)
    assert len(rows) == 6
    assert [r["score"] for r in rows] == sorted(r["score"] for r in rows)
    assert {r["palette"] for r in rows} == {"gameboy", "pico8", "hw:c64"}
    assert rows[0]["palette"] != "gameboy"  # 4 greens can't beat 16 colours on a rainbow


@pytest.mark.parametrize("scale,crop", [(4, 1), (3, 0), (8, 5), (2, 1)])
def test_detect_scale_and_unscale_round_trip(scale, crop):
    sprite = _sprite(9, 6, seed=scale)
    big = Image.fromarray(sprite).resize((9 * scale, 6 * scale), Image.Resampling.NEAREST)
    big = big.crop((crop, crop, big.width, big.height))
    det = detect_scale(big)
    assert det["scale_x"] == det["scale_y"] == scale
    expected_off = (scale - crop) % scale
    assert det["offset_x"] == det["offset_y"] == expected_off
    for method in ("mode", "center"):
        restored, _ = unscale(big, method=method)
        assert np.array_equal(np.asarray(restored.convert("RGB")), sprite)


def test_unscale_mode_survives_specks_and_alpha():
    sprite = _sprite(6, 4, seed=9)
    rgba = np.dstack([sprite, np.full(sprite.shape[:2], 255, dtype=np.uint8)])
    rgba[0, 0, 3] = 0
    big = np.asarray(Image.fromarray(rgba, "RGBA").resize((24, 16), Image.Resampling.NEAREST)).copy()
    big[1, 1, :3] = (1, 2, 3)  # a JPEG-ish speck inside one block
    restored, det = unscale(Image.fromarray(big, "RGBA"), scale=4)
    assert det["scale_x"] == 4 and restored.mode == "RGBA"
    assert np.array_equal(np.asarray(restored), rgba)


def test_flat_and_unscaled_images():
    flat = Image.new("RGB", (20, 10), (5, 6, 7))
    assert detect_scale(flat)["scale_x"] == 1
    noise = Image.fromarray(np.random.default_rng(1).integers(0, 256, (30, 30, 3), dtype=np.uint8))
    assert detect_scale(noise)["scale_x"] == 1
    with pytest.raises(ValueError):
        unscale(flat, method="bilinear")


def test_mode_resize_keeps_flat_colours():
    blocks = _sprite(5, 4, seed=3)
    big = Image.fromarray(blocks).resize((50, 40), Image.Resampling.NEAREST)
    assert np.array_equal(np.asarray(mode_resize(big, (5, 4))), blocks)
    out = pixelate_image(big, palette="pico8", pixel_size=5, downscale="mode", dither="none", upscale=1, saturation=1.0)
    assert np.array_equal(np.asarray(out), blocks)
    box = pixelate_image(big, palette="pico8", pixel_size=5, downscale="box", dither="none", upscale=1, saturation=1.0)
    assert box.size == out.size


def test_cli_analyze_unscale_and_auto(tmp_path):
    src = tmp_path / "src.png"
    Image.fromarray(_photo().astype(np.uint8)).save(src)
    runner = CliRunner()
    r = runner.invoke(cli, ["analyze", str(src), "--palettes", "gameboy,pico8,hw:zx", "--dithers", "none,pattern",
                            "-s", "24", "--json"])
    assert r.exit_code == 0, r.output
    rows = json.loads(r.output)
    assert len(rows) == 6 and rows[0]["score"] <= rows[-1]["score"]
    r = runner.invoke(cli, ["analyze", str(src), "--palettes", "pico8", "--dithers", "none", "-s", "16"])
    assert r.exit_code == 0 and "Best:" in r.output
    assert runner.invoke(cli, ["analyze", str(src), "--dithers", "wobble"]).exit_code != 0
    sprite = tmp_path / "sprite.png"
    Image.fromarray(_sprite()).resize((28, 20), Image.Resampling.NEAREST).save(sprite)
    out = tmp_path / "restored.png"
    r = runner.invoke(cli, ["unscale", str(sprite), "-o", str(out), "--upscale", "2"])
    assert r.exit_code == 0, r.output
    assert "4×4" in r.output and Image.open(out).size == (14, 10)
    r = runner.invoke(cli, ["convert", str(src), "--dither", "auto", "--pixel-size", "24", "-o", str(tmp_path / "a.png")])
    assert r.exit_code == 0 and "Auto dither:" in r.output
    r = runner.invoke(cli, ["convert", str(src), "--downscale", "mode", "--pixel-size", "24", "-o", str(tmp_path / "m.png")])
    assert r.exit_code == 0, r.output
