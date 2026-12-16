"""3.4: native retro formats (.aseprite, .scr, .kla, .p8, .iff) — writers, readers, CLI."""

import struct
import zlib

import numpy as np
import pytest
from click.testing import CliRunner
from PIL import Image

from pixelate import pixelate_animation, pixelate_image
from pixelate.cli import cli
from pixelate.core import save_image
from pixelate.native import (
    PICO8_SECRET,
    byterun1_decode,
    byterun1_encode,
    fit_long_side,
    from_aseprite,
    from_ilbm,
    from_koala,
    from_pico8,
    from_zx_scr,
    pico8_slots,
    read_native,
    to_aseprite,
    to_ilbm,
    to_koala,
    to_pico8,
    to_zx_scr,
)
from pixelate.palettes import PICO8


@pytest.fixture(scope="module")
def photo(tmp_path_factory):
    y, x = np.mgrid[0:300, 0:400]
    arr = np.stack([x * 255 / 400, y * 255 / 300, (x + y) % 255], -1).astype(np.uint8)
    path = tmp_path_factory.mktemp("src") / "photo.png"
    Image.fromarray(arr).save(path)
    return path


def _art(result, wide=False):
    pal = np.asarray(result.info["pixelate_palette"], dtype=np.uint8)
    art = pal[result.info["pixelate_indices"]]
    return art[:, ::2] if wide else art


def _region(screen, art, size, align):
    h, w = art.shape[:2]
    y0 = (size[1] - h) // 2 // align[1] * align[1]
    x0 = (size[0] - w) // 2 // align[0] * align[0]
    return screen[y0:y0 + h, x0:x0 + w]


@pytest.mark.parametrize("pixel_size,dither", [(256, "floyd"), (200, "pattern"), (131, "none")])
def test_zx_scr_reproduces_hardware_art(photo, tmp_path, pixel_size, dither):
    r = pixelate_image(photo, hardware="zx", dither=dither, pixel_size=pixel_size)
    data = save_image(r, tmp_path / "a.scr").read_bytes()
    assert len(data) == 6912
    art = _art(r)
    assert np.array_equal(_region(from_zx_scr(data), art, (256, 192), (8, 8)), art)


def test_zx_scr_enforces_two_colours_per_cell():
    rng = np.random.default_rng(3)
    noisy = rng.integers(0, 256, size=(192, 256, 3)).astype(np.uint8)
    back = from_zx_scr(to_zx_scr(noisy))
    cells = back.reshape(24, 8, 32, 8, 3).transpose(0, 2, 1, 3, 4).reshape(768, 64, 3)
    assert max(len(np.unique(c, axis=0)) for c in cells) <= 2


def test_zx_scr_rejects_oversized_art():
    with pytest.raises(ValueError, match="256×192"):
        to_zx_scr(np.zeros((200, 256, 3), dtype=np.uint8))


@pytest.mark.parametrize("pixel_size,dither", [(266, "floyd"), (200, "bayer")])
def test_koala_reproduces_c64_multicolor_art(photo, tmp_path, pixel_size, dither):
    r = pixelate_image(photo, hardware="c64-multi", dither=dither, pixel_size=pixel_size)
    data = save_image(r, tmp_path / "a.kla").read_bytes()
    assert len(data) == 10003 and data[:2] == b"\x00\x60"
    art = _art(r, wide=True)
    assert np.array_equal(_region(from_koala(data), art, (160, 200), (4, 8)), art)


def test_koala_any_image_respects_multicolor_rules():
    rng = np.random.default_rng(5)
    back = from_koala(to_koala(rng.integers(0, 256, size=(200, 160, 3)).astype(np.uint8)))
    cells = back.reshape(25, 8, 40, 4, 3).transpose(0, 2, 1, 3, 4).reshape(1000, 32, 3)
    flat = back.reshape(-1, 3)
    colors, counts = np.unique(flat, axis=0, return_counts=True)
    assert all(len(np.unique(c, axis=0)) <= 4 for c in cells)
    assert len(colors) <= 16


def test_pico8_cart_round_trip(photo, tmp_path):
    r = pixelate_image(photo, palette="pico8", pixel_size=128, dither="bluenoise")
    text = save_image(r, tmp_path / "art.p8").read_text()
    assert text.startswith("pico-8 cartridge") and "__gfx__" in text and "spr(0,0,0,16,16)" in text
    gfx = text.split("__gfx__\n")[1].splitlines()
    assert len(gfx) == 128 and all(len(row) == 128 for row in gfx)
    art = _art(r)
    assert np.array_equal(_region(from_pico8(text), art, (128, 128), (1, 1)), art)


