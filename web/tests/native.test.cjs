/* node --test "web/tests/*.test.cjs" — web/native.js writes what pixelate/native.py writes */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const N = require(path.join(__dirname, "..", "native.js"));
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data.json"), "utf8"));
const FX = JSON.parse(fs.readFileSync(path.join(__dirname, "native_fixtures.json"), "utf8"));

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

test("built-in machine palettes match the package", () => {
  assert.deepEqual(N.C64.map(hex), DATA.palettes.c64);
  assert.deepEqual(N.PICO8.map(hex), DATA.palettes.pico8);
});

for (const c of FX.cases) {
  test(`${c.name}: byte-identical to Python`, () => {
    const idx = Int32Array.from(c.indices);
    let out;
    if (c.kind === "zx") out = N.toZxScr(idx, c.w, c.h, c.palette);
    else if (c.kind === "koala") out = N.toKoala(idx, c.w, c.h, c.palette);
    else out = Buffer.from(N.toPico8(idx, c.w, c.h, c.palette, c.name), "utf8");
    assert.equal(out.length, { zx: 6912, koala: 10003 }[c.kind] || out.length);
    assert.equal(sha(out), c.sha256);
  });
}

test("fixed screens reject art that does not fit", () => {
  assert.throws(() => N.toZxScr(new Int32Array(300 * 10), 300, 10, [[0, 0, 0]]), /256×192/);
  assert.throws(() => N.toPico8(new Int32Array(129), 129, 1, [[0, 0, 0]]), /128×128/);
});

function parseAseprite(bytes) {
  const b = Buffer.from(bytes);
  const header = { size: b.readUInt32LE(0), magic: b.readUInt16LE(4), frames: b.readUInt16LE(6), w: b.readUInt16LE(8), h: b.readUInt16LE(10), depth: b.readUInt16LE(12), transparent: b[28] };
  let pos = 128;
  const frames = [];
  let palette = [];
  for (let f = 0; f < header.frames; f++) {
    const fsize = b.readUInt32LE(pos), duration = b.readUInt16LE(pos + 8), n = b.readUInt32LE(pos + 12);
    assert.equal(b.readUInt16LE(pos + 4), 0xf1fa);
    let cpos = pos + 16, pixels = null;
    for (let k = 0; k < n; k++) {
      const csize = b.readUInt32LE(cpos), type = b.readUInt16LE(cpos + 4), p = cpos + 6;
      if (type === 0x2019) {
        const count = b.readUInt32LE(p);
        palette = [];
        for (let i = 0; i < count; i++) palette.push([...b.subarray(p + 20 + i * 6 + 2, p + 20 + i * 6 + 6)]);
      } else if (type === 0x2005) {
        assert.equal(b.readUInt16LE(p + 7), 2); // compressed image cel
        const w = b.readUInt16LE(p + 16), h = b.readUInt16LE(p + 18);
        pixels = zlib.inflateSync(b.subarray(p + 20, cpos + csize));
        assert.equal(pixels.length, w * h);
      }
      cpos += csize;
    }
    frames.push({ duration, pixels });
    pos += fsize;
  }
  assert.equal(pos, b.length);
  return { header, palette, frames };
}

test("Aseprite: header, palette, frames and durations", async () => {
  const pal = [[0, 0, 0], [255, 0, 77], [41, 173, 255]];
  const a = Int32Array.from({ length: 12 }, (_, i) => i % 3);
  const b2 = Int32Array.from({ length: 12 }, (_, i) => (i + 1) % 3);
  const mask = Uint8Array.from({ length: 12 }, (_, i) => (i < 4 ? 1 : 0));
  const bytes = await N.toAseprite([a, b2], 4, 3, pal, [70, 120], [mask, null]);
  const ase = parseAseprite(bytes);
  assert.deepEqual([ase.header.size, ase.header.magic, ase.header.frames, ase.header.w, ase.header.h, ase.header.depth], [bytes.length, 0xa5e0, 2, 4, 3, 8]);
  assert.equal(ase.header.transparent, 3); // spare entry after the palette, so black stays opaque
  assert.deepEqual(ase.palette.slice(0, 3), pal.map((c) => c.concat(255)));
  assert.deepEqual(ase.palette[3], [0, 0, 0, 0]);
  assert.deepEqual(ase.frames.map((f) => f.duration), [70, 120]);
  assert.deepEqual([...ase.frames[0].pixels], [3, 3, 3, 3, ...[...a].slice(4)]);
  assert.deepEqual([...ase.frames[1].pixels], [...b2]);
});

test("Aseprite: a full 256-colour palette uses an opaque background layer", async () => {
  const pal = Array.from({ length: 256 }, (_, i) => [i, 255 - i, i >> 1]);
  const idx = Int32Array.from({ length: 256 }, (_, i) => i);
  const ase = parseAseprite(await N.toAseprite([idx], 16, 16, pal, [100]));
  assert.equal(ase.palette.length, 256);
  assert.deepEqual([...ase.frames[0].pixels], [...idx]);
});

test("stored zlib fallback inflates", () => {
  const raw = Uint8Array.from({ length: 70000 }, (_, i) => (i * 7) & 255);
  assert.deepEqual(new Uint8Array(zlib.inflateSync(N.storedZlib(raw))), raw);
});
