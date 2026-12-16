/* PIXELATE Studio — UI controller. Engine: engine.js (worker when possible). */
/* global PixelateEngine, PIXELATE_DATA, PixelateNative, PixelateGIF */
(function () {
  "use strict";

  const E = PixelateEngine;
  const DATA = PIXELATE_DATA;
  E.setData(DATA);

  const MAX_SOURCE = 2048;
  const WEB_DEFAULTS = Object.assign(E.defaults(), {
    palette: "pico8",
    saturation: 1.2,
    posterize: 0,
    seed: 0,
    hardware: "",
    customPalette: null,
    outlineColor: null,
    stable: 0,
  });

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const els = {
    palette: $("#palette"),
    dither: $("#dither"),
    ditherHint: $("#ditherHint"),
    hardware: $("#hardware"),
    hardwareHint: $("#hardwareHint"),
    customPalette: $("#customPalette"),
    outlineColor: $("#outlineColor"),
    outlineCustom: $("#outlineCustom"),
    presets: $("#presets"),
    out: $("#out"),
    before: $("#before"),
    wrap: $("#canvasWrap"),
    viewport: $("#viewport"),
    splitLine: $("#splitLine"),
    split: $("#split"),
    splitLabel: $("#splitLabel"),
    compare: $("#compare"),
    status: $("#status"),
    swatches: $("#swatches"),
    busy: $("#busy"),
    file: $("#file"),
    webcam: $("#webcam"),
    record: $("#record"),
    play: $("#play"),
    sheet: $("#sheet"),
    sheetBtn: $("#sheetBtn"),
    sheetGrid: $("#sheetGrid"),
    share: $("#share"),
    help: $("#help"),
    helpDialog: $("#helpDialog"),
    reset: $("#reset"),
    video: $("#video"),
    version: $("#version"),
    editBtn: $("#editBtn"),
    editbar: $("#editbar"),
    editPalette: $("#editPalette"),
    inkSwatch: $("#inkSwatch"),
    undoBtn: $("#undoBtn"),
    redoBtn: $("#redoBtn"),
    lockNote: $("#lockNote"),
  };

  let state = Object.assign({}, WEB_DEFAULTS);
  let source = null; // {width, height, data}
  let sourceName = "pixelate";
  let last = null; // last render result
  let activePreset = null;
  let zoom = "fit";
  let comparing = false;
  let splitPct = 50;
  let renderTimer = 0;
  let jobId = 0;
  let pendingId = 0;
  let worker = null;
  let camStream = null;
  let camBusy = false;
  let animation = null; // { frames: [source], delays: [ms], name }
  let animIndex = 0;
  let animTimer = 0;
  let sheetKind = "hardware";
  let sheetToken = 0;
  let recording = null; // { frames: [{indices, palette, w, h, t}], start }
  let edit = null; // pixel editor: { idx, w, h, pal, alpha, color, tool, undo, redo, dirty, conv, state, stats }
  let editRaf = 0;

  // ------------------------------------------------------------ populate
  function populate() {
    els.version.textContent = "v" + DATA.version;
    const groups = { "4 colors or fewer": [], "5–16 colors": [], "17+ colors": [] };
    Object.entries(DATA.palettes).forEach(([name, colors]) => {
      const n = colors.length;
      const g = n <= 4 ? "4 colors or fewer" : n <= 16 ? "5–16 colors" : "17+ colors";
      groups[g].push([name, n]);
    });
    const auto = new Option("auto — extract from image", "auto");
    els.palette.append(auto);
    Object.entries(groups).forEach(([label, list]) => {
      const og = document.createElement("optgroup");
      og.label = label;
      list.sort((a, b) => a[0].localeCompare(b[0])).forEach(([name, n]) => og.append(new Option(`${name} (${n})`, name)));
      els.palette.append(og);
    });
    Object.entries(DATA.dithers).forEach(([name]) => els.dither.append(new Option(name, name)));
    Object.entries(DATA.hardware).forEach(([name, m]) => els.hardware.append(new Option(`${m.title}`, name)));
    Object.entries(DATA.presets).forEach(([name, p]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = name;
      b.title = p.description;
      b.dataset.preset = name;
      b.setAttribute("aria-pressed", "false");
      els.presets.append(b);
    });
  }

  // ------------------------------------------------------- state <-> UI
  function controlValue(el) {
    if (el.type === "checkbox") return el.checked;
    if (el.type === "range" || el.type === "number") return el.value === "" ? null : Number(el.value);
    if (el.dataset.key === "bayerSize") return Number(el.value);
    return el.value;
  }
  function formatOut(key, v) {
    if (key === "posterize") return v ? String(v) : "off";
    if (key === "chromatic" || key === "outline") return v ? `${v}px` : "off";
    if (key === "colorBleed" || key === "curvature") return v ? Number(v).toFixed(2) : "off";
    if (key === "upscale") return `${v}×`;
    if (key === "stable") return v ? `${v} ΔE` : "off";
    if (key === "pixelSize") return `${v}px`;
    if (typeof v === "number" && !Number.isInteger(v)) return v.toFixed(2);
    return String(v);
  }
  function syncUI() {
    $$("[data-key]").forEach((el) => {
      const key = el.dataset.key;
      let v = state[key];
      if (key === "hardware") v = v || "";
      if (key === "cleanup") v = !!v;
      if (el.type === "checkbox") el.checked = !!v;
      else if (v == null) el.value = "";
      else el.value = String(v);
      const out = $(`output[data-for="${key}"]`);
      if (out) out.textContent = formatOut(key, v);
    });
    els.customPalette.value = state.customPalette ? state.customPalette.join(" ") : "";
    els.outlineCustom.checked = !!state.outlineColor;
    if (state.outlineColor) els.outlineColor.value = state.outlineColor;
    const hw = state.hardware ? DATA.hardware[state.hardware] : null;
    els.palette.disabled = !!hw || !!state.customPalette;
    els.hardwareHint.textContent = hw
      ? `${hw.notes} · ${hw.cell[0]}×${hw.cell[1]} cells · native ${hw.native[0]}×${hw.native[1]}`
      : "Restrict each attribute cell to the colors the real machine allowed.";
    els.ditherHint.textContent = DATA.dithers[state.dither] || "";
    $$(".auto-only").forEach((el) => el.classList.toggle("is-hidden", state.palette !== "auto" || !!hw));
    $$(".bayer-only").forEach((el) => el.classList.toggle("is-hidden", state.dither !== "bayer"));
    $$(".chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.preset === activePreset)));
  }
  function onControl(e) {
    const el = e.target.closest("[data-key]");
    if (!el) return;
    const key = el.dataset.key;
    let v = controlValue(el);
    if (key === "cleanup") v = v ? 1 : 0;
    if (key === "hardware") {
      v = v || "";
      if (v) state.pixelSize = Math.max(...DATA.hardware[v].native);
    }
    state[key] = v;
    activePreset = null;
    syncUI();
    schedule();
  }

  // -------------------------------------------------------------- params
  function params() {
    const p = Object.assign({}, state);
    p.hardware = state.hardware || null;
    p.posterize = state.posterize ? Number(state.posterize) : null;
    p.seed = state.seed == null ? null : Number(state.seed);
    p.outlineColor = state.outlineColor || null;
    p.stability = Number(state.stable) || 0;
    delete p.stable;
    return p;
  }
  function parseHexList(text) {
    const list = (text.match(/#?[0-9a-fA-F]{6}\b/g) || []).map((h) => "#" + h.replace("#", "").toLowerCase());
    return list.length >= 2 ? Array.from(new Set(list)).slice(0, 256) : null;
  }

  // ---------------------------------------------------------- rendering
  function setBusy(on) {
    els.busy.classList.toggle("on", on);
  }
  function schedule(delay = 90) {
    clearTimeout(renderTimer);
    if (edit) {
      if (convKey() === edit.conv) {
        writeHash();
        return requestEditRefresh(); // effects / upscale only: keep the edits
      }
      if (edit.dirty && !confirm("Discard your pixel edits? Changing conversion settings starts again from the image.")) {
        Object.keys(edit.state).forEach((k) => {
          if (!POST_KEYS.has(k)) state[k] = edit.state[k];
        });
        syncUI();
        lockControls(true);
        writeHash();
        return requestEditRefresh();
      }
      endEdit();
    }
    renderTimer = setTimeout(renderNow, delay);
    writeHash();
  }
  function renderNow() {
    if (!source) return;
    const id = ++jobId;
    pendingId = id;
    setBusy(true);
    if (worker) {
      worker.postMessage({ type: "render", id, params: params() });
    } else {
      setTimeout(() => {
        try {
          const res = E.render(params(), source);
          handleResult(Object.assign({ id }, res, { image: res.image }));
        } catch (err) {
          handleError(id, err);
        }
      }, 0);
    }
  }
  function handleError(id, err) {
    if (id !== pendingId) return;
    setBusy(false);
    camBusy = false;
    els.status.textContent = "Render failed: " + ((err && err.message) || err);
  }
  function handleResult(res) {
    if (res.id !== pendingId) return; // stale
    setBusy(false);
    camBusy = false;
    last = res;
    const img = res.image;
    els.out.width = img.width;
    els.out.height = img.height;
    const ctx = els.out.getContext("2d");
    ctx.putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer || img.data), img.width, img.height), 0, 0);
    if (!res.fromEdit || els.before.width !== img.width || els.before.height !== img.height) drawBefore();
    applyZoom();
    renderSwatches(res);
    const s = res.stats;
    let text = `${img.width}×${img.height} · art ${res.logicalWidth}×${res.logicalHeight} · ${s.colorsUsed}/${s.paletteSize} colors · ${s.ms} ms`;
    if (state.dither === "auto" && s.dither) text += ` · auto → ${s.dither}`;
    if (s.tiles) text += ` · ${s.tiles} tiles${s.tiles > 256 ? " (over NES/GB 256)" : ""}`;
    if (s.clash) {
      const c = s.clash;
      if (c.modifiedPixels != null) text += ` · ${c.mode}: ${c.baseColors} base colors, ${c.modifiedPixels}% hold-and-modify`;
      else if (c.subPalettes != null) text += ` · ${c.mode}: ${c.subPalettes} sub-palettes over ${c.cells} tiles`;
      else text += ` · ${c.mode}: ${c.cells} cells, ${c.distinctCellSets} cell sets`;
    }
    if (edit) text = (edit.dirty ? "✎ edited" : "✎ editing") + clashNote() + " · " + text;
    if (camStream) text = "● live · " + text;
    if (recording && camStream) {
      captureFrame(res);
      text = `● REC ${recording.frames.length} · ` + text;
    }
    els.status.textContent = text;
  }
  function drawBefore() {
    if (!source) return;
    els.before.width = els.out.width;
    els.before.height = els.out.height;
    const tmp = document.createElement("canvas");
    tmp.width = source.width;
    tmp.height = source.height;
    tmp.getContext("2d").putImageData(new ImageData(source.data, source.width, source.height), 0, 0);
    const ctx = els.before.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(tmp, 0, 0, els.before.width, els.before.height);
    updateSplit();
  }
  function renderSwatches(res) {
    const counts = new Map();
    for (let i = 0; i < res.indices.length; i++) counts.set(res.indices[i], (counts.get(res.indices[i]) || 0) + 1);
    els.swatches.textContent = "";
    const MAX_SWATCHES = 32;
    const used = Array.from(counts.keys()).sort((a, b) => counts.get(b) - counts.get(a));
    used.slice(0, MAX_SWATCHES).sort((a, b) => a - b).forEach((i) => {
      const c = res.palette[i];
      const hex = E.rgbToHex(c);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch";
      b.style.background = hex;
      const pct = ((100 * counts.get(i)) / res.indices.length).toFixed(1);
      b.title = `${hex} · ${pct}% — click to copy`;
      b.setAttribute("aria-label", `${hex}, ${pct} percent. Copy hex`);
      b.dataset.hex = hex;
      els.swatches.append(b);
    });
    if (used.length > MAX_SWATCHES) {
      const more = document.createElement("span");
      more.className = "swatch-more";
      more.textContent = `+${used.length - MAX_SWATCHES}`;
      more.title = `${used.length} colours in use; showing the ${MAX_SWATCHES} most common`;
      els.swatches.append(more);
    }
  }

  // --------------------------------------------------------------- zoom
  function applyZoom() {
    const fit = zoom === "fit";
    els.viewport.classList.toggle("fit", fit);
    els.viewport.classList.toggle("zoomed", !fit);
    if (fit) {
      els.out.style.width = "";
      els.out.style.height = "";
    } else {
      const z = Number(zoom);
      els.out.style.width = `${els.out.width * z}px`;
      els.out.style.height = `${els.out.height * z}px`;
      els.out.style.maxWidth = "none";
      els.out.style.maxHeight = "none";
    }
    if (fit) {
      els.out.style.maxWidth = "";
      els.out.style.maxHeight = "";
    }
    $$("[data-zoom]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.zoom === String(zoom))));
  }
  const ZOOMS = ["fit", "1", "2", "4", "8"];
  function stepZoom(dir) {
    const i = ZOOMS.indexOf(String(zoom));
    zoom = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))];
    applyZoom();
  }

  // ------------------------------------------------------------ compare
  function setCompare(on) {
    comparing = on;
    document.body.classList.toggle("comparing", on);
    els.compare.setAttribute("aria-pressed", String(on));
    els.splitLabel.hidden = !on;
    updateSplit();
  }
  function updateSplit() {
    els.before.style.clipPath = `inset(0 ${100 - splitPct}% 0 0)`;
    els.splitLine.style.left = `calc(${splitPct}% - 1px)`;
    els.split.value = String(Math.round(splitPct));
  }

  // ------------------------------------------------------------- source
  function imageToSource(drawable, w, h, name, cap = MAX_SOURCE) {
    const scale = Math.min(1, cap / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(drawable, 0, 0, cw, ch);
    const id = ctx.getImageData(0, 0, cw, ch);
    return { width: cw, height: ch, data: id.data, name };
  }
  function setSource(src) {
    if (edit) endEdit();
    source = { width: src.width, height: src.height, data: src.data };
    sourceName = (src.name || "pixelate").replace(/\.[^.]+$/, "");
    if (worker) worker.postMessage({ type: "source", image: { width: source.width, height: source.height, data: source.data } });
    schedule(0);
  }
  function loadFile(file) {
    if (!confirmDiscard()) return;
    if (!file || !/^image\//.test(file.type)) {
      toast("That file is not an image");
      return;
    }
    decodeAnimation(file).then((anim) => {
      if (anim) {
        setAnimation(anim);
        setSource(anim.frames[0]);
        els.status.textContent = `Loaded ${file.name}: ${anim.frames.length} frames — press P to play, GIF exports them all`;
        return;
      }
      loadStill(file);
    });
  }
  function loadStill(file) {
    setAnimation(null);
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      setSource(imageToSource(img, img.naturalWidth, img.naturalHeight, file.name));
      URL.revokeObjectURL(url);
      els.status.textContent = `Loaded ${file.name} (${img.naturalWidth}×${img.naturalHeight})`;
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      toast("Could not decode that image");
    };
    img.src = url;
  }
  function demoScene() {
    const w = 480, h = 320;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    const sky = g.createLinearGradient(0, 0, 0, h * 0.7);
    sky.addColorStop(0, "#1b1446");
    sky.addColorStop(0.45, "#c2306b");
    sky.addColorStop(0.75, "#ff9a4d");
    sky.addColorStop(1, "#ffe08a");
    g.fillStyle = sky;
    g.fillRect(0, 0, w, h);
    for (let i = 0; i < 70; i++) {
      g.fillStyle = `rgba(255,255,255,${0.35 + ((i * 37) % 60) / 100})`;
      g.fillRect((i * 97) % w, (i * 53) % (h * 0.35), 2, 2);
    }
    const sun = g.createRadialGradient(330, 175, 10, 330, 175, 70);
    sun.addColorStop(0, "#fff7c2");
    sun.addColorStop(0.6, "#ffd34d");
    sun.addColorStop(1, "rgba(255,160,60,0)");
    g.fillStyle = sun;
    g.beginPath();
    g.arc(330, 175, 70, 0, Math.PI * 2);
    g.fill();
    const ridge = (base, amp, freq, color, phase) => {
      g.fillStyle = color;
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= w; x += 4) g.lineTo(x, base + Math.sin(x * freq + phase) * amp + Math.sin(x * freq * 2.7) * amp * 0.35);
      g.lineTo(w, h);
      g.fill();
    };
    ridge(210, 22, 0.018, "#6b2f73", 0.5);
    ridge(240, 28, 0.012, "#3a1f4d", 2.1);
    ridge(275, 18, 0.025, "#161026", 4.0);
    g.fillStyle = "#0d0a18";
    g.fillRect(0, 292, w, 28);
    g.strokeStyle = "rgba(82,255,143,0.55)";
    for (let i = 0; i < 9; i++) {
      g.beginPath();
      g.moveTo(w / 2, 292);
      g.lineTo((i - 4) * 120 + w / 2, h);
      g.stroke();
    }
    return imageToSource(c, w, h, "demo");
  }

  // ------------------------------------------------------------- webcam
  async function toggleWebcam() {
    if (camStream) return stopWebcam();
    if (!confirmDiscard()) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("Webcam is not available in this browser");
      return;
    }
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
    } catch (err) {
      camStream = null;
      toast(err && err.name === "NotAllowedError" ? "Camera permission was denied" : "Could not start the camera");
      return;
    }
    els.video.srcObject = camStream;
    await els.video.play().catch(() => {});
    els.webcam.setAttribute("aria-pressed", "true");
    els.webcam.textContent = "Stop webcam";
    setAnimation(null);
    els.record.hidden = false;
    sourceName = "webcam";
    requestAnimationFrame(camLoop);
  }
  function stopWebcam() {
    if (camStream) camStream.getTracks().forEach((t) => t.stop());
    camStream = null;
    els.webcam.setAttribute("aria-pressed", "false");
    els.webcam.textContent = "Webcam";
    if (recording) finishRecording();
    els.record.hidden = true;
    if (source && worker) worker.postMessage({ type: "source", image: { width: source.width, height: source.height, data: source.data } });
  }
  function framedParams() {
    const p = params();
    if (p.stability && last && last.rawIndices) p.previousIndices = last.rawIndices;
    return p;
  }

  // ---------------------------------------------------- animated input
  async function decodeAnimation(file) {
    if (typeof ImageDecoder === "undefined" || !/image\/(gif|webp|apng|png)/.test(file.type)) return null;
    try {
      const dec = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type });
      await dec.tracks.ready;
      const count = Math.min(dec.tracks.selectedTrack ? dec.tracks.selectedTrack.frameCount : 1, 300);
      if (count < 2) { dec.close(); return null; }
      const frames = [], delays = [];
      for (let i = 0; i < count; i++) {
        const { image } = await dec.decode({ frameIndex: i });
        frames.push(imageToSource(image, image.displayWidth, image.displayHeight, file.name, 640));
        delays.push(Math.max(20, (image.duration || 100000) / 1000));
        image.close();
      }
      dec.close();
      return { frames, delays, name: file.name };
    } catch (_) {
      return null;
    }
  }
  function setAnimation(anim) {
    stopPlayback();
    animation = anim;
    animIndex = 0;
    els.play.hidden = !anim;
  }
  function togglePlayback() {
    if (!animation) return;
    if (!confirmDiscard()) return;
    if (animTimer) return stopPlayback();
    els.play.setAttribute("aria-pressed", "true");
    els.play.textContent = "❚❚ Pause";
    const tick = () => {
      if (!animation) return;
      if (!camBusy) {
        animIndex = (animIndex + 1) % animation.frames.length;
        const frame = animation.frames[animIndex];
        source = { width: frame.width, height: frame.height, data: frame.data };
        camBusy = true;
        const id = ++jobId;
        pendingId = id;
        const fp = framedParams();
        if (worker) worker.postMessage({ type: "frame", id, params: fp, image: { width: frame.width, height: frame.height, data: frame.data } });
        else {
          try { handleResult(Object.assign({ id }, E.render(fp, source))); } catch (err) { handleError(id, err); }
        }
      }
      animTimer = setTimeout(tick, animation.delays[animIndex] || 100);
    };
    animTimer = setTimeout(tick, 0);
  }
  function stopPlayback() {
    clearTimeout(animTimer);
    animTimer = 0;
    camBusy = false;
    els.play.setAttribute("aria-pressed", "false");
    els.play.textContent = "▶ Play";
  }
  async function exportAnimation(base) {
    const anim = animation;
    const frames = [];
    let prev = null;
    const p0 = params();
    for (let i = 0; i < anim.frames.length; i++) {
      const p = Object.assign({}, p0);
      if (p.stability && prev) p.previousIndices = prev;
      const res = E.render(p, anim.frames[i]);
      prev = res.rawIndices;
      const f = gifFrame(res);
      if (!f) return toast("GIF needs 256 colours or fewer");
      frames.push(Object.assign(f, { delay: anim.delays[i] }));
      if (i % 3 === 0) {
        els.status.textContent = `Rendering frame ${i + 1} / ${anim.frames.length}…`;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    const same = frames.every((f) => JSON.stringify(f.palette) === JSON.stringify(frames[0].palette));
    const bytes = PixelateGIF.encodeGIF({
      width: frames[0].w, height: frames[0].h, palette: frames[0].palette, loop: 0,
      frames: frames.map((f) => ({ indices: f.indices, palette: same ? null : f.palette, delay: f.delay })),
    });
    download(new Blob([bytes], { type: "image/gif" }), base + ".gif");
    toast(`Saved ${frames.length}-frame GIF`);
    els.status.textContent = `Exported ${frames.length} frames`;
  }

  // ------------------------------------------------------ contact sheet
  function capSource(src, cap) {
    if (Math.max(src.width, src.height) <= cap) return src;
    const c = document.createElement("canvas");
    c.width = src.width;
    c.height = src.height;
    c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(src.data), src.width, src.height), 0, 0);
    return imageToSource(c, src.width, src.height, "sheet", cap);
  }
  function sheetItems(kind) {
    if (kind === "hardware") return [["", "free palette (current settings)"]].concat(Object.entries(DATA.hardware).map(([k, m]) => [k, m.title]));
    if (kind === "presets") return Object.entries(DATA.presets).map(([k, p]) => [k, p.description]);
    return Object.entries(DATA.dithers).map(([k, d]) => [k, d]);
  }
  function sheetParams(kind, key) {
    if (kind === "presets") {
      const p = E.presetParams(key);
      return Object.assign(p, { pixelSize: Math.min(p.pixelSize || 96, 128), upscale: 1, scale: 1, curvature: 0 });
    }
    const p = params();
    Object.assign(p, { upscale: 1, scale: 1, grid: false, stability: 0 });
    if (kind === "hardware") {
      p.hardware = key || null;
      p.pixelSize = key ? Math.min(160, Math.max(...DATA.hardware[key].native)) : Math.min(state.pixelSize, 128);
    } else {
      p.dither = key;
      p.pixelSize = Math.min(state.pixelSize, 128);
    }
    return p;
  }
  async function renderSheet() {
    const token = ++sheetToken;
    if (!source) return;
    const small = capSource(source, 400);
    els.sheetGrid.textContent = "";
    const tiles = sheetItems(sheetKind).map(([key, label]) => {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "tile";
      tile.dataset.key = key;
      tile.innerHTML = "<canvas></canvas><strong></strong><small></small>";
      tile.querySelector("strong").textContent = key || "free";
      tile.querySelector("small").textContent = label;
      els.sheetGrid.append(tile);
      return tile;
    });
    for (const tile of tiles) {
      await new Promise((r) => setTimeout(r, 0));
      if (token !== sheetToken) return;
      try {
        const res = E.render(sheetParams(sheetKind, tile.dataset.key), small);
        const c = tile.querySelector("canvas");
        c.width = res.image.width;
        c.height = res.image.height;
        c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(res.image.data.buffer || res.image.data), c.width, c.height), 0, 0);
        const dith = sheetKind !== "dithers" && res.stats.dither && res.stats.dither !== "auto" ? ` · ${res.stats.dither}` : "";
        tile.querySelector("small").textContent += ` · ${res.stats.colorsUsed} colours${dith} · ${res.stats.ms} ms`;
      } catch (err) {
        tile.querySelector("small").textContent = "failed: " + err.message;
      }
    }
  }
  function setSheet(on) {
    document.body.classList.toggle("sheet-open", on);
    els.sheet.hidden = !on;
    els.sheetBtn.setAttribute("aria-pressed", String(on));
    if (on) renderSheet();
    else sheetToken++;
  }
  function applySheetChoice(key) {
    if (sheetKind === "presets") applyPreset(key);
    else {
      if (sheetKind === "hardware") {
        state.hardware = key;
        if (key) state.pixelSize = Math.max(...DATA.hardware[key].native);
      } else state.dither = key;
      activePreset = null;
      syncUI();
      schedule(0);
    }
    setSheet(false);
  }

  function camLoop() {
    if (!camStream) return;
    const v = els.video;
    if (!camBusy && v.videoWidth) {
      const frame = imageToSource(v, v.videoWidth, v.videoHeight, "webcam");
      camBusy = true;
      source = { width: frame.width, height: frame.height, data: frame.data };
      const id = ++jobId;
      pendingId = id;
      const fp = framedParams();
      if (worker) worker.postMessage({ type: "frame", id, params: fp, image: { width: frame.width, height: frame.height, data: frame.data } });
      else {
        try {
          handleResult(Object.assign({ id }, E.render(fp, source)));
        } catch (err) {
          handleError(id, err);
        }
      }
    }
    requestAnimationFrame(camLoop);
  }

  // ------------------------------------------------------------- export
  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function exportAs(kind) {
    if (!last) return;
    const base = `${sourceName}_pixel`;
    const pal = last.palette;
    if (kind === "png") {
      els.out.toBlob((b) => b && download(b, base + ".png"), "image/png");
    } else if (kind === "svg") {
      download(new Blob([E.toSVG(last.indices, last.logicalWidth, last.logicalHeight, pal, last.alpha)], { type: "image/svg+xml" }), base + ".svg");
    } else if (kind === "json") {
      download(new Blob([E.toJSON(last.indices, last.logicalWidth, last.logicalHeight, pal)], { type: "application/json" }), base + ".json");
    } else if (kind === "gpl") {
      download(new Blob([E.toGPL(pal, base)], { type: "text/plain" }), base + ".gpl");
    } else if (kind === "gif") {
      if (animation) return exportAnimation(base);
      const frame = gifFrame(last);
      if (!frame) return toast("GIF needs 256 colours or fewer");
      const bytes = PixelateGIF.encodeGIF({ width: frame.w, height: frame.h, palette: frame.palette, frames: [{ indices: frame.indices, delay: 100 }] });
      download(new Blob([bytes], { type: "image/gif" }), base + ".gif");
    } else if (kind === "hex") {
      download(new Blob([E.toHEX(pal)], { type: "text/plain" }), base + ".hex");
    } else if (kind === "aseprite") {
      if (animation && !edit) return exportAnimationAseprite(base);
      const masks = last.alpha ? [alphaMask(last.alpha)] : null;
      PixelateNative.toAseprite([last.indices], last.logicalWidth, last.logicalHeight, pal, [100], masks)
        .then((bytes) => {
          download(new Blob([bytes], { type: "application/octet-stream" }), base + ".aseprite");
          toast("Saved an indexed Aseprite sprite");
        })
        .catch((err) => toast(err.message));
    } else if (kind === "scr" || kind === "kla" || kind === "p8") {
      const write = { scr: PixelateNative.toZxScr, kla: PixelateNative.toKoala, p8: PixelateNative.toPico8 }[kind];
      try {
        const out = write(last.indices, last.logicalWidth, last.logicalHeight, pal, sourceName);
        download(new Blob([out], { type: kind === "p8" ? "text/plain" : "application/octet-stream" }), base + "." + kind);
        toast({
          scr: "Saved a ZX Spectrum screen — load it in any Spectrum emulator",
          kla: "Saved a Koala Painter picture — open it in a C64 emulator",
          p8: "Saved a PICO-8 cart — run it with `load` in PICO-8",
        }[kind]);
      } catch (err) {
        toast(err.message);
      }
    }
  }
  function alphaMask(alpha) {
    return Uint8Array.from(alpha, (a) => (a < 128 ? 1 : 0));
  }
  async function exportAnimationAseprite(base) {
    const anim = animation;
    const p0 = params();
    const pal = [], seen = new Map(), frames = [], masks = [];
    let prev = null, w = 0, h = 0;
    for (let i = 0; i < anim.frames.length; i++) {
      const p = Object.assign({}, p0);
      if (p.stability && prev) p.previousIndices = prev;
      const res = E.render(p, anim.frames[i]);
      prev = res.rawIndices;
      const remap = res.palette.map((c) => {
        const k = (c[0] << 16) | (c[1] << 8) | c[2];
        if (!seen.has(k)) {
          seen.set(k, pal.length);
          pal.push([c[0], c[1], c[2]]);
        }
        return seen.get(k);
      });
      frames.push(Int32Array.from(res.indices, (v) => remap[v]));
      masks.push(res.alpha ? alphaMask(res.alpha) : null);
      w = res.logicalWidth;
      h = res.logicalHeight;
      if (i % 3 === 0) {
        els.status.textContent = `Rendering frame ${i + 1} / ${anim.frames.length}…`;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    try {
      const bytes = await PixelateNative.toAseprite(frames, w, h, pal, anim.delays, masks.some(Boolean) ? masks : null);
      download(new Blob([bytes], { type: "application/octet-stream" }), base + ".aseprite");
      toast(`Saved a ${frames.length}-frame Aseprite sprite`);
      els.status.textContent = `Exported ${frames.length} frames`;
    } catch (err) {
      toast(err.message);
    }
  }

  // ------------------------------------------------------ GIF recording
  const MAX_FRAMES = 90;
  const MAX_MS = 8000;
  function gifFrame(res) {
    if (!res || res.palette.length > 256) return null;
    const f = Math.max(1, Math.min(4, state.upscale | 0));
    return {
      indices: PixelateGIF.scaleIndices(res.indices, res.logicalWidth, res.logicalHeight, f),
      palette: res.palette.map((c) => [c[0], c[1], c[2]]),
      w: res.logicalWidth * f,
      h: res.logicalHeight * f,
    };
  }
  function captureFrame(res) {
    const frame = gifFrame(res);
    if (!frame) {
      toast("Recording stopped: more than 256 colours");
      return finishRecording();
    }
    const first = recording.frames[0];
    if (first && (first.w !== frame.w || first.h !== frame.h)) return finishRecording();
    frame.t = performance.now();
    recording.frames.push(frame);
    els.record.textContent = `■ Stop · ${recording.frames.length}`;
    if (recording.frames.length >= MAX_FRAMES || frame.t - recording.start >= MAX_MS) finishRecording();
  }
  function toggleRecording() {
    if (!camStream) return;
    if (recording) return finishRecording();
    recording = { frames: [], start: performance.now() };
    els.record.setAttribute("aria-pressed", "true");
    els.record.textContent = "■ Stop · 0";
  }
  function finishRecording() {
    const rec = recording;
    recording = null;
    els.record.setAttribute("aria-pressed", "false");
    els.record.textContent = "● Record GIF";
    if (!rec || rec.frames.length < 2) return toast("Recording too short");
    const frames = rec.frames;
    const sameColors = frames.every((f) => JSON.stringify(f.palette) === JSON.stringify(frames[0].palette));
    const gifFrames = frames.map((f, i) => ({
      indices: f.indices,
      palette: sameColors ? null : f.palette,
      delay: i + 1 < frames.length ? frames[i + 1].t - f.t : (frames[i].t - frames[0].t) / Math.max(1, i),
    }));
    try {
      const bytes = PixelateGIF.encodeGIF({ width: frames[0].w, height: frames[0].h, palette: frames[0].palette, frames: gifFrames, loop: 0 });
      download(new Blob([bytes], { type: "image/gif" }), `webcam_pixel_${frames.length}f.gif`);
      toast(`Saved ${frames.length}-frame GIF`);
    } catch (err) {
      toast("GIF export failed: " + err.message);
    }
  }

  // --------------------------------------------------------- share hash
  const HASH_KEYS = Object.keys(WEB_DEFAULTS);
  function writeHash() {
    const q = new URLSearchParams();
    HASH_KEYS.forEach((k) => {
      const v = state[k];
      const d = WEB_DEFAULTS[k];
      if (k === "customPalette") {
        if (v && v.length) q.set(k, v.map((h) => h.replace("#", "")).join("-"));
        return;
      }
      if (v !== d && !(v == null && d == null) && String(v) !== String(d)) q.set(k, String(v));
    });
    if (activePreset) q.set("preset", activePreset);
    const hash = q.toString();
    history.replaceState(null, "", hash ? `#${hash}` : location.pathname + location.search);
  }
  function readHash() {
    if (!location.hash) return;
    const q = new URLSearchParams(location.hash.slice(1));
    const preset = q.get("preset");
    if (preset && DATA.presets[preset]) presetState(preset); // base, then overrides
    q.forEach((v, k) => {
      if (k === "preset") return;
      if (!(k in WEB_DEFAULTS)) return;
      const d = WEB_DEFAULTS[k];
      if (k === "customPalette") state[k] = v.split("-").filter((h) => /^[0-9a-f]{6}$/i.test(h)).map((h) => "#" + h.toLowerCase());
      else if (typeof d === "boolean") state[k] = v === "true";
      else if (typeof d === "number") state[k] = Number(v);
      else if (v === "null") state[k] = null;
      else state[k] = v;
    });
    if (state.palette !== "auto" && !DATA.palettes[state.palette] && !DATA.paletteAliases[state.palette]) state.palette = WEB_DEFAULTS.palette;
    if (state.hardware && !DATA.hardware[state.hardware]) state.hardware = "";
    if (!DATA.dithers[state.dither]) state.dither = WEB_DEFAULTS.dither;
  }

  // ------------------------------------------------------------ presets
  function applyPreset(name) {
    presetState(name);
    syncUI();
    schedule(0);
    toast(`${name}: ${DATA.presets[name].description}`);
  }
  function presetState(name) {
    const p = E.presetParams(name);
    state = Object.assign({}, WEB_DEFAULTS, p, {
      hardware: p.hardware || "",
      posterize: p.posterize || 0,
      seed: p.seed == null ? 0 : p.seed,
      customPalette: null,
      outlineColor: p.outlineColor || null,
    });
    if (state.hardware && !("pixel_size" in DATA.presets[name].options)) state.pixelSize = Math.max(...DATA.hardware[state.hardware].native);
    activePreset = name;
  }

  // --------------------------------------------------------------- misc
  let toastTimer = 0;
  function toast(msg) {
    let t = $(".toast");
    if (!t) {
      t = document.createElement("div");
      t.className = "toast";
      t.setAttribute("role", "status");
      document.body.append(t);
    }
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2200);
  }
  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${label}`);
    } catch (_) {
      window.prompt("Copy this:", text);
    }
  }

  // ------------------------------------------------------------- worker
  function startWorker() {
    if (typeof Worker === "undefined" || location.protocol === "file:") return null;
    try {
      const w = new Worker("worker.js");
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === "result") handleResult(m);
        else if (m.type === "error") handleError(m.id, m.message);
      };
      w.onerror = (e) => {
        e.preventDefault();
        worker = null; // fall back to the main thread
        if (source) schedule(0);
      };
      return w;
    } catch (_) {
      return null;
    }
  }

  // -------------------------------------------------------- pixel editor
  // Edits the logical index map in place (always palette-locked), so every
  // export — PNG, GIF, SVG, JSON, Aseprite, .scr, .kla, .p8 — carries them.
  // Conversion settings lock while editing; effects re-run via E.finish().
  const POST_KEYS = new Set(["upscale", "upscaler", "grid", "crt", "scanlines", "phosphor", "chromatic", "colorBleed", "curvature", "scale", "stable"]);
  const MAX_UNDO = 100;
  let stroke = null;

  function convKey() {
    const p = params();
    POST_KEYS.forEach((k) => delete p[k]);
    return JSON.stringify(p);
  }
  function confirmDiscard() {
    if (!edit) return true;
    if (edit.dirty && !confirm("Discard your pixel edits? (Export first to keep them.)")) return false;
    endEdit();
    return true;
  }
  function toggleEdit() {
    if (edit) {
      if (!confirmDiscard()) return;
      return schedule(0);
    }
    if (!last) return;
    if (camStream || animTimer) return toast("Pause the webcam or animation to edit pixels");
    const counts = new Map();
    for (const v of last.indices) counts.set(v, (counts.get(v) || 0) + 1);
    let color = 0, best = -1;
    counts.forEach((n, k) => {
      if (n > best) {
        best = n;
        color = k;
      }
    });
    edit = {
      idx: Int32Array.from(last.indices), w: last.logicalWidth, h: last.logicalHeight,
      pal: last.palette.map((c) => [c[0], c[1], c[2]]), alpha: last.alpha ? Uint8Array.from(last.alpha) : null,
      stats: last.stats, conv: convKey(), state: Object.assign({}, state),
      color, tool: "pencil", undo: [], redo: [], dirty: false, counts,
    };
    if (zoom === "fit" && Math.max(edit.w, edit.h) <= 160) {
      zoom = "8";
      applyZoom();
    }
    updateEditUI();
    requestEditRefresh();
    toast("Pixel editor: draw on the image · B pencil · F fill · I pick · X erase · Ctrl/⌘ Z undo");
  }
  function endEdit() {
    edit = null;
    stroke = null;
    updateEditUI();
  }
  function lockControls(on) {
    $$(".rail [data-key], .rail select, .rail textarea, #outlineColor, #outlineCustom, #presets button").forEach((el) => {
      if (!POST_KEYS.has(el.dataset.key)) el.disabled = on;
    });
    if (!on) syncUI(); // restores the palette select's own disabled rule
  }
  function updateEditUI() {
    const on = !!edit;
    els.editBtn.setAttribute("aria-pressed", String(on));
    els.editBtn.textContent = on ? "✕ Exit editor" : "✎ Edit pixels";
    els.editbar.hidden = !on;
    els.lockNote.hidden = !on;
    els.viewport.classList.toggle("editing", on);
    lockControls(on);
    if (!on) return;
    $$("[data-tool]", els.editbar).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tool === edit.tool)));
    const c = edit.pal[edit.color] || [0, 0, 0];
    els.inkSwatch.style.background = E.rgbToHex(c);
    els.inkSwatch.title = "Current colour " + E.rgbToHex(c);
    els.undoBtn.disabled = !edit.undo.length;
    els.redoBtn.disabled = !edit.redo.length;
    renderEditPalette();
  }
  function renderEditPalette() {
    let order = edit.pal.map((_, i) => i);
    if (order.length > 64) {
      // huge generated palettes (HAM): the 64 most used, plus the current colour
      order = order.sort((a, b) => (edit.counts.get(b) || 0) - (edit.counts.get(a) || 0)).slice(0, 64);
      if (!order.includes(edit.color)) order.push(edit.color);
      order.sort((a, b) => a - b);
    }
    const key = order.join(",") + "|" + edit.color;
    if (els.editPalette.dataset.key === key) return;
    els.editPalette.dataset.key = key;
    els.editPalette.textContent = "";
    order.forEach((i) => {
      const hex = E.rgbToHex(edit.pal[i]);
      const b = document.createElement("button");
      b.type = "button";
      b.style.background = hex;
      b.dataset.index = String(i);
      b.title = hex;
      b.setAttribute("aria-label", "Paint with " + hex);
      b.setAttribute("aria-pressed", String(i === edit.color));
      els.editPalette.append(b);
    });
  }
  function setTool(tool) {
    if (!edit) return;
    edit.tool = tool;
    updateEditUI();
  }
  function snapshot() {
    return { idx: Int32Array.from(edit.idx), alpha: edit.alpha ? Uint8Array.from(edit.alpha) : null };
  }
  function restore(snap) {
    edit.idx = snap.idx;
    edit.alpha = snap.alpha;
  }
  function undo() {
    if (!edit || !edit.undo.length) return;
    edit.redo.push(snapshot());
    restore(edit.undo.pop());
    edit.dirty = edit.undo.length > 0;
    afterEdit();
  }
  function redo() {
    if (!edit || !edit.redo.length) return;
    edit.undo.push(snapshot());
    restore(edit.redo.pop());
    edit.dirty = true;
    afterEdit();
  }
  function afterEdit() {
    edit.counts = new Map();
    for (const v of edit.idx) edit.counts.set(v, (edit.counts.get(v) || 0) + 1);
    updateEditUI();
    requestEditRefresh();
  }
  function requestEditRefresh() {
    if (!editRaf) editRaf = requestAnimationFrame(refreshEdit);
  }
  function refreshEdit() {
    editRaf = 0;
    if (!edit) return;
    const t0 = performance.now();
    const image = E.finish(edit.idx, edit.w, edit.h, edit.pal, edit.alpha, params());
    const used = new Set(edit.idx);
    pendingId = ++jobId; // any in-flight worker render is now stale
    handleResult({
      id: pendingId, fromEdit: true, image, indices: edit.idx, rawIndices: edit.idx, palette: edit.pal,
      alpha: edit.alpha, logicalWidth: edit.w, logicalHeight: edit.h,
      stats: Object.assign({}, edit.stats, {
        ms: Math.round(performance.now() - t0), colorsUsed: used.size, paletteSize: edit.pal.length,
        tiles: E.countTiles(edit.idx, edit.w, edit.h, 8), dither: null,
      }),
    });
  }
  function clashNote() {
    const m = state.hardware && DATA.hardware[state.hardware];
    if (!edit || !edit.dirty || !m || m.kind !== "cells") return "";
    const cw = m.cell[0] * m.pixelWidth, ch = m.cell[1], limit = m.perCell + m.shared;
    let bad = 0;
    for (let cy = 0; cy < edit.h; cy += ch) {
      for (let cx = 0; cx < edit.w; cx += cw) {
        const set = new Set();
        for (let y = cy; y < Math.min(edit.h, cy + ch); y++) for (let x = cx; x < Math.min(edit.w, cx + cw); x++) set.add(edit.idx[y * edit.w + x]);
        if (set.size > limit) bad++;
      }
    }
    return bad ? ` · ⚠ ${bad} cell${bad > 1 ? "s" : ""} over ${m.title}'s ${limit}-colour limit` : ` · ${m.title} rules kept`;
  }
  function artPixel(e) {
    const r = els.out.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * edit.w);
    const y = Math.floor(((e.clientY - r.top) / r.height) * edit.h);
    return x >= 0 && y >= 0 && x < edit.w && y < edit.h ? [x, y] : null;
  }
  function pixelWidth() {
    const m = state.hardware && DATA.hardware[state.hardware];
    return m ? m.pixelWidth || 1 : 1; // C64 multicolor pixels are double-wide
  }
  function paint(x, y) {
    const pw = pixelWidth();
    const x0 = x - (x % pw);
    let changed = false;
    for (let k = 0; k < pw && x0 + k < edit.w; k++) {
      const i = y * edit.w + x0 + k;
      if (edit.tool === "erase") {
        if (!edit.alpha) edit.alpha = new Uint8Array(edit.w * edit.h).fill(255);
        if (edit.alpha[i] !== 0) {
          edit.alpha[i] = 0;
          changed = true;
        }
      } else {
        if (edit.idx[i] !== edit.color) {
          edit.idx[i] = edit.color;
          changed = true;
        }
        if (edit.alpha && edit.alpha[i] < 128) {
          edit.alpha[i] = 255;
          changed = true;
        }
      }
    }
    return changed;
  }
  function line(x0, y0, x1, y1) {
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy, changed = false;
    for (;;) {
      changed = paint(x0, y0) || changed;
      if (x0 === x1 && y0 === y1) return changed;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y0 += sy;
      }
    }
  }
  function flood(x, y) {
    const w = edit.w, h = edit.h, start = y * w + x;
    const visible = (i) => !edit.alpha || edit.alpha[i] >= 128;
    const target = edit.idx[start], targetVis = visible(start);
    const erase = edit.tool === "erase";
    if (!erase && targetVis && target === edit.color) return false;
    const seen = new Uint8Array(w * h), stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      if (erase) {
        if (!edit.alpha) edit.alpha = new Uint8Array(w * h).fill(255);
        edit.alpha[i] = 0;
      } else {
        edit.idx[i] = edit.color;
        if (edit.alpha) edit.alpha[i] = 255;
      }
      const px = i % w, py = (i / w) | 0;
      const nbrs = [px > 0 ? i - 1 : -1, px < w - 1 ? i + 1 : -1, py > 0 ? i - w : -1, py < h - 1 ? i + w : -1];
      for (const n of nbrs) {
        if (n >= 0 && !seen[n] && visible(n) === targetVis && (!targetVis || edit.idx[n] === target)) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    return true;
  }
  function beginStroke(e) {
    const at = artPixel(e);
    if (!at) return false;
    const [x, y] = at;
    if (edit.tool === "pick" || e.altKey) {
      if (!edit.alpha || edit.alpha[y * edit.w + x] >= 128) edit.color = edit.idx[y * edit.w + x];
      if (edit.tool === "pick") edit.tool = "pencil";
      updateEditUI();
      return true;
    }
    const before = snapshot();
    const changed = edit.tool === "fill" ? flood(x, y) : paint(x, y);
    stroke = { before, changed, x, y };
    if (edit.tool === "fill") endStroke();
    else requestEditRefresh();
    return true;
  }
  function moveStroke(e) {
    if (!stroke) return;
    const at = artPixel(e);
    if (!at) return;
    if (line(stroke.x, stroke.y, at[0], at[1])) stroke.changed = true;
    stroke.x = at[0];
    stroke.y = at[1];
    requestEditRefresh();
  }
  function endStroke() {
    if (!stroke) return;
    if (stroke.changed) {
      edit.undo.push(stroke.before);
      if (edit.undo.length > MAX_UNDO) edit.undo.shift();
      edit.redo = [];
      edit.dirty = true;
    }
    stroke = null;
    afterEdit();
  }

  // -------------------------------------------------------------- wire
  function wire() {
    document.addEventListener("input", (e) => {
      if (e.target.matches("[data-key]")) onControl(e);
    });
    document.addEventListener("change", (e) => {
      if (e.target.matches("select[data-key], input[type=checkbox][data-key]")) onControl(e);
    });
    els.customPalette.addEventListener("input", () => {
      state.customPalette = parseHexList(els.customPalette.value);
      activePreset = null;
      els.palette.disabled = !!state.customPalette || !!state.hardware;
      schedule(200);
    });
    const outlineInk = () => {
      state.outlineColor = els.outlineCustom.checked ? els.outlineColor.value : null;
      schedule();
    };
    els.outlineColor.addEventListener("input", outlineInk);
    els.outlineCustom.addEventListener("change", outlineInk);
    els.presets.addEventListener("click", (e) => {
      const b = e.target.closest("[data-preset]");
      if (b) applyPreset(b.dataset.preset);
    });
    $$("[data-zoom]").forEach((b) =>
      b.addEventListener("click", () => {
        zoom = b.dataset.zoom;
        applyZoom();
      })
    );
    els.compare.addEventListener("click", () => setCompare(!comparing));
    els.split.addEventListener("input", () => {
      splitPct = Number(els.split.value);
      updateSplit();
    });
    $$("[data-export]").forEach((b) => b.addEventListener("click", () => exportAs(b.dataset.export)));
    els.swatches.addEventListener("click", (e) => {
      const b = e.target.closest(".swatch");
      if (b) copyText(b.dataset.hex, b.dataset.hex);
    });
    els.file.addEventListener("change", () => els.file.files[0] && loadFile(els.file.files[0]));
    els.webcam.addEventListener("click", toggleWebcam);
    els.record.addEventListener("click", toggleRecording);
    els.play.addEventListener("click", togglePlayback);
    els.sheetBtn.addEventListener("click", () => setSheet(els.sheet.hidden));
    els.editBtn.addEventListener("click", toggleEdit);
    els.undoBtn.addEventListener("click", undo);
    els.redoBtn.addEventListener("click", redo);
    els.editbar.addEventListener("click", (e) => {
      const tool = e.target.closest("[data-tool]");
      if (tool) return setTool(tool.dataset.tool);
      const sw = e.target.closest("[data-index]");
      if (sw && edit) {
        edit.color = Number(sw.dataset.index);
        if (edit.tool === "pick" || edit.tool === "erase") edit.tool = "pencil";
        updateEditUI();
      }
    });
    els.sheet.addEventListener("click", (e) => {
      const seg = e.target.closest("[data-sheet]");
      if (seg) {
        sheetKind = seg.dataset.sheet;
        $$("[data-sheet]").forEach((b) => b.setAttribute("aria-pressed", String(b === seg)));
        renderSheet();
        return;
      }
      const tile = e.target.closest(".tile");
      if (tile) applySheetChoice(tile.dataset.key);
    });
    els.share.addEventListener("click", () => {
      writeHash();
      copyText(location.href, "share link");
    });
    els.help.addEventListener("click", () => els.helpDialog.showModal());
    els.reset.addEventListener("click", () => {
      state = Object.assign({}, WEB_DEFAULTS);
      activePreset = null;
      syncUI();
      schedule(0);
    });

    // drag & drop / paste
    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
      dragDepth++;
      document.body.classList.add("dropping");
    });
    window.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) document.body.classList.remove("dropping");
    });
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", (e) => {
      e.preventDefault();
      dragDepth = 0;
      document.body.classList.remove("dropping");
      const f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });
    window.addEventListener("paste", (e) => {
      const item = Array.from((e.clipboardData && e.clipboardData.items) || []).find((i) => i.type.startsWith("image/"));
      if (item) {
        e.preventDefault();
        loadFile(item.getAsFile());
      }
    });

    // split drag + pan
    let drag = null;
    els.viewport.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (edit && !comparing && beginStroke(e)) {
        e.preventDefault();
        if (stroke) els.viewport.setPointerCapture(e.pointerId);
        return;
      }
      if (comparing) {
        drag = { mode: "split" };
        moveSplit(e);
      } else if (zoom !== "fit") {
        drag = { mode: "pan", x: e.clientX, y: e.clientY, sl: els.viewport.scrollLeft, st: els.viewport.scrollTop };
        els.viewport.classList.add("dragging");
      }
      if (drag) els.viewport.setPointerCapture(e.pointerId);
    });
    els.viewport.addEventListener("pointermove", (e) => {
      if (stroke) return moveStroke(e);
      if (!drag) return;
      if (drag.mode === "split") moveSplit(e);
      else {
        els.viewport.scrollLeft = drag.sl - (e.clientX - drag.x);
        els.viewport.scrollTop = drag.st - (e.clientY - drag.y);
      }
    });
    const endDrag = () => {
      endStroke();
      drag = null;
      els.viewport.classList.remove("dragging");
    };
    els.viewport.addEventListener("pointerup", endDrag);
    els.viewport.addEventListener("pointercancel", endDrag);
    function moveSplit(e) {
      const r = els.out.getBoundingClientRect();
      splitPct = Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100));
      updateSplit();
    }

    // share links pasted into an open tab
    window.addEventListener("hashchange", () => {
      state = Object.assign({}, WEB_DEFAULTS);
      activePreset = null;
      readHash();
      syncUI();
      schedule(0);
    });

    // keyboard
    document.addEventListener("keydown", (e) => {
      if (edit && (e.metaKey || e.ctrlKey) && !e.altKey && !e.target.closest("input, select, textarea, [contenteditable]")) {
        const key = e.key.toLowerCase();
        if (key === "z") (e.shiftKey ? redo : undo)();
        else if (key === "y") redo();
        else return;
        return e.preventDefault();
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target.closest("input, select, textarea, [contenteditable]") || els.helpDialog.open) return;
      const k = e.key;
      const tools = { b: "pencil", f: "fill", i: "pick", x: "erase" };
      if (edit && tools[k.toLowerCase()]) setTool(tools[k.toLowerCase()]);
      else if (k === "e" || k === "E" || (k === "Escape" && edit)) toggleEdit();
      else if (k === "c" || k === "C") setCompare(!comparing);
      else if (k === "g" || k === "G") {
        state.grid = !state.grid;
        syncUI();
        schedule(0);
      } else if (k === "+" || k === "=") stepZoom(1);
      else if (k === "-" || k === "_") stepZoom(-1);
      else if (k === "0") {
        zoom = "fit";
        applyZoom();
      } else if (k === "d" || k === "D") exportAs("png");
      else if (k === "v" || k === "V") toggleRecording();
      else if (k === "s" || k === "S") setSheet(els.sheet.hidden);
      else if (k === "p" || k === "P") togglePlayback();
      else if (k === "r" || k === "R") {
        const names = Object.keys(DATA.presets).filter((n) => n !== activePreset);
        applyPreset(names[Math.floor(Math.random() * names.length)]);
      } else if (k === "?") els.helpDialog.showModal();
      else return;
      e.preventDefault();
    });
  }

  // --------------------------------------------------------------- boot
  populate();
  readHash();
  syncUI();
  wire();
  worker = startWorker();
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  if ("serviceWorker" in navigator && (location.protocol === "https:" || localHost)) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  setSource(demoScene());
  els.status.textContent = "Demo scene loaded — open, drop or paste an image to convert it.";
})();