def test_pico8_secret_colours_use_screen_palette():
    colors = [PICO8[0], PICO8[7], PICO8_SECRET[3], PICO8_SECRET[11]]
    slots, screen = pico8_slots(colors)
    assert slots[:2] == [0, 7]
    assert screen == {slots[2]: 131, slots[3]: 139}
    idx = np.array([[0, 1], [2, 3]])
    text = to_pico8(idx, colors)
    assert ",131,1)" in text and ",139,1)" in text
    back = from_pico8(text)
    assert [tuple(back[63 + y, 63 + x]) for y in (0, 1) for x in (0, 1)] == [tuple(c) for c in colors]


def test_byterun1_round_trip():
    rng = np.random.default_rng(1)
    for row in (b"", b"\x00" * 300, bytes(rng.integers(0, 4, 257).astype(np.uint8)), b"ab" * 70 + b"c" * 129):
        enc = byterun1_encode(row)
        assert byterun1_decode(enc, 0, len(row))[0] == row


def test_ilbm_round_trip_planar():
    rng = np.random.default_rng(2)
    pal = [tuple(int(v) for v in rng.integers(0, 256, 3)) for _ in range(23)]
    idx = rng.integers(0, 23, size=(37, 51))
    data = to_ilbm(idx, pal)
    assert data[:4] == b"FORM" and data[8:12] == b"ILBM"
    assert np.array_equal(from_ilbm(data), np.asarray(pal, dtype=np.uint8)[idx])
    assert np.array_equal(from_ilbm(to_ilbm(idx, pal, compress=False)), from_ilbm(data))


def test_ilbm_ham6_reproduces_amiga_art(photo, tmp_path):
    r = pixelate_image(photo, hardware="amiga-ham", dither="floyd", pixel_size=160)
    assert len(r.info["pixelate_hardware"]["ham_base"]) == 16
    data = save_image(r, tmp_path / "ham.iff").read_bytes()
    assert b"CAMG" in data
    assert np.array_equal(from_ilbm(data), _art(r))


def test_aseprite_header_and_round_trip(photo, tmp_path):
    r = pixelate_image(photo, palette="db16", pixel_size=100)
    data = save_image(r, tmp_path / "a.aseprite").read_bytes()
    size, magic, frames, w, h, depth = struct.unpack_from("<IHHHHH", data)
    assert (size, magic, frames, depth) == (len(data), 0xA5E0, 1, 8)
    assert (w, h) == r.info["pixelate_indices"].shape[::-1]
    out, durations = from_aseprite(data)
    assert np.asarray(out[0])[..., 3].min() == 255
    assert np.array_equal(np.asarray(out[0])[..., :3], _art(r))


def test_aseprite_animation_keeps_frames_and_durations(photo, tmp_path):
    base = np.asarray(Image.open(photo))
    frames = [Image.fromarray(np.roll(base, 25 * k, axis=1)) for k in range(4)]
    out = tmp_path / "walk.aseprite"
    pixelate_animation(frames, output=out, palette="pico8", pixel_size=48, frame_duration=80)
    decoded, durations = read_native(out)
    assert len(decoded) == 4 and durations == [80, 80, 80, 80]
    assert not np.array_equal(np.asarray(decoded[0]), np.asarray(decoded[1]))


