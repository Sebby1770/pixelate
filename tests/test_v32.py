"""3.2: temporally stable animation."""

import numpy as np
from click.testing import CliRunner
from PIL import Image

from pixelate import pixelate_animation, pixelate_image
from pixelate.cli import cli
from pixelate.core import RAW_INDICES_INFO_KEY


def _frames(n=6, w=64, h=40):
    frames = []
    for k in range(n):
        x = np.linspace(0, 255, w) + k * 1.5  # slow pan: tiny change per frame
        y = np.linspace(0, 255, h)
        arr = np.zeros((h, w, 3))
        arr[..., 0] = np.clip(x, 0, 255)[None, :]
        arr[..., 1] = y[:, None]
        arr[..., 2] = 255 - np.clip(x, 0, 255)[None, :] * 0.5
        frames.append(Image.fromarray(arr.astype(np.uint8)))
    return frames


def _flicker(frames):
    arrs = [np.asarray(f.convert("RGB")) for f in frames]
    return float(np.mean([np.any(a != b, axis=-1).mean() for a, b in zip(arrs, arrs[1:])]))


def _gif(tmp_path):
    path = tmp_path / "pan.gif"
    fr = _frames()
    fr[0].save(path, save_all=True, append_images=fr[1:], duration=80, loop=0)
    return path


def test_stable_reduces_frame_to_frame_flicker(tmp_path):
    gif = _gif(tmp_path)
    kw = dict(palette="pico8", pixel_size=48, dither="floyd", upscale=1)
    loose, _ = pixelate_animation(gif, **kw)
    calm, _ = pixelate_animation(gif, stable=8.0, **kw)
    assert _flicker(calm) < _flicker(loose) * 0.6
    pal = {(0, 0, 0)} | {tuple(c) for c in np.asarray(calm[0]).reshape(-1, 3)}
    assert len(pal) <= 17


def test_previous_indices_api_and_guards():
    a, b = _frames(2)
    first = pixelate_image(a, palette="pico8", pixel_size=32, dither="floyd", upscale=1)
    prev = first.info[RAW_INDICES_INFO_KEY]
    same = pixelate_image(a, palette="pico8", pixel_size=32, dither="floyd", upscale=1, stable=50.0, previous_indices=prev)
    assert np.array_equal(np.asarray(same), np.asarray(first))
    off = pixelate_image(b, palette="pico8", pixel_size=32, dither="floyd", upscale=1, stable=0.0, previous_indices=prev)
    base = pixelate_image(b, palette="pico8", pixel_size=32, dither="floyd", upscale=1)
    assert np.array_equal(np.asarray(off), np.asarray(base))
    wrong = pixelate_image(b, palette="pico8", pixel_size=32, upscale=1, stable=8.0, previous_indices=prev[:3])
    assert wrong.size == base.size  # mismatched shape is ignored
    hw = pixelate_image(b, hardware="zx", pixel_size=32, upscale=1, stable=8.0, previous_indices=prev)
    assert hw.size[0] > 0


def test_cli_stable_on_gif(tmp_path):
    gif = _gif(tmp_path)
    out = tmp_path / "out.gif"
    r = CliRunner().invoke(cli, ["convert", str(gif), "--palette", "pico8", "--pixel-size", "32", "--stable", "6", "-o", str(out)])
    assert r.exit_code == 0, r.output
    assert "stable=6.0" in r.output
    assert Image.open(out).n_frames == 6
