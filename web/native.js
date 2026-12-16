/*
 * PIXELATE Studio — native retro file writers, a port of pixelate/native.py.
 *
 *   toAseprite  .aseprite  indexed sprite, every frame + its duration (async: deflate)
 *   toZxScr     .scr       ZX Spectrum SCREEN$, 6912 bytes
 *   toKoala     .kla       C64 Koala Painter, 10003 bytes
 *   toPico8     .p8        PICO-8 cartridge text
 *
 * Inputs are the logical index map (Int32Array, row-major), its width and
 * height, and the palette ([[r, g, b], ...]). The .scr / .kla / .p8 writers
 * produce the same bytes as Python (web/tests/native.test.cjs checks this).
 * Works as a <script> (self.PixelateNative) and in Node (module.exports).
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PixelateNative = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  function hexList(list) {
    return list.map(function (h) {
      var n = parseInt(h.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    });
  }
  var ZX = [
    [0, 0, 0], [0, 0, 215], [215, 0, 0], [215, 0, 215], [0, 215, 0], [0, 215, 215], [215, 215, 0], [215, 215, 215],
    [0, 0, 0], [0, 0, 255], [255, 0, 0], [255, 0, 255], [0, 255, 0], [0, 255, 255], [255, 255, 0], [255, 255, 255],
  ];
  var C64 = hexList(["#000000", "#ffffff", "#880000", "#aaffee", "#cc44cc", "#00cc55", "#0000aa", "#eeee77",
    "#dd8855", "#664400", "#ff7777", "#333333", "#777777", "#aaff66", "#0088ff", "#bbbbbb"]);
  var PICO8 = hexList(["#000000", "#1d2b53", "#7e2553", "#008751", "#ab5236", "#5f574f", "#c2c3c7", "#fff1e8",
    "#ff004d", "#ffa300", "#ffec27", "#00e436", "#29adff", "#83769c", "#ff77a8", "#ffccaa"]);
  var PICO8_SECRET = [
    [41, 24, 20], [17, 29, 53], [66, 33, 54], [18, 83, 89], [116, 47, 41], [73, 51, 59], [162, 136, 121], [243, 239, 125],
    [190, 18, 80], [255, 108, 36], [168, 231, 46], [0, 181, 67], [6, 90, 181], [117, 70, 101], [255, 110, 89], [255, 157, 129],
  ];
  var PICO8_ALL = PICO8.concat(PICO8_SECRET);
  var SCREENS = { zx: [256, 192], koala: [320, 200], pico8: [128, 128] };

  // ------------------------------------------------------------ helpers
  function dist2(r, g, b, c) {
    var dr = r - c[0], dg = g - c[1], db = b - c[2];
    return dr * dr + dg * dg + db * db;
  }
  function nearest(r, g, b, pal) {
    var best = 0, bd = Infinity;
    for (var k = 0; k < pal.length; k++) {
      var d = dist2(r, g, b, pal[k]);
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  }
  function rgbOf(idx, pal) {
    var out = new Uint8Array(idx.length * 3);
    for (var i = 0; i < idx.length; i++) {
      var c = pal[idx[i]];
      out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2];
    }
    return out;
  }
  function SizeError(message) {
    var e = new Error(message);
    e.name = "SizeError";
    return e;
  }
  /* Centre art on a (sw, sh) screen filled with its most common edge colour;
     partial cells are finished by repeating the edge and the offset snaps to
     the cell grid (pixelate.native._place). */
  function place(rgb, w, h, sw, sh, ax, ay, what, hint) {
    if (w > sw || h > sh) throw SizeError(what + " holds " + sw + "×" + sh + " pixels; this art is " + w + "×" + h + ". " + hint);
    if (w === sw && h === sh) return rgb;
    var counts = new Map(), x, y, i;
    function count(px) {
      var key = (rgb[px * 3] << 16) | (rgb[px * 3 + 1] << 8) | rgb[px * 3 + 2];
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (x = 0; x < w; x++) count(x);
    for (x = 0; x < w; x++) count((h - 1) * w + x);
    for (y = 0; y < h; y++) count(y * w);
    for (y = 0; y < h; y++) count(y * w + w - 1);
    var fill = -1, fillN = -1;
    counts.forEach(function (n, key) {
      if (n > fillN || (n === fillN && key < fill)) { fill = key; fillN = n; }
    });
    var ph = Math.min(sh, Math.ceil(h / ay) * ay), pw = Math.min(sw, Math.ceil(w / ax) * ax);
    var y0 = Math.floor(Math.floor((sh - ph) / 2) / ay) * ay;
    var x0 = Math.floor(Math.floor((sw - pw) / 2) / ax) * ax;
    var out = new Uint8Array(sw * sh * 3);
    for (i = 0; i < sw * sh; i++) {
      out[i * 3] = (fill >> 16) & 255; out[i * 3 + 1] = (fill >> 8) & 255; out[i * 3 + 2] = fill & 255;
    }
    for (y = 0; y < ph; y++) {
      var sy = Math.min(y, h - 1);
      for (x = 0; x < pw; x++) {
        var s = (sy * w + Math.min(x, w - 1)) * 3, d = ((y0 + y) * sw + x0 + x) * 3;
        out[d] = rgb[s]; out[d + 1] = rgb[s + 1]; out[d + 2] = rgb[s + 2];
      }
    }
    return out;
  }

  // ------------------------------------------------------- ZX SCREEN$
  function zxOffset(y) {
    return ((y & 0xc0) << 5) | ((y & 0x07) << 8) | ((y & 0x38) << 2);
  }
  var ZX_PAIRS = (function () {
    var pairs = [];
    [0, 8].forEach(function (bank) {
      for (var a = 0; a < 8; a++) for (var b = a; b < 8; b++) pairs.push([bank + a, bank + b]);
    });
    return pairs;
  })();

  function toZxScr(idx, w, h, pal) {
    var img = place(rgbOf(idx, pal), w, h, 256, 192, 8, 8, "A ZX Spectrum screen",
      "Pick ZX Spectrum in Hardware, or set pixel size to 256 (192 for portrait images).");
    var out = new Uint8Array(6912), d = new Array(64), cy, cx, p, k;
    for (cy = 0; cy < 24; cy++) {
      for (cx = 0; cx < 32; cx++) {
        for (p = 0; p < 64; p++) {
          var s = ((cy * 8 + (p >> 3)) * 256 + cx * 8 + (p & 7)) * 3;
          var row = new Array(16);
          for (k = 0; k < 16; k++) row[k] = dist2(img[s], img[s + 1], img[s + 2], ZX[k]);
          d[p] = row;
        }
        var best = 0, bestErr = Infinity;
        for (k = 0; k < ZX_PAIRS.length; k++) {
          var pa = ZX_PAIRS[k][0], pb = ZX_PAIRS[k][1], err = 0;
          for (p = 0; p < 64; p++) err += Math.min(d[p][pa], d[p][pb]);
          if (err < bestErr) { bestErr = err; best = k; }
        }
        var a = ZX_PAIRS[best][0], b = ZX_PAIRS[best][1];
        var mask = new Array(64), inks = 0;
        for (p = 0; p < 64; p++) { mask[p] = d[p][b] < d[p][a]; if (mask[p]) inks++; }
        if (inks > 32) {
          var t = a; a = b; b = t;
          for (p = 0; p < 64; p++) mask[p] = !mask[p];
        }
        var bright = (a >= 8 && a % 8) || (b >= 8 && b % 8) ? 1 : 0;
        out[6144 + cy * 32 + cx] = (bright << 6) | ((a % 8) << 3) | (b % 8);
        for (var r = 0; r < 8; r++) {
          var byte = 0;
          for (var c = 0; c < 8; c++) if (mask[r * 8 + c]) byte |= 0x80 >> c;
          out[zxOffset(cy * 8 + r) + cx] = byte;
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------ Koala
  function toKoala(idx, w, h, pal) {
    var rgb = rgbOf(idx, pal), x, y, i;
    if (w > 160) {
      var doubled = w % 2 === 0;
      for (i = 0; doubled && i < w * h; i += 2) {
        if (rgb[i * 3] !== rgb[i * 3 + 3] || rgb[i * 3 + 1] !== rgb[i * 3 + 4] || rgb[i * 3 + 2] !== rgb[i * 3 + 5]) doubled = false;
      }
      if (doubled || w <= 320) {
        var nw = Math.ceil(w / 2), half = new Uint8Array(nw * h * 3);
        for (y = 0; y < h; y++) for (x = 0; x < nw; x++) {
          var s = (y * w + x * 2) * 3, dd = (y * nw + x) * 3;
          half[dd] = rgb[s]; half[dd + 1] = rgb[s + 1]; half[dd + 2] = rgb[s + 2];
        }
        rgb = half; w = nw;
      }
    }
    var img = place(rgb, w, h, 160, 200, 4, 8, "A Koala Painter picture",
      "Pick C64 multicolor in Hardware (or a smaller pixel size).");
    var n = 160 * 200, ci = new Int32Array(n), counts = new Array(16).fill(0);
    for (i = 0; i < n; i++) { ci[i] = nearest(img[i * 3], img[i * 3 + 1], img[i * 3 + 2], C64); counts[ci[i]]++; }
    function cellPixel(cell, p) { // p: 0..31, row-major inside the 4x8 cell
      var cy = Math.floor(cell / 40), cx = cell % 40;
      return (cy * 8 + (p >> 2)) * 160 + cx * 4 + (p & 3);
    }
    var over = new Array(16).fill(0), cell, p, k;
    for (cell = 0; cell < 1000; cell++) {
      var present = new Array(16).fill(false), distinct = 0;
      for (p = 0; p < 32; p++) { var v = ci[cellPixel(cell, p)]; if (!present[v]) { present[v] = true; distinct++; } }
      for (k = 0; k < 16; k++) if (distinct - (present[k] ? 1 : 0) > 3) over[k]++;
    }
    var bg = 0;
    for (k = 1; k < 16; k++) {
      if (over[k] < over[bg] || (over[k] === over[bg] && counts[k] > counts[bg])) bg = k;
    }
    var bitmap = new Uint8Array(8000), screen = new Uint8Array(1000), color = new Uint8Array(1000);
    for (cell = 0; cell < 1000; cell++) {
      var c = new Array(16).fill(0);
      for (p = 0; p < 32; p++) c[ci[cellPixel(cell, p)]]++;
      c[bg] = 0;
      var order = [];
      for (k = 0; k < 16; k++) order.push(k);
      order.sort(function (a, b) { return c[b] - c[a] || a - b; });
      var top = order.slice(0, 3).filter(function (k2) { return c[k2] > 0; });
      while (top.length < 3) top.push(top.length ? top[top.length - 1] : bg);
      var slots = [bg].concat(top);
      for (var r = 0; r < 8; r++) {
        var byte = 0;
        for (var q = 0; q < 4; q++) {
          var px = cellPixel(cell, r * 4 + q), code = slots.indexOf(ci[px]);
          if (code < 0) {
            var bd = Infinity;
            for (k = 0; k < 4; k++) {
              var dk = dist2(img[px * 3], img[px * 3 + 1], img[px * 3 + 2], C64[slots[k]]);
              if (dk < bd) { bd = dk; code = k; }
            }
          }
          byte |= code << (6 - 2 * q);
        }
        bitmap[cell * 8 + r] = byte;
      }
      screen[cell] = (slots[1] << 4) | slots[2];
      color[cell] = slots[3];
    }
    var out = new Uint8Array(10003);
    out[0] = 0x00; out[1] = 0x60;
    out.set(bitmap, 2); out.set(screen, 8002); out.set(color, 9002);
    out[10002] = bg;
    return out;
  }

  // ----------------------------------------------------------- PICO-8
  function pico8Slots(colors) {
    var ids = colors.map(function (c) { return nearest(c[0], c[1], c[2], PICO8_ALL); });
    if (new Set(ids).size > 16) ids = colors.map(function (c) { return nearest(c[0], c[1], c[2], PICO8); });
    var used = new Set(ids.filter(function (i) { return i < 16; }));
    var free = [];
    for (var s = 0; s < 16; s++) if (!used.has(s)) free.push(s);
    var remap = {}, screen = {};
    ids.forEach(function (i) {
      if (i >= 16 && !(i in remap)) {
        var slot = free.shift();
        remap[i] = slot;
        screen[slot] = 128 + (i - 16);
      }
    });
    return { slots: ids.map(function (i) { return i in remap ? remap[i] : i; }), screen: screen };
  }

  function toPico8(idx, w, h, pal, name) {
    var rgb = place(rgbOf(idx, pal), w, h, 128, 128, 1, 1, "A PICO-8 sprite sheet", "Set pixel size to 128 or less.");
    var keys = new Set(), i;
    for (i = 0; i < 128 * 128; i++) keys.add((rgb[i * 3] << 16) | (rgb[i * 3 + 1] << 8) | rgb[i * 3 + 2]);
    var sorted = Array.from(keys).sort(function (a, b) { return a - b; });
    var colors = sorted.map(function (k) { return [(k >> 16) & 255, (k >> 8) & 255, k & 255]; });
    var map = pico8Slots(colors), slotOf = new Map();
    sorted.forEach(function (k, j) { slotOf.set(k, map.slots[j]); });
    var title = String(name || "").toLowerCase().replace(/[^a-z0-9 _.-]/g, "").slice(0, 30) || "pixelate";
    var lines = ["pico-8 cartridge // http://www.pico-8.com", "version 41", "__lua__", "-- " + title, "-- made with pixelate", "palt(0,false)"];
    Object.keys(map.screen).map(Number).sort(function (a, b) { return a - b; }).forEach(function (s) {
      lines.push("pal(" + s + "," + map.screen[s] + ",1)");
    });
    lines.push("cls()", "spr(0,0,0,16,16)", "::_:: flip() goto _", "__gfx__");
    var hex = "0123456789abcdef";
    for (var y = 0; y < 128; y++) {
      var row = "";
      for (var x = 0; x < 128; x++) {
        i = y * 128 + x;
        row += hex[slotOf.get((rgb[i * 3] << 16) | (rgb[i * 3 + 1] << 8) | rgb[i * 3 + 2])];
      }
      lines.push(row);
    }
    lines.push("");
    return lines.join("\n");
  }

  // --------------------------------------------------------- Aseprite
  function adler32(bytes) {
    var a = 1, b = 0;
    for (var i = 0; i < bytes.length; i++) {
      a = (a + bytes[i]) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  }
  function storedZlib(bytes) { // uncompressed deflate blocks, for browsers without CompressionStream
    var blocks = Math.max(1, Math.ceil(bytes.length / 65535));
    var out = new Uint8Array(2 + bytes.length + blocks * 5 + 4), o = 0;
    out[o++] = 0x78; out[o++] = 0x01;
    for (var k = 0; k < blocks; k++) {
      var start = k * 65535, len = Math.min(65535, bytes.length - start);
      out[o++] = k === blocks - 1 ? 1 : 0;
      out[o++] = len & 255; out[o++] = len >> 8; out[o++] = ~len & 255; out[o++] = (~len >> 8) & 255;
      out.set(bytes.subarray(start, start + len), o);
      o += len;
    }
    var ad = adler32(bytes);
    out[o++] = ad >>> 24; out[o++] = (ad >> 16) & 255; out[o++] = (ad >> 8) & 255; out[o++] = ad & 255;
    return out;
  }
  async function zlib(bytes) {
    if (typeof CompressionStream === "function" && typeof Response === "function" && typeof Blob === "function") {
      var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return storedZlib(bytes);
  }
  function Writer() { this.parts = []; this.size = 0; }
  Writer.prototype.bytes = function (arr) { this.parts.push(arr); this.size += arr.length; return this; };
  Writer.prototype.fields = function (spec) { // [[bytes, value], ...] little-endian
    var len = spec.reduce(function (n, f) { return n + f[0]; }, 0), buf = new Uint8Array(len), dv = new DataView(buf.buffer), o = 0;
    spec.forEach(function (f) {
      if (f[0] === 1) dv.setUint8(o, f[1] & 255);
      else if (f[0] === 2) dv.setUint16(o, f[1] & 0xffff, true);
      else if (f[0] === 4) dv.setUint32(o, f[1] >>> 0, true);
      else for (var z = 0; z < f[0]; z++) dv.setUint8(o + z, 0); // reserved
      o += f[0];
    });
    return this.bytes(buf);
  };
  Writer.prototype.join = function () {
    var out = new Uint8Array(this.size), o = 0;
    this.parts.forEach(function (p) { out.set(p, o); o += p.length; });
    return out;
  };
  function chunk(type, payload) {
    return new Writer().fields([[4, 6 + payload.length], [2, type]]).bytes(payload).join();
  }

  /* frames: [Int32Array], all w×h; transparent: optional [Uint8Array mask | null]. */
  async function toAseprite(frames, w, h, pal, durations, transparent, layerName) {
    if (!frames.length) throw new Error("No frames to write");
    var masks = transparent || [];
    var hasAlpha = masks.some(function (m) { return m && m.some(function (v) { return v; }); });
    if (pal.length > 256 || (hasAlpha && pal.length > 255)) throw SizeError("Aseprite indexed sprites hold at most 256 colours");
    var opaqueBg = pal.length === 256;
    var tIndex = opaqueBg ? 0 : pal.length;
    var entries = opaqueBg ? pal : pal.concat([[0, 0, 0]]);
    var durs = frames.map(function (_, i) {
      var d = durations && durations.length ? durations[Math.min(i, durations.length - 1)] : 100;
      return Math.max(1, Math.min(65535, d | 0));
    });
    var palW = new Writer().fields([[4, entries.length], [4, 0], [4, entries.length - 1], [8]]);
    entries.forEach(function (c, i) {
      palW.fields([[2, 0], [1, c[0]], [1, c[1]], [1, c[2]], [1, i === tIndex && !opaqueBg ? 0 : 255]]);
    });
    var name = new TextEncoder().encode(layerName || "pixelate");
    var layerW = new Writer().fields([[2, 1 | 2 | (opaqueBg ? 8 : 0)], [2, 0], [2, 0], [2, 0], [2, 0], [2, 0], [1, 255], [3], [2, name.length]]).bytes(name);
    var body = new Writer();
    for (var f = 0; f < frames.length; f++) {
      var px = new Uint8Array(w * h), m = masks[f];
      for (var i = 0; i < w * h; i++) px[i] = m && m[i] && !opaqueBg ? tIndex : frames[f][i];
      var cel = new Writer().fields([[2, 0], [2, 0], [2, 0], [1, 255], [2, 2], [2, 0], [5], [2, w], [2, h]]).bytes(await zlib(px)).join();
      var chunks = f === 0 ? [chunk(0x2019, palW.join()), chunk(0x2004, layerW.join())] : [];
      chunks.push(chunk(0x2005, cel));
      var data = new Writer();
      chunks.forEach(function (c) { data.bytes(c); });
      body.fields([[4, 16 + data.size], [2, 0xf1fa], [2, chunks.length], [2, durs[f]], [2], [4, chunks.length]]).bytes(data.join());
    }
    var header = new Writer().fields([
      [4, 128 + body.size], [2, 0xa5e0], [2, frames.length], [2, w], [2, h], [2, 8], [4, 1], [2, durs[0]], [4, 0], [4, 0],
      [1, tIndex], [3], [2, entries.length % 256], [1, 1], [1, 1], [2, 0], [2, 0], [2, 8], [2, 8], [84],
    ]);
    return header.bytes(body.join()).join();
  }

  return {
    SCREENS: SCREENS,
    ZX: ZX,
    C64: C64,
    PICO8: PICO8,
    PICO8_SECRET: PICO8_SECRET,
    place: place,
    toZxScr: toZxScr,
    toKoala: toKoala,
    toPico8: toPico8,
    pico8Slots: pico8Slots,
    toAseprite: toAseprite,
    storedZlib: storedZlib,
  };
});
