/* GIF encoder round-trip: decode with an independent LZW reader. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const G = require(path.join(__dirname, "..", "gif.js"));

function decode(bytes) {
  let p = 0;
  const u8 = () => bytes[p++], u16 = () => bytes[p++] | (bytes[p++] << 8);
  assert.equal(String.fromCharCode(...bytes.slice(0, 6)), "GIF89a");
  p = 6;
  const width = u16(), height = u16(), flags = u8();
  p += 2;
  const gsize = 1 << ((flags & 7) + 1), table = [];
  for (let i = 0; i < gsize; i++) table.push([u8(), u8(), u8()]);
  const frames = [];
  let loop = null;
  for (;;) {
    const b = u8();
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = u8();
      if (label === 0xff) { p += 12; u8(); u8(); loop = u16(); u8(); continue; } // size 11 + id, sub-block [3, 1, loop, 0]
      let delay = 0;
      if (label === 0xf9) { u8(); u8(); delay = u16() * 10; u8(); u8(); }
      else { let n; while ((n = u8())) p += n; }
      frames.push({ delay });
      continue;
    }
    assert.equal(b, 0x2c);
    p += 8;
    const lflags = u8();
    let palette = table;
    if (lflags & 0x80) { palette = []; for (let i = 0; i < 1 << ((lflags & 7) + 1); i++) palette.push([u8(), u8(), u8()]); }
    const minCode = u8(), data = [];
    let n;
    while ((n = u8())) { for (let i = 0; i < n; i++) data.push(u8()); }
    const clear = 1 << minCode, eoi = clear + 1, out = [];
    let size = minCode + 1, dict = [], prev = null, bit = 0;
    const reset = () => { dict = []; for (let i = 0; i < clear; i++) dict[i] = [i]; dict[clear] = []; dict[eoi] = []; size = minCode + 1; prev = null; };
    reset();
    for (;;) {
      let code = 0;
      for (let i = 0; i < size; i++) { code |= ((data[(bit >> 3)] >> (bit & 7)) & 1) << i; bit++; }
      if (code === clear) { reset(); continue; }
      if (code === eoi) break;
      let entry;
      if (code < dict.length) entry = dict[code];
      else entry = prev.concat([prev[0]]);
      out.push(...entry);
      if (prev) dict.push(prev.concat([entry[0]]));
      if (dict.length === 1 << size && size < 12) size++;
      prev = entry;
    }
    frames[frames.length - 1].indices = out;
    frames[frames.length - 1].palette = palette;
  }
  return { width, height, table, frames, loop };
}

test("single frame round-trips", () => {
  const w = 7, h = 5, idx = Uint8Array.from({ length: w * h }, (_, i) => (i * 7) % 3);
  const pal = [[0, 0, 0], [255, 0, 77], [41, 173, 255]];
  const gif = G.encodeGIF({ width: w, height: h, palette: pal, frames: [{ indices: idx, delay: 100 }] });
  const d = decode(gif);
  assert.equal(d.width, w);
  assert.equal(d.height, h);
  assert.deepEqual(d.frames[0].indices, Array.from(idx));
  assert.deepEqual(d.table.slice(0, 3), pal);
});

test("long noisy animation with local palettes and table resets", () => {
  const w = 120, h = 90;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) % 200;
  const frames = [0, 1, 2].map((k) => ({
    indices: Uint8Array.from({ length: w * h }, rnd),
    palette: Array.from({ length: 200 }, (_, i) => [i, (i * 3 + k) % 256, 255 - i]),
    delay: 80 + k * 10,
  }));
  const gif = G.encodeGIF({ width: w, height: h, palette: frames[0].palette, frames, loop: 0 });
  const d = decode(gif);
  assert.equal(d.loop, 0);
  assert.equal(d.frames.length, 3);
  frames.forEach((f, i) => {
    assert.deepEqual(d.frames[i].indices, Array.from(f.indices), `frame ${i}`);
    assert.equal(d.frames[i].delay, Math.round(f.delay / 10) * 10);
  });
  assert.deepEqual(d.frames[1].palette.slice(0, 200), frames[1].palette);
});

test("scaleIndices and palette limits", () => {
  assert.deepEqual(Array.from(G.scaleIndices([1, 2, 3, 4], 2, 2, 2)), [1, 1, 2, 2, 1, 1, 2, 2, 3, 3, 4, 4, 3, 3, 4, 4]);
  assert.throws(() => G.encodeGIF({ width: 1, height: 1, palette: Array.from({ length: 257 }, () => [0, 0, 0]), frames: [] }));
});
