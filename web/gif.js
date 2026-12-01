/*
 * Minimal GIF89a encoder for palette-locked pixel art (no dependencies).
 * encodeGIF({ width, height, palette, frames: [{ indices, delay, palette? }], loop })
 * - palette: [[r, g, b], ...] (<= 256) used as the global colour table
 * - frame.palette: optional local colour table (e.g. auto palettes per frame)
 * - delay in milliseconds (rounded to 1/100 s), loop 0 = forever
 * Works as a <script> (self.PixelateGIF) and in Node (module.exports).
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PixelateGIF = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  function ByteWriter() {
    var buf = new Uint8Array(4096), len = 0;
    function grow(n) {
      if (len + n <= buf.length) return;
      var next = new Uint8Array(Math.max(buf.length * 2, len + n));
      next.set(buf.subarray(0, len));
      buf = next;
    }
    return {
      byte: function (b) { grow(1); buf[len++] = b & 255; },
      word: function (w) { grow(2); buf[len++] = w & 255; buf[len++] = (w >> 8) & 255; },
      bytes: function (arr) { grow(arr.length); buf.set(arr, len); len += arr.length; },
      ascii: function (s) { for (var i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); },
      result: function () { return buf.slice(0, len); },
    };
  }

  function tableBits(n) {
    var bits = 1;
    while ((1 << bits) < n) bits++;
    return Math.max(1, Math.min(8, bits));
  }

  function writeTable(out, palette, bits) {
    var size = 1 << bits;
    for (var i = 0; i < size; i++) {
      var c = palette[i] || [0, 0, 0];
      out.byte(c[0]); out.byte(c[1]); out.byte(c[2]);
    }
  }

  // Variable-width LZW as specified by GIF89a, packed into 255-byte sub-blocks.
  function lzw(indices, minCodeSize) {
    var clear = 1 << minCodeSize, eoi = clear + 1;
    var bytes = [], cur = 0, curBits = 0;
    var codeSize = minCodeSize + 1, next = eoi + 1, dict = new Map();
    function emit(code) {
      cur |= code << curBits;
      curBits += codeSize;
      while (curBits >= 8) { bytes.push(cur & 255); cur >>>= 8; curBits -= 8; }
    }
    emit(clear);
    var prefix = indices.length ? indices[0] : 0;
    for (var i = 1; i < indices.length; i++) {
      var k = indices[i], key = prefix * 4096 + k, hit = dict.get(key);
      if (hit !== undefined) { prefix = hit; continue; }
      emit(prefix);
      if (next < 4096) {
        dict.set(key, next++);
        if (next > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        emit(clear);
        dict.clear(); codeSize = minCodeSize + 1; next = eoi + 1;
      }
      prefix = k;
    }
    if (indices.length) emit(prefix);
    emit(eoi);
    if (curBits > 0) bytes.push(cur & 255);
    return bytes;
  }

  function encodeGIF(opts) {
    var w = opts.width, h = opts.height, frames = opts.frames || [];
    var global = opts.palette || (frames[0] && frames[0].palette) || [[0, 0, 0], [255, 255, 255]];
    if (global.length > 256) throw new Error("GIF palettes are limited to 256 colours");
    var gBits = tableBits(global.length);
    var out = ByteWriter();
    out.ascii("GIF89a");
    out.word(w); out.word(h);
    out.byte(0x80 | ((gBits - 1) << 4) | (gBits - 1)); // global table, colour resolution, size
    out.byte(0); out.byte(0);
    writeTable(out, global, gBits);
    if (frames.length > 1) { // NETSCAPE2.0 looping extension
      out.byte(0x21); out.byte(0xff); out.byte(11); out.ascii("NETSCAPE2.0");
      out.byte(3); out.byte(1); out.word(opts.loop == null ? 0 : opts.loop); out.byte(0);
    }
    frames.forEach(function (f) {
      var local = f.palette && f.palette !== global ? f.palette : null;
      if (local && local.length > 256) throw new Error("GIF palettes are limited to 256 colours");
      var bits = local ? tableBits(local.length) : gBits;
      out.byte(0x21); out.byte(0xf9); out.byte(4);
      out.byte(0x04); // disposal: do not dispose; no transparency
      out.word(Math.max(2, Math.round((f.delay || 100) / 10)));
      out.byte(0); out.byte(0);
      out.byte(0x2c); out.word(0); out.word(0); out.word(w); out.word(h);
      out.byte(local ? 0x80 | (bits - 1) : 0);
      if (local) writeTable(out, local, bits);
      var minCode = Math.max(2, bits);
      out.byte(minCode);
      var data = lzw(f.indices, minCode);
      for (var i = 0; i < data.length; i += 255) {
        var n = Math.min(255, data.length - i);
        out.byte(n);
        out.bytes(data.slice(i, i + n));
      }
      out.byte(0);
    });
    out.byte(0x3b);
    return out.result();
  }

  function scaleIndices(indices, w, h, factor) {
    if (factor <= 1) return Uint8Array.from(indices);
    var W = w * factor, out = new Uint8Array(W * h * factor);
    for (var y = 0; y < h * factor; y++) {
      var sy = (y / factor) | 0;
      for (var x = 0; x < W; x++) out[y * W + x] = indices[sy * w + ((x / factor) | 0)];
    }
    return out;
  }

  return { encodeGIF: encodeGIF, scaleIndices: scaleIndices };
});