def test_aseprite_transparency_and_full_palette():
    idx = np.arange(64).reshape(8, 8) % 4
    mask = np.zeros((8, 8), dtype=bool)
    mask[:2] = True
    pal = [(0, 0, 0), (255, 0, 0), (0, 255, 0), (0, 0, 255)]
    rgba = np.asarray(from_aseprite(to_aseprite([idx], pal, [50], transparent=[mask]))[0][0])
    assert (rgba[:2, :, 3] == 0).all() and (rgba[2:, :, 3] == 255).all()
    # pure black stays opaque: the transparent entry is a spare slot, not index 0
    assert (rgba[2:][idx[2:] == 0][:, :3] == 0).all()
    full = [(i, 255 - i, i // 2) for i in range(256)]
    big = np.arange(256).reshape(16, 16)
    back = np.asarray(from_aseprite(to_aseprite([big], full))[0][0])
    assert np.array_equal(back[..., :3], np.asarray(full, dtype=np.uint8)[big])
    assert back[..., 3].min() == 255


def test_aseprite_reader_handles_rgba_sprites():
    w, h = 3, 2
    pixels = np.arange(w * h * 4, dtype=np.uint8).reshape(h, w, 4)
    pixels[..., 3] = 255
    layer = struct.pack("<HHHHHHB3x", 1, 0, 0, 0, 0, 0, 255) + struct.pack("<H", 1) + b"L"
    cel = struct.pack("<HhhBHh5xHH", 0, 0, 0, 255, 2, 0, w, h) + zlib.compress(pixels.tobytes())
    chunks = [struct.pack("<IH", 6 + len(c), t) + c for t, c in ((0x2004, layer), (0x2005, cel))]
    body = b"".join(chunks)
    frame = struct.pack("<IHHH2xI", 16 + len(body), 0xF1FA, 2, 40, 2) + body
    header = struct.pack("<IHHHHHIHIIB3xHBBhhHH84x", 128 + len(frame), 0xA5E0, 1, w, h, 32, 1, 40,
                         0, 0, 0, 0, 1, 1, 0, 0, 16, 16)
    frames, durations = from_aseprite(header + frame)
    assert durations == [40] and np.array_equal(np.asarray(frames[0]), pixels)


def test_native_files_work_as_sources(photo, tmp_path):
    r = pixelate_image(photo, hardware="zx", dither="floyd")
    scr = save_image(r, tmp_path / "screen.scr")
    again = pixelate_image(scr, palette="gameboy", pixel_size=64, upscale=1)
    assert again.size == (64, 48)
    kla = save_image(pixelate_image(photo, hardware="c64-multi", pixel_size=266), tmp_path / "pic.kla")
    frames, _ = read_native(kla)
    assert frames[0].size == (320, 200)  # double-wide pixels restored


def test_fit_long_side():
    assert fit_long_side((400, 300), (256, 192)) == 256
    assert fit_long_side((300, 400), (256, 192)) == 192
    assert fit_long_side((1920, 1080), (320, 200)) == 320
    assert fit_long_side((400, 300), (320, 200)) == 266


def test_cli_fits_portrait_images_to_the_spectrum_screen(tmp_path):
    src = tmp_path / "portrait.png"
    Image.fromarray(np.random.default_rng(0).integers(0, 256, (400, 300, 3)).astype(np.uint8)).save(src)
    out = tmp_path / "portrait.scr"
    res = CliRunner().invoke(cli, ["convert", str(src), "--hardware", "zx", "-o", str(out)])
    assert res.exit_code == 0, res.output
    assert out.stat().st_size == 6912


def test_cli_writes_aseprite_and_reads_it_back(photo, tmp_path):
    out = tmp_path / "art.aseprite"
    res = CliRunner().invoke(cli, ["convert", str(photo), "--palette", "sweetie16", "-s", "64", "-o", str(out)])
    assert res.exit_code == 0, res.output
    png = tmp_path / "back.png"
    res = CliRunner().invoke(cli, ["convert", str(out), "--palette", "gameboy", "-o", str(png)])
    assert res.exit_code == 0, res.output
    assert png.exists()


def test_web_native_fixtures_match_python_writers():
    """web/tests/native_fixtures.json hashes must be what pixelate.native writes for the stored maps.

    (The stored index maps come from conversions, which can vary a little between
    numpy / Pillow versions, so only the writer output is pinned here.)
    Regenerate with: python tools/build_native_fixtures.py
    """
    import hashlib
    import json
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    stored = json.loads((root / "web" / "tests" / "native_fixtures.json").read_text())
    assert len(stored["cases"]) >= 6
    for case in stored["cases"]:
        idx = np.asarray(case["indices"], dtype=np.int64).reshape(case["h"], case["w"])
        pal = [tuple(c) for c in case["palette"]]
        rgb = np.asarray(pal, dtype=np.uint8)[idx]
        if case["kind"] == "zx":
            data = to_zx_scr(rgb)
        elif case["kind"] == "koala":
            data = to_koala(rgb)
        else:
            data = to_pico8(idx, pal, name=case["name"]).encode("utf-8")
        assert hashlib.sha256(data).hexdigest() == case["sha256"], case["name"]
