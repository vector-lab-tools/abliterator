// Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
//
// The page is a control surface. The backend plays the sound through the sound card; this page sends
// moves and polls the engine's and the desk's state a few times a second.
// Four views: Synth, Session, Tune and Listen. The browser on the left holds the saved clips for all of them.
"use strict";
const $ = (s) => document.querySelector(s);
const PAGE_ERR = { last: 0 };
function pageError(msg) {
  try { const a = JSON.parse(localStorage.getItem("aa-errors") || "[]"); a.push({ t: new Date().toISOString(), msg: String(msg).slice(0, 500) }); localStorage.setItem("aa-errors", JSON.stringify(a.slice(-20))); } catch (e) { /* storage blocked */ }
  if (Date.now() - PAGE_ERR.last > 10000 && typeof info === "function") { PAGE_ERR.last = Date.now(); try { info(`The page hit an error: ${String(msg).slice(0, 140)}`, "bad", 8000); } catch (e) { /* the notice itself failed */ } }
}
window.addEventListener("error", (e) => pageError(`${e.message} (${(e.filename || "").split("/").pop()}:${e.lineno})`));
window.addEventListener("unhandledrejection", (e) => pageError(e.reason?.stack || e.reason));
const STILL = (() => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } })();
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };

// Plugin mode (?plugin=1): the page in the Abliterator plugin's window in a host such as Live. The host arranges, mixes,
// records and watches the CPU, and the sound goes out through the plugin, so the page leaves out the Session and Listen
// views, the stores of takes, clips and exports, and the sound card's readouts. The class on <html> keys the CSS.
const PLUGIN = new URLSearchParams(location.search).get("plugin") === "1";
if (PLUGIN) document.documentElement.classList.add("plugin");
// Inside the plugin's web view (window.__JUCE__, from JUCE's native integration) the top bar shows the plugin's
// readings, sent ten times a second as abliteratorStatus, and its zoom buttons send abliteratorZoom back. The page's
// messages move from the bottom info bar, hidden in plugin mode, into the same bar.
if (PLUGIN && window.__JUCE__?.backend) {
  const be = window.__JUCE__.backend, bar = document.getElementById("plugbar");
  bar.hidden = false;
  bar.querySelector("#pl-msg").replaceWith(document.getElementById("infotext"));
  document.getElementById("pl-zout").addEventListener("click", () => be.emitEvent("abliteratorZoom", { step: -1 }));
  document.getElementById("pl-zin").addEventListener("click", () => be.emitEvent("abliteratorZoom", { step: 1 }));
  document.getElementById("pl-reload").addEventListener("click", () => location.reload());
  be.addEventListener("abliteratorStatus", (s) => {
    const st = document.getElementById("pl-state"), d = document.getElementById("pl-detail");
    st.textContent = `Engine ${s.state}`;
    st.className = "pl-state" + (s.state === "playing" ? " playing" : "");
    d.textContent = `Fill ${(+s.fillMs).toFixed(1)} ms · Dropouts ${s.underruns} · ${s.hostRate ? s.hostRate + " Hz" : "–"}`;
    d.className = "pl-detail" + (s.behind ? " behind" : "");
    d.title = s.behind ? "The engine is falling behind" : "The sound buffered ahead of Live, the dropouts the plugin has counted, and Live's sample rate";
    document.getElementById("pl-zoom").textContent = `${Math.round(s.zoom * 100)}%`;
    document.getElementById("pl-zout").disabled = s.zoom <= s.zoomMin + 0.001;
    document.getElementById("pl-zin").disabled = s.zoom >= s.zoomMax - 0.001;
  });
}
const OUTNAME = PLUGIN ? "the plugin" : "the sound card";   // where the sound goes, in help text

async function api(path, body) {
  const opt = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-Abliterator": "1" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

// The first call runs at once, then at most one per `ms` while calls keep coming, and the last always runs.
function throttle(fn, ms) {
  let last = 0, timer = null;
  return () => {
    const wait = ms - (performance.now() - last);
    if (wait <= 0) { clearTimeout(timer); timer = null; last = performance.now(); fn(); }
    else if (!timer) timer = setTimeout(() => { timer = null; last = performance.now(); fn(); }, wait);
  };
}

// ------------------------------------------------------------- the info bar
let infoUntil = 0;
function info(msg, kind = "", ms = 4000) { $("#infotext").textContent = msg; $("#infotext").className = kind; infoUntil = Date.now() + ms; }
const fail = (e) => info(e.message || String(e), "bad");

// ------------------------------------------------------------- theme
const THEMES = ["system", "light", "dark"];
function setTheme(t) {
  if (t === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
}
// Dark unless a theme was picked in Settings. The old "aa-theme" key held no choice (every load wrote it).
let theme = "dark";
try { localStorage.removeItem("aa-theme"); theme = localStorage.getItem("aa-theme-picked") || "dark"; } catch (e) { /* private window */ }
setTheme(theme);
// Rack colours (Settings › Display): the panels behind the model rows, Sources and Effects tinted, each card then given
// a dark edge and shadow (style.css [data-rack]). Dark themes only: on a light page the tints are not drawn.
const RACKS = [["default", "Default"], ["greys", "Greys"], ["blues", "Blues"], ["reds", "Reds"], ["mixed", "Mixed"]];
let rack = "default";
try { rack = localStorage.getItem("aa-rackcol") || "default"; } catch (e) { /* private window */ }
function applyRack() {
  const light = theme === "light" || (theme === "system" && matchMedia("(prefers-color-scheme: light)").matches);
  if (light || rack === "default") delete document.documentElement.dataset.rack; else document.documentElement.dataset.rack = rack;
}
applyRack();
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", applyRack);

// ------------------------------------------------------------- controls: knob and fader
// p: {label, min, max, step, int, log, reset, get(), put(v), fmt(v), mod}. Each returns an element
// with .paint(), which redraws it from p.get() unless it is being moved. A knob with `mod` (a
// modulation target) draws a ring for the range its routes move it through and a dot for where
// it is now; while a source is being assigned, dragging it sets that route's depth instead. One with
// `travel` (px from end to end) is drawn as a fader (Volume, on the OUT meter): the same control, its places in
// --t, --lo, --hi and --now, dragged up and down only and deaf to the wheel, so a scroll cannot move it.
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const rnd = (v, p) => (p.int ? Math.round(v) : p.step ? +(Math.round(v / p.step) * p.step).toFixed(4) : +v.toFixed(4));
let holding = 0;                                 // a control is being moved: polls do not repaint it
const MODKNOBS = new Set();
// the calibration (calibrate.py): each control's musical range, laid out so equal travel gives equal change
const CAL = { controls: {} };
function interp(x, xs, ys) {
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) { const a = xs[i] > xs[i - 1] ? (x - xs[i - 1]) / (xs[i] - xs[i - 1]) : 0; return ys[i - 1] + a * (ys[i] - ys[i - 1]); }
  return ys[ys.length - 1];
}
// a dose follows the curve measured at the Steer's layer; an unmeasured layer has none (a straight knob, and ⚠ on Layer)
const steerMeasured = (L) => L === 6 || S.dirs.every((d) => CAL.controls[`dose:${d.name}@${L}`]);
function curveOf(tgt) {
  if (tgt.startsWith("dose:") && !tgt.includes("@") && (S.steerLayer ?? 6) !== 6) tgt = `${tgt}@${S.steerLayer}`;
  const c = CAL.controls[tgt]?.curve;
  return c && c.length > 1 && !(tgt.startsWith("dose:") && $("#full")?.checked) ? c : null;
}
function curveScale(c) {
  const ts = c.map((q) => q[0]), vs = c.map((q) => q[1]);
  return { pos: (v) => interp(v, vs, ts), val: (t) => interp(t, ts, vs), lo: vs[0], hi: vs[vs.length - 1] };
}
function scaleOf(p) {
  if (p.taper) return curveScale(p.taper);
  const c = p.curve ? curveOf(p.curve) : null;
  if (c) return curveScale(c);
  return p.log ? { pos: (v) => Math.log(Math.max(v, p.min) / p.min) / Math.log(p.max / p.min), val: (t) => p.min * Math.pow(p.max / p.min, t) }
    : { pos: (v) => (v - p.min) / (p.max - p.min), val: (t) => p.min + t * (p.max - p.min) };
}
const R = 19;
function arcPath(t0, t1, r = R) {
  const a0 = -135 + 270 * Math.min(t0, t1), a1 = -135 + 270 * Math.max(t0, t1);
  const pt = (d) => [24 + r * Math.sin(d * Math.PI / 180), 24 - r * Math.cos(d * Math.PI / 180)];
  const [x0, y0] = pt(a0), [x1, y1] = pt(a1 + (a1 - a0 < 0.5 ? 0.5 : 0));
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
function knob(p) {
  const pos = (v) => scaleOf(p).pos(v), val = (t) => scaleOf(p).val(t);
  const show = (v) => (p.fmt ? p.fmt(v) : String(rnd(v, p)));
  const el = h(`<div class="knob" tabindex="0" role="slider" aria-label="${esc(p.label)}"><svg viewBox="0 0 48 48" aria-hidden="true">
    <circle cx="24" cy="24" r="15" class="kbody"/><path class="ktrack"/><path class="kmod"/><path class="karc"/><line x1="24" y1="24" x2="24" y2="12" class="kline"/><circle class="kdot" r="2.3" cx="24" cy="5"/></svg><div class="kv"></div><div class="kl">${esc(p.label)}</div></div>`);
  el.title = `${p.label}${p.tip ? ": " + p.tip : ""}. ${p.travel ? "Drag up or down (Shift for fine) or use the arrow keys" : "Drag up or right (Shift for fine), scroll, or use the arrow keys"}; double-click resets.${p.mod ? " Modulation can move it: drop a modulator here, or choose one and drag here to set how far." : ""}`;
  if (p.mod) el.dataset.mod = p.mod;
  el.querySelector(".ktrack").setAttribute("d", arcPath(0, 1));
  let acc = null, mine = false;
  const draw = (v) => {
    const t = clamp01(pos(v));
    el.style.setProperty("--t", t.toFixed(4));
    el.querySelector(".karc").setAttribute("d", arcPath(0, Math.max(t, 0.001)));
    el.querySelector(".kline").setAttribute("transform", `rotate(${-135 + 270 * t} 24 24)`);
    el.querySelector(".kv").textContent = show(v);
    el.setAttribute("aria-valuetext", show(v));
  };
  const put = (v) => { p.put(v); draw(v); el.paintMod(); };
  const nudge = (dt) => { if (acc === null) acc = clamp01(pos(p.get())); acc = clamp01(acc + dt); const v = rnd(val(acc), p); if (v !== p.get()) put(v); };
  const assigning = () => p.mod && MOD.assign && MOD.on;
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); el.focus({ preventScroll: true, focusVisible: false }); el.setPointerCapture(e.pointerId);
    mine = true; holding++;
    let x = e.clientX, y = e.clientY;
    const depthMode = assigning();
    let base = depthMode ? routeDepth(MOD.assign, p.mod) : 0, yb = e.clientY, fine = e.shiftKey;
    acc = clamp01(pos(p.get()));
    const move = (ev) => {
      if (depthMode) {                         // the send: up raises it, down lowers it, 150 px from 0 to full (Shift: 600)
        if (ev.shiftKey !== fine) { base = routeDepth(MOD.assign, p.mod); yb = ev.clientY; fine = ev.shiftKey; }
        const dep = Math.max(-1, Math.min(1, base + (yb - ev.clientY) / (fine ? 600 : 150)));
        setRoute(MOD.assign, p.mod, Math.abs(dep) < 0.005 ? 0 : +dep.toFixed(3), false);
        el.paintMod();
        info(`${SRC[MOD.assign].label} → ${p.label}: send ${dep >= 0 ? "+" : ""}${dep.toFixed(2)}`, "", 1500);
        return;
      }
      const full = p.travel?.() || 160, d = ((y - ev.clientY) + (p.travel ? 0 : ev.clientX - x)) / (ev.shiftKey ? full * 5 : full);
      x = ev.clientX; y = ev.clientY;
      nudge(d);
    };
    const x0 = e.clientX, y0 = e.clientY;
    const up = (ev) => {
      acc = null; mine = false; holding--;
      if (depthMode) {
        const moved = Math.hypot((ev?.clientX ?? x0) - x0, (ev?.clientY ?? y0) - y0) > 3;
        if (!moved && !routeDepth(MOD.assign, p.mod)) { setRoute(MOD.assign, p.mod, START_SEND, false); el.paintMod(); }   // a click links it at the starting send
        sendMod(); drawEditor();
      }
      el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
  });
  let idle = null, restAt = Infinity;
  el.addEventListener("pointerenter", () => { restAt = performance.now() + 300; });
  el.addEventListener("pointerleave", () => { restAt = Infinity; });
  if (!p.travel) el.addEventListener("wheel", (e) => {
    if (performance.now() < restAt && document.activeElement !== el) { restAt = performance.now() + 300; return; }   // the page is scrolling past
    e.preventDefault();
    if (assigning()) { const dd = Math.max(-1, Math.min(1, routeDepth(MOD.assign, p.mod) - e.deltaY / (e.shiftKey ? 2400 : 600))); setRoute(MOD.assign, p.mod, Math.abs(dd) < 0.005 ? 0 : +dd.toFixed(3)); el.paintMod(); clearTimeout(idle); idle = setTimeout(drawEditor, 300); return; }
    mine = true; nudge(-e.deltaY / (e.shiftKey ? 3000 : 600)); clearTimeout(idle); idle = setTimeout(() => { acc = null; mine = false; }, 500);
  }, { passive: false });
  // on el: pointerdown captures the pointer, so dblclick fires on the knob element
  el.addEventListener("dblclick", () => {
    acc = null;
    if (assigning()) {
      setRoute(MOD.assign, p.mod, 0); drawEditor(); el.paintMod();
      info(`${SRC[MOD.assign].label} → ${p.label}: link removed`, "ok", 2500);
    } else put(p.reset);
  });
  el.addEventListener("keydown", (e) => {
    const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation(); acc = null;
    put(p.int ? Math.min(p.max, Math.max(p.min, Math.round(p.get()) + d)) : rnd(val(clamp01(pos(p.get()) + d * (e.shiftKey ? 0.005 : 0.025))), p));
  });
  el.paintMod = () => {
    if (!p.mod) return;
    const routes = MOD.spec.routes.filter((r) => r.tgt === p.mod);
    el.classList.toggle("target", !!assigning());
    el.classList.toggle("linked", !!assigning() && Math.abs(routeDepth(MOD.assign, p.mod)) >= 0.001);
    if (assigning()) el.style.setProperty("--assign", SRC[MOD.assign].color);
    const ring = el.querySelector(".kmod"), dot = el.querySelector(".kdot");
    if (assigning()) {                         // the knob is the selected source's send: its arc from 12 o'clock, its readout
      const d = routeDepth(MOD.assign, p.mod), arc = el.querySelector(".karc");
      arc.setAttribute("d", Math.abs(d) < 0.001 ? "" : arcPath(0.5 + Math.min(0, d) / 2, 0.5 + Math.max(0, d) / 2));
      arc.style.stroke = SRC[MOD.assign].color;
      el.querySelector(".kline").setAttribute("transform", `rotate(${135 * d} 24 24)`);
      el.querySelector(".kv").textContent = `${p.travel ? "" : "send "}${d >= 0 ? "+" : ""}${d.toFixed(2)}`;
      const c = { "--t": 0.5 + d / 2, "--lo": 0.5 + Math.min(0, d) / 2, "--hi": 0.5 + Math.max(0, d) / 2 }; for (const q in c) el.style.setProperty(q, c[q].toFixed(4));
      ring.setAttribute("d", ""); el.classList.add("sending");
      return;
    }
    if (el.classList.contains("sending")) { el.classList.remove("sending"); el.querySelector(".karc").style.stroke = ""; if (!mine) draw(p.get()); }
    if (!routes.length) { ring.setAttribute("d", ""); el.classList.remove("modded"); return; }
    const base = p.get(), [lo, hi] = modRange(p.mod, base, routes);
    ring.setAttribute("d", arcPath(clamp01(pos(lo)), clamp01(pos(hi))));
    const r0 = routes.find((r) => r.src === MOD.assign) || routes[0];
    ring.style.stroke = SRC[r0.src].color;
    if (p.travel) { el.style.setProperty("--modc", SRC[r0.src].color); el.style.setProperty("--lo", clamp01(pos(lo)).toFixed(4)); el.style.setProperty("--hi", clamp01(pos(hi)).toFixed(4)); }
    const now = effOf(p.mod, base, modTime());
    if (p.travel) el.style.setProperty("--now", clamp01(pos(now)).toFixed(4));
    const a = (-135 + 270 * clamp01(pos(now))) * Math.PI / 180;
    dot.setAttribute("cx", (24 + R * Math.sin(a)).toFixed(2)); dot.setAttribute("cy", (24 - R * Math.cos(a)).toFixed(2));
    el.classList.add("modded");
  };
  el.paint = () => { if (!mine) draw(p.get()); el.paintMod(); };
  if (p.mod) MODKNOBS.add(el);
  el.paint();
  return el;
}
// A fader as on a console channel strip: a ladder of LEDs with a hold button (p.meter, a peak
// reading), the slot and its cap, and a scale (p.ticks, [value, label] pairs) beside it.
const LEDS = [["OL", 0, "r", true], ["0", 0, "a"], ["-3", -3, "a"], ["-6", -6, "g"], ["-12", -12, "g"], ["-18", -18, "g"], ["-27", -27, "g"], ["-36", -36, "g"]];
function fader(p) {
  const pos = (v) => scaleOf(p).pos(v), val = (t) => scaleOf(p).val(t);
  const show = (v) => (p.fmt ? p.fmt(v) : String(rnd(v, p)));
  const leds = p.meter ? `<div class="leds"><button class="hold" type="button" aria-pressed="false" title="Hold: the LEDs keep the highest reading until Hold is pressed again"><i></i></button><span class="hl">HOLD</span>${LEDS.map(([l, , c]) => `<div class="lr"><span>${l}</span><i class="${c}"></i></div>`).join("")}</div>` : "";
  const ticks = p.ticks ? `<div class="fscale" aria-hidden="true">${p.ticks.map(([v, l]) => `<span style="--t:${clamp01(pos(v)).toFixed(4)}">${esc(l)}</span>`).join("")}</div>` : "";
  const el = h(`<div class="fader${p.meter ? " metered" : ""}"><div class="fv"></div><div class="fbody">${leds}<div class="fwell"><input type="range" min="0" max="1000" step="1" aria-label="${esc(p.label)}"></div>${ticks}</div><div class="fl">${esc(p.label)}</div></div>`);
  if (p.meter) {
    let held = -Infinity, hold = false;
    const hb = el.querySelector(".hold"), lit = [...el.querySelectorAll(".lr i")];
    hb.addEventListener("click", () => { hold = !hold; held = -Infinity; hb.setAttribute("aria-pressed", hold ? "true" : "false"); });
    el.meter = () => {
      const pk = p.meter() || 0, db = pk > 0 ? 20 * Math.log10(pk) : -Infinity;
      if (hold) held = Math.max(held, db);
      const v = hold ? held : db;
      LEDS.forEach(([, thr, , over], i) => lit[i].classList.toggle("on", over ? v > thr : v >= thr));
    };
  }
  const input = el.querySelector("input");
  el.title = `${p.label}${p.tip ? ": " + p.tip : ""}. Drag the cap or use the arrow keys; double-click resets.`;
  let mine = false;
  const draw = (v) => { input.value = Math.round(clamp01(pos(v)) * 1000); el.querySelector(".fv").textContent = show(v); };
  input.addEventListener("pointerdown", () => { mine = true; holding++; });
  const release = () => { if (mine) { mine = false; holding--; } };
  input.addEventListener("pointerup", release); input.addEventListener("pointercancel", release); input.addEventListener("blur", release);
  input.addEventListener("input", () => { const v = rnd(val(input.value / 1000), p); p.put(v); el.querySelector(".fv").textContent = show(v); });
  input.addEventListener("dblclick", () => { p.put(p.reset); draw(p.reset); });
  el.paint = () => { if (!mine) draw(p.get()); };
  el.paint();
  return el;
}
function toggle(label, get, put, cls = "") {
  const el = h(`<button class="tg ${cls}" type="button"><i></i>${esc(label)}</button>`);
  el.addEventListener("click", () => { put(!get()); el.paint(); });
  el.paint = () => el.setAttribute("aria-pressed", get() ? "true" : "false");
  el.paint();
  return el;
}
function meter(label, cells = false) {
  // a peak meter: each channel's bar follows its peak, a hold line keeps the highest for 1.5 s and then
  // falls 20 dB a second, and the figure is the held peak; given no peaks, it shows the level
  const el = h(`<div class="master" title="${esc(label)}: the peak heard, left and right, with a hold line"><div class="mh">${esc(label)}</div><div class="mm"><div class="mo cl"></div><div class="mo cr"></div><div class="mhold cl"></div><div class="mhold cr"></div></div><div class="mi">–</div></div>`);
  const dbOf = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity), pos = (db) => clamp01((db + 60) / 60) * 100;
  const hold = [{ db: -Infinity, at: 0 }, { db: -Infinity, at: 0 }];
  const bar = (mo, side, db) => {
    if (cells) {    // whole cells of 4 px light, each coloured by its place on the scale (style.css .cells)
      const n = Math.max(1, Math.floor(mo.parentNode.clientHeight / 4)), f = Math.round((pos(db) / 100) * n) / n;
      mo.style.clipPath = `inset(${(1 - f) * 100}% 0 0 0)`; return;
    }
    mo.style.height = `${pos(db)}%`; mo.className = `mo ${side}` + (db > -1 ? " r" : db > -6 ? " o" : ""); };
  el.set = (rms, lr, pk) => {
    const now = performance.now(), v = pk && pk.length >= 2 ? pk : lr && lr.length >= 2 ? lr : [rms, rms];
    const [ml, mr] = el.querySelectorAll(".mo"), hs = el.querySelectorAll(".mhold");
    [ml, mr].forEach((m, i) => {
      const d = dbOf(v[i]); bar(m, i ? "cr" : "cl", d);
      const H = hold[i], fall = H.db - Math.max(0, (now - H.at - 1500) / 1000) * 20;
      if (d >= fall) { H.db = d; H.at = now; H.zone = d > -1 ? "r" : d > -6 ? "o" : ""; } else { H.db = fall; H.at = now - 1500; }
      hs[i].style.bottom = `${pos(H.db)}%`; hs[i].style.display = isFinite(H.db) && H.db > -60 ? "block" : "none";
      hs[i].classList.toggle("r", H.zone === "r");
      hs[i].classList.toggle("o", H.zone === "o");
    });
    const top = Math.max(hold[0].db, hold[1].db);
    el.querySelector(".mi").textContent = isFinite(top) && top > -60 ? top.toFixed(1) : "–";
  };
  if (cells) el.classList.add("cells");
  return el;
}
// items: {label, sub, title, run(), check, danger, disabled, del()} (del() returning false keeps the item; the menu stays open),
// or {head}, {where}, {sep}, {scroll: [items]}, {filter: placeholder} (a Find box over the scroll list), {input: placeholder, button, run(text)}
let openMenu = null;
function menu(anchor, items, cls = "") {
  if (openMenu && openMenu._anchor === anchor) { closeMenu(); return; }
  closeMenu();
  const m = h(`<div class="addmenu ${cls}" role="menu"></div>`);
  m._anchor = anchor;
  let list = null, focus = null;
  const put = (box, it) => {
    if (it.where) return box.appendChild(h(`<div class="am-where">${esc(it.where)}</div>`));
    if (it.head) return box.appendChild(h(`<div class="am-h">${esc(it.head)}</div>`));
    if (it.sep) return box.appendChild(h(`<div class="am-sep" role="separator"></div>`));
    if (it.scroll) {
      list = box.appendChild(h(`<div class="am-scroll"></div>`));
      it.scroll.forEach((x) => put(list, x)); return;
    }
    if (it.filter) {
      const f = box.appendChild(h(`<input class="am-find" type="search" placeholder="${esc(it.filter)}" aria-label="${esc(it.filter)}">`));
      f.addEventListener("input", () => {
        const q = f.value.trim().toLowerCase(); let head = null, any = false;
        for (const el of list?.children || []) {
          if (el.classList.contains("am-h")) { if (head) head.hidden = !any; head = el; any = false; continue; }
          const show = !q || el.textContent.toLowerCase().includes(q); el.hidden = !show; any ||= show;
        }
        if (head) head.hidden = !any;
      });
      focus = f; return;
    }
    if (it.input) {
      const row = box.appendChild(h(`<div class="am-in"><input type="text" maxlength="40" placeholder="${esc(it.input)}" aria-label="${esc(it.input)}"><button type="button">${esc(it.button || "OK")}</button></div>`));
      const inp = row.querySelector("input"), go = () => { const v = inp.value.trim(); if (v) { closeMenu(); it.run(v); } };
      row.querySelector("button").addEventListener("click", go);
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); e.stopPropagation(); });
      return;
    }
    const ck = "check" in it;
    const b = h(`<button role="${ck ? "menuitemcheckbox" : "menuitem"}"${ck ? ` aria-checked="${!!it.check}"` : ""}>${ck ? `<i class="am-ck">${it.check ? "✓" : ""}</i>` : ""}${it.icon ? `<i class="am-ic">${it.icon}</i>` : ""}<b>${esc(it.label)}</b>${it.sub ? `<span>${esc(it.sub)}</span>` : ""}</button>`);
    if (it.title) b.title = it.title;
    if (it.danger) b.classList.add("am-danger");
    b.disabled = !!it.disabled;
    if (it.del) {
      const x = h(`<i class="am-x" role="button" aria-label="Delete ${esc(it.label)}" title="Delete">×</i>`);
      x.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (await it.del() === false) return;
        const head = b.previousElementSibling?.classList.contains("am-h") && !b.nextElementSibling?.matches("button") ? b.previousElementSibling : null;
        b.remove(); head?.remove();
      });
      b.appendChild(x); b.classList.add("am-has-x");
    }
    b.addEventListener("click", () => { closeMenu(); it.run(); });
    box.appendChild(b);
  };
  for (const it of items) put(m, it);
  document.body.appendChild(m);
  if (focus) setTimeout(() => focus.focus(), 0);
  placeMenu(m, anchor);
  openMenu = m;
  setTimeout(() => document.addEventListener("pointerdown", outside), 0);
}
function placeMenu(m, anchor) {
  const r = anchor.getBoundingClientRect(), mh = m.offsetHeight, mw = m.offsetWidth;
  m.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.left))}px`;
  m.style.top = `${r.bottom + mh + 8 < window.innerHeight ? r.bottom + 4 : Math.max(8, r.top - mh - 4)}px`;
}
// A card clicked is selected (outlined); Delete or Backspace then removes it, unless a text field has the keys.
let SELECTED = null;                                            // {key: the unit's or effect's own object, el, remove}
function select(s) {
  SELECTED?.el?.classList.remove("sel"); SELECTED = s; s?.el?.classList.add("sel");
  if (FLOW.sel != null && s?.el?.dataset?.flow !== String(FLOW.sel)) { FLOW.sel = null; flowHi(); }   // one card selected at a time, its lane with it
}
function selectable(el, key, remove) {
  el.classList.add("selectable");
  if (SELECTED?.key === key) { SELECTED = { key, el, remove }; el.classList.add("sel"); }   // kept across a redraw
  el.addEventListener("pointerdown", (e) => { if (!e.target.closest(".spre")) select({ key, el, remove }); });
}
document.addEventListener("pointerdown", (e) => { if (SELECTED && !e.target.closest(".selectable, .addmenu")) select(null); }, true);
document.addEventListener("keydown", (e) => {
  if ((e.key === "Delete" || e.key === "Backspace") && SELECTED && !e.target.closest?.("input, textarea, select, [contenteditable]")) {
    e.preventDefault(); const s = SELECTED; select(null); s.remove();
  }
});
function removeUnit(c) { const k = U.chain.indexOf(c); if (k >= 0) { U.chain.splice(k, 1); drawStrips(); sendChain(); } }
function removeFx(sl, i, R = PFX) { let k = R.slots.indexOf(sl); if (k < 0 && R.slots[i]?.type === sl.type) k = i; if (k >= 0) { R.slots.splice(k, 1); R.touched = Date.now(); R.flush(); drawFx(R); } }
// Presets of your own (mypresets.py): a card's settings kept under a name, on every card of that unit or effect.
const MY = { units: {}, fx: {} };
async function loadMine() { try { Object.assign(MY, await api("/api/mypresets")); } catch (e) { /* tried again when one is saved */ } }
async function delMine(kind, id, q) {
  try { const j = await api("/api/mypresets/delete", { kind, id, name: q.name }); Object.assign(MY, j.all); info(`deleted ${q.name}`, "ok"); return true; }
  catch (e) { fail(e); return false; }
}
// def: the card's starting settings, first in the menu as Default, so a card can always be put back as it came
function presetItems(builtIn, mine, apply, del, def) {
  const list = [];
  const first = def ? [{ label: "Default", title: "The card's starting settings", run: () => apply({ name: "Default", params: def }) }] : [];
  if (builtIn?.length || first.length) list.push({ head: "Presets" }, ...first, ...(builtIn || []).map((q) => ({ label: q.name, title: q.tip || "", run: () => apply(q) })));
  if (mine?.length) list.push({ head: "User Presets" }, ...mine.map((q) => ({ label: q.name, title: `Saved ${q.made || ""}`, run: () => apply(q), del: () => del(q) })));
  if (!list.length) return [];
  return [...((builtIn?.length || 0) + (mine?.length || 0) > 10 ? [{ filter: "Find a preset" }] : []), { scroll: list }];
}
function mineItems(kind, id, params, block) {
  return [{ input: "Save preset…", button: "Save", run: async (name) => {
      try { const j = await api("/api/mypresets", { kind, id, name, params: params(), block: block() }); Object.assign(MY, j.all); info(`saved as ${name}`, "ok"); } catch (e) { fail(e); }
    } },
 ];
}
function outside(e) { if (openMenu && !openMenu.contains(e.target) && !openMenu._anchor?.contains(e.target)) closeMenu(); }
function closeMenu() { if (openMenu) { openMenu._anchor?.removeAttribute?.("aria-expanded"); openMenu.remove(); openMenu = null; document.removeEventListener("pointerdown", outside); } }
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); select(null); if (MOD.assign) assign(null); } });

// ------------------------------------------------------------- modulation (mod.py, drawn here)
// The engine computes modulation at each frame; this copy of the sources' shapes draws them,
// and the dots on the knobs, between the engine's readings.
const SRC = {};
[["lfo1", "LFO 1", "lfo"], ["lfo2", "LFO 2", "lfo"], ["lfo3", "LFO 3", "lfo"], ["env", "ENV 1", "env"], ["env2", "ENV 2", "env"], ["env3", "ENV 3", "env"], ["rand1", "RAND 1", "rand"], ["rand2", "RAND 2", "rand"], ["steps", "STEPS", "steps"], ["follow", "FOLLOW", "follow"], ["drift", "DRIFT", "drift"], ["chaos", "CHAOS", "chaos"],
 ["m1", "M 1", "macro"], ["m2", "M 2", "macro"], ["m3", "M 3", "macro"], ["m4", "M 4", "macro"]]
  .forEach(([id, label, kind]) => (SRC[id] = { id, label, kind, color: `var(--c-${kind})`, bipolar: ["lfo", "rand", "steps", "drift", "chaos"].includes(kind) }));
const tabOf = (k) => (k === "drift" || k === "chaos" ? "wild" : k);
const CSSCOL = { lfo: "#d9aa3f", env: "#f08a4b", rand: "#a78bfa", macro: "#4ac6e8", steps: "#5fd38d", follow: "#ef6f8f", drift: "#7fb8ff", chaos: "#ff6a4c" };
const MOD = { spec: { sources: {}, routes: [] }, assign: null, on: false, touched: 0, t0: 0, tAt: performance.now(), playing: false, tab: "lfo", folHist: [] };
const TGT = { steer_layer: { label: "Steer layer", span: 11 }, guidance: { label: "Strength", span: 8 }, temperature: { label: "Temperature", span: 1.5 }, lowpass_hz: { label: "Low-pass", span: 4, oct: true }, volume: { label: "Volume", span: 1 }, width: { label: "Width", span: 2 }, spread: { label: "Spread", span: 1 } };
// the knobs of the Model layers units and the effect slots, as modulation targets: {label, min, max, log}
const MODTGT = {};
const tgtOf = (k) => MODTGT[k] ? { label: MODTGT[k].label, span: 1 } : (k.startsWith("dose:") ? { label: S.dirs.find((d) => d.name === k.slice(5))?.title || k.slice(5), span: 0.8 } : TGT[k]);
function hash01(seed, k) {
  let x = (Math.imul(seed, 0x9E3779B1) + Math.imul(k, 0x85EBCA77) + 0x165667B1) >>> 0;
  x ^= x >>> 15; x = Math.imul(x, 0x2C1B3C6D) >>> 0; x ^= x >>> 12; x = Math.imul(x, 0x297A2D39) >>> 0; x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}
function lfoV(p, t) {
  const ph = (((t * p.rate_hz + p.phase) % 1) + 1) % 1, s = p.symmetry;
  let v;
  if (p.shape === "sine") { const u = ph < s ? ph / s * 0.5 : 0.5 + (ph - s) / (1 - s) * 0.5; v = -Math.cos(2 * Math.PI * u); }
  else if (p.shape === "triangle") v = ph < s ? -1 + 2 * ph / s : 1 - 2 * (ph - s) / (1 - s);
  else if (p.shape === "square") v = ph < s ? 1 : -1;
  else if (p.shape === "saw") v = -1 + 2 * ph;
  else v = 1 - 2 * ph;
  if (p.smooth > 0) v = (1 - p.smooth) * v + p.smooth * -Math.cos(2 * Math.PI * ph);
  return v * (p.amount ?? 1);
}
function randV(p, t) {
  const x = t * p.rate_hz, k = Math.floor(x), seed = Math.round(p.seed);
  const a = hash01(seed, k) * 2 - 1, b = hash01(seed, k + 1) * 2 - 1, f = x - k, e = 0.5 - 0.5 * Math.cos(Math.PI * f);
  return ((1 - p.smooth) * a + p.smooth * (a + (b - a) * e)) * (p.amount ?? 1);
}
function envV(p, t, len) {                 // as mod.env
  const { attack_s: a, decay_s: d, sustain: s, release_s: r } = p;
  if (p.loop) {
    const hold = p.hold_s ?? 4, cyc = a + d + hold + r;
    if (cyc <= 0) return s;
    t = ((t % cyc) + cyc) % cyc; len = null;
    if (t >= a + d + hold) return s * (1 - (t - a - d - hold) / r);
  }
  let v = t < a ? (a > 0 ? t / a : 1) : t < a + d ? 1 - (1 - s) * (d > 0 ? (t - a) / d : 1) : s;
  if (len != null && r > 0 && t > len - r) v *= Math.max(0, (len - t) / r);
  return v;
}
function stepsV(p, t) {                    // as mod.steps
  const n = Math.round(p.length), x = t * p.rate_hz, k = Math.floor(x), m = (j) => ((j % n) + n) % n;
  let a = +p[`s${m(k)}`]; const b = +p[`s${m(k + 1)}`], g = p.glide, f = x - k;
  if (g > 0 && f > 1 - g) { const e = (f - (1 - g)) / g; a += (b - a) * (0.5 - 0.5 * Math.cos(Math.PI * e)); }
  return a * (p.amount ?? 1);
}
function vnoise(seed, x) { const k = Math.floor(x), f = x - k, a = hash01(seed, k) * 2 - 1, b = hash01(seed, k + 1) * 2 - 1; return a + (b - a) * (f * f * (3 - 2 * f)); }
function driftV(p, t) {                    // as mod.drift
  const seed = Math.round(p.seed), x = t * p.rate_hz, r = p.rough;
  let tot = 0, ws = 0;
  for (let o = 0; o < 4; o++) { const w = r ** o; tot += w * vnoise(seed + 7919 * o, x * 2 ** o); ws += w; }
  return Math.max(-1, Math.min(1, (tot / ws) * 1.4)) * (p.amount ?? 1);
}
const CHT = new Map();                      // as mod._chaos_track, cached per system and seed
function chaosTrack(system, seed, upto) {
  const key = `${system}:${seed}`;
  let T = CHT.get(key);
  const f = system === "lorenz" ? (x, y, z) => [10 * (y - x), x * (28 - z) - y, x * y - (8 / 3) * z] : (x, y, z) => [-y - z, x + 0.2 * y, 0.2 + z * (x - 5.7)];
  const scale = system === "lorenz" ? 20 : 11, h = 0.005;
  if (!T) { T = { st: [1 + 0.001 * seed, 1, 1 + 0.0007 * (seed % 97)], v: [], need: 2000 }; CHT.set(key, T); }
  while (T.v.length < upto + 1 || T.need) {
    for (let r = 0; r < 2; r++) {
      const [x, y, z] = T.st, k1 = f(x, y, z), k2 = f(x + h / 2 * k1[0], y + h / 2 * k1[1], z + h / 2 * k1[2]),
        k3 = f(x + h / 2 * k2[0], y + h / 2 * k2[1], z + h / 2 * k2[2]), k4 = f(x + h * k3[0], y + h * k3[1], z + h * k3[2]);
      T.st = [0, 1, 2].map((j) => T.st[j] + h / 6 * (k1[j] + 2 * k2[j] + 2 * k3[j] + k4[j]));
    }
    if (T.need) { T.need--; continue; }
    T.v.push(Math.max(-1, Math.min(1, T.st[0] / scale)));
  }
  return T.v;
}
function chaosV(p, t) { const x = Math.max(0, t) * p.rate_hz / 0.01, i = Math.floor(x), v = chaosTrack(p.system, Math.round(p.seed), i + 1); return (v[i] + (v[i + 1] - v[i]) * (x - i)) * (p.amount ?? 1); }
function followV(t) {                       // the engine's Follower readings (status), the last at or before t
  const H = MOD.folHist; let v = 0;
  for (let i = H.length - 1; i >= 0; i--) if (H[i][0] <= t) { v = H[i][1]; break; }
  return v;
}
function srcV(id, t, len = null) {
  const p = MOD.spec.sources[id];
  if (!p) return 0;
  const k = SRC[id].kind;
  return k === "lfo" ? lfoV(p, t) : k === "rand" ? randV(p, t) : k === "env" ? envV(p, Math.max(0, t), len) : k === "steps" ? stepsV(p, t)
    : k === "drift" ? driftV(p, t) : k === "chaos" ? chaosV(p, t) : k === "follow" ? followV(t) : +p.value;
}
function modTime() { return MOD.playing ? MOD.t0 + (performance.now() - MOD.tAt) / 1000 : performance.now() / 1000; }
const START_SEND = 0.5;
const routeDepth = (src, tgt) => MOD.spec.routes.find((r) => r.src === src && r.tgt === tgt)?.depth || 0;
function setRoute(src, tgt, depth, send = true) {
  const had = MOD.spec.routes.find((r) => r.src === src && r.tgt === tgt);
  if (had && depth) had.depth = depth;                                       // in place, so the routes keep their order
  else {
    MOD.spec.routes = MOD.spec.routes.filter((r) => r !== had);
    if (depth) MOD.spec.routes.push({ src, tgt, depth });
  }
  MOD.touched = Date.now();
  if (send) sendMod();
  drawTiles();
}
// the scale a modulation offset moves along, the knob's travel as in mod.py; null: the offset adds to the value
function onCurve(tgt, base) {
  const q = MODTGT[tgt];
  if (q) {
    const lg = q.log && q.min > 0;
    return { pos: (v) => (lg ? Math.log(Math.max(v, q.min) / q.min) / Math.log(q.max / q.min) : (v - q.min) / (q.max - q.min)),
      val: (t) => (lg ? q.min * Math.pow(q.max / q.min, t) : q.min + t * (q.max - q.min)), lo: q.min, hi: q.max };
  }
  const c = curveOf(tgt);
  if (!c) return null;
  const sc = curveScale(c);
  return base >= sc.lo - 1e-9 && base <= sc.hi + 1e-9 ? sc : null;
}
function modRange(tgt, base, routes) {
  const sc = onCurve(tgt, base);
  let lo = 0, hi = 0;
  for (const r of routes) {
    const amp = SRC[r.src].bipolar ? (MOD.spec.sources[r.src]?.amount ?? 1) : 1;
    const span = (sc ? 1 : tgtOf(r.tgt).span) * amp, a = r.depth * span * (SRC[r.src].bipolar ? -1 : 0), b = r.depth * span;
    lo += Math.min(a, b); hi += Math.max(a, b);
  }
  if (sc) { const t = sc.pos(base); return [sc.val(clamp01(t + lo)), sc.val(clamp01(t + hi))]; }
  return TGT[tgt]?.oct ? [base * Math.pow(2, lo), base * Math.pow(2, hi)] : [base + lo, base + hi];
}
function effOf(tgt, base, t) {
  const sc = onCurve(tgt, base);
  let off = 0;
  for (const r of MOD.spec.routes) if (r.tgt === tgt) off += r.depth * (sc ? 1 : tgtOf(tgt).span) * srcV(r.src, t);
  if (sc) return sc.val(clamp01(sc.pos(base) + off));
  return TGT[tgt]?.oct ? base * Math.pow(2, off) : base + off;
}
// the engine's answer is adopted only if nothing changed here after it was sent (else a newer
// change, still on its way, would be undone by an older answer)
const flushMod = throttle(async () => {
  const sent = MOD.touched;
  try { const r = await api("/api/mod", { ...MOD.spec, host_n: HOST.n ?? undefined }); if (!holding && MOD.touched === sent) { MOD.spec = r.mod; MOD.touched = Date.now(); } } catch (e) { fail(e); }
}, 80);
function sendMod() { MOD.touched = Date.now(); flushMod(); }
function hintOn(el) {
  el.addEventListener("pointerenter", () => $("#assignnote").classList.add("hover"));
  el.addEventListener("pointerleave", () => $("#assignnote").classList.remove("hover"));
}
// shown in the info bar while a source is chosen, and again after other messages (see the poll)
const assignText = () => `${SRC[MOD.assign].label}: each knob it can move is now its send. Click links it at ${START_SEND}; drag up for more, down for less; double-click removes. Esc to finish.`;
function assign(src) {
  MOD.assign = MOD.assign === src ? null : src;
  if (MOD.assign) info(assignText(), "", 0); else if (Date.now() > infoUntil) { $("#infotext").textContent = ""; $("#infotext").className = ""; }
  if (MOD.assign) { MOD.tab = tabOf(SRC[MOD.assign].kind); drawEditor(); }
  drawTiles(); MODKNOBS.forEach((k) => k.paint());
}

// ------------------------------------------------------------- the views
let view = "make";
if (!PLUGIN) try { view = localStorage.getItem("aa-view") || "make"; } catch (e) { /* private window */ }   // the plugin always opens on Synth
function setView(v) {
  if (PLUGIN) v = "make";                                // the plugin has Synth only: Session, Listen and Tune are the app's
  view = v;
  $("#vw-make").setAttribute("aria-pressed", v === "make"); $("#vw-ses").setAttribute("aria-pressed", v === "session"); $("#vw-tune").setAttribute("aria-pressed", v === "tune"); $("#vw-listen").setAttribute("aria-pressed", v === "listen");
  $("#v-make").hidden = v !== "make"; $("#v-session").hidden = v !== "session"; $("#v-tune").hidden = v !== "tune"; $("#v-listen").hidden = v !== "listen";
  if (v === "tune") loadTune();
  $("#dock").hidden = v !== "session"; $("#dock-ses").hidden = v !== "session";
  $("#snapbtn").hidden = v !== "make";
  $("#play").title = v === "make" || PLUGIN ? "Play the model" : "Start every track";
  $("#stop").title = PLUGIN ? "Stop the model" : v === "make" ? "Stop the model (the session is saved)" : "Stop every track";
  if (!PLUGIN) try { localStorage.setItem("aa-view", v); } catch (e) { /* private window */ }
  if (MOD.assign && v !== "make") assign(null);
  transport();
}
$("#vw-make").addEventListener("click", () => setView("make"));
$("#vw-ses").addEventListener("click", () => setView("session"));
$("#vw-tune").addEventListener("click", () => setView("tune"));
$("#vw-listen").addEventListener("click", () => setView("listen"));

// the dock's height, dragged; double-click folds it
(() => {
  const dock = $("#dock"), hd = $("#dockhandle");
  try { const v = localStorage.getItem("aa-dock"); if (v) dock.style.setProperty("--dock-h", v); } catch (e) { /* private window */ }
  hd.addEventListener("pointerdown", (e) => {
    hd.setPointerCapture(e.pointerId); hd.classList.add("held");
    const y0 = e.clientY, h0 = dock.getBoundingClientRect().height;
    const move = (ev) => { dock.classList.remove("folded"); dock.style.setProperty("--dock-h", `${Math.max(160, h0 + y0 - ev.clientY)}px`); };
    const up = () => { hd.classList.remove("held"); hd.removeEventListener("pointermove", move); hd.removeEventListener("pointerup", up);
      try { localStorage.setItem("aa-dock", dock.style.getPropertyValue("--dock-h")); } catch (e) { /* private window */ } };
    hd.addEventListener("pointermove", move); hd.addEventListener("pointerup", up);
  });
  hd.addEventListener("dblclick", () => dock.classList.toggle("folded"));
})();
$("#brfold").addEventListener("click", () => $("#browser").classList.add("folded"));
$("#brrail").addEventListener("click", () => $("#browser").classList.remove("folded"));

// ================================================================ MAKE
const S = { presets: [], dirs: [], ranges: {}, doses: {}, preset: null, playing: false, engine: null, frameMs: 40, status: {}, sampling: {}, master: {}, steerLayer: 6 };
// the plugin's parameters set from the host (status.params): n counts the host's changes the page has taken, and goes
// with each modulation spec sent, so the engine keeps a macro the host set after it
const HOST = { n: null };
const PROG = { n: null };   // the plugin's program changes taken (status.program.n): each later one selects its preset in the menu
const REC = { armed: false, on: false, from: 0, fromSample: 0, busy: false, stopping: false, t0: 0, len: null };   // the record button and its timer (see paintRec)
function range() { return S.ranges[$("#full").checked ? "full" : "musical"] || [-0.4, 0.4]; }

let pendingDoses = null, sendTimer = null, dosesTouched = 0;
function sendDoses(d) {
  Object.assign(S.doses, d); dosesTouched = Date.now();
  pendingDoses = Object.assign(pendingDoses || {}, d);
  if (sendTimer) return;
  sendTimer = setTimeout(async () => {
    const body = { doses: pendingDoses, full: $("#full").checked };
    pendingDoses = null; sendTimer = null;
    try { await api("/api/control", body); } catch (e) { fail(e); }
  }, 30);
}
let masterTouched = 0, samplingTouched = 0, masterPending = {}, sampPending = {};
const flushMaster = throttle(() => { const b = masterPending; masterPending = {}; api("/api/control", { master: b }).catch(fail); }, 40);
function sendMaster(m) { Object.assign(S.master, m); Object.assign(masterPending, m); masterTouched = Date.now(); flushMaster(); if ("volume" in m) paintVolWarn(); }
// Volume turned down is easy to forget: below 0.10 its knobs and figures turn red, and at 0 they read Off and flash
// while the model plays. The header's knob has no figure of its own, so one shows beside it then.
const VOL_LOW = 0.1, volText = (v) => (v <= 0 ? "Off" : v.toFixed(2));
function paintVolWarn() {
  const v = +(S.master.volume ?? 0.5), off = v <= 0, low = v < VOL_LOW;
  for (const k of [outKnobs.find((x) => x.dataset.mod === "volume"), hdrVol]) {
    k?.classList.toggle("vlow", low); k?.classList.toggle("voff", off); k?.classList.toggle("vflash", off && S.playing);
  }
  const t = $("#voltag");
  if (t) { t.hidden = !low; t.textContent = volText(v); t.classList.toggle("vflash", off && S.playing); }
}
// Volume moved to a setting in ten steps over 0.4 s, as a turn of the knob would, so a jump while it plays does not
// click; anything else that moves Volume meanwhile (a hand on the knob, the host) ends it
let volMove = 0;
function volumeTo(v) {
  clearInterval(volMove);
  const from = +(S.master.volume ?? 0.5), put = (x) => { sendMaster({ volume: x }); [...outKnobs, hdrVol].forEach((k) => k?.paint?.()); };
  if (from === v) return;
  if (!S.playing) { put(v); return; }
  let i = 0, last = from;
  volMove = setInterval(() => {
    if (+(S.master.volume ?? 0.5) !== last) { clearInterval(volMove); return; }
    last = ++i === 10 ? v : +(from + (v - from) * i / 10).toFixed(3);
    put(last);
    if (i === 10) clearInterval(volMove);
  }, 40);
}
const flushSampling = throttle(() => { const b = sampPending; sampPending = {}; api("/api/control", { sampling: b }).catch(fail); }, 40);
function sendSampling(d) { Object.assign(S.sampling, d); Object.assign(sampPending, d); samplingTouched = Date.now(); flushSampling(); }

async function loadPresets() {
  const j = await api("/api/presets");
  // the menu keeps its choice across a reload: what is playing, else the last preset chosen in this browser
  let stored = ""; try { stored = localStorage.getItem("aa-preset") || ""; } catch (e) { /* private window */ }
  const keep = (S.status.playing && S.status.preset) || $("#preset").value || stored;
  S.presets = j.presets; S.dirs = j.directions; S.ranges = j.ranges;
  try { Object.assign(CAL, await api("/api/calibration")); } catch (e) { /* none yet */ }
  const groups = [];
  for (const p of S.presets) { const g = p.group || "Presets"; let e = groups.find((x) => x[0] === g); if (!e) groups.push(e = [g, []]); e[1].push(p); }
  $("#preset").innerHTML = groups.map(([g, ps]) => `<optgroup label="${esc(g)}">${ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</optgroup>`).join("");
  if (keep && S.presets.some((p) => p.id === keep)) $("#preset").value = keep;
  pickPreset(true);
  if (S.engine === "mrt2" && S.status.state === "ready" && !S.status.playing) api("/api/control", { preset: S.preset.id }).catch(fail);   // the host's Steer X and Y follow this preset
}
function pickPreset(keepSeed) {
  S.preset = S.presets.find((p) => p.id === $("#preset").value) || S.presets[0];
  if (!S.preset) return;
  try { localStorage.setItem("aa-preset", S.preset.id); } catch (e) { /* private window */ }
  if (!keepSeed) { $("#seed").value = S.preset.seeds[0]; seedKnob.paint?.(); }
  $("#prompt").textContent = `“${S.preset.prompt}”`; $("#prompt").title = S.preset.prompt;   // two lines at most; the whole prompt on hover
  $("#pdel").hidden = !S.preset.user;
  $("#cfg").checked = (S.preset.cfg || 1) > 1;
  buildDoses();
}
function presetMove(d) {
  const s = $("#preset");
  s.selectedIndex = (s.selectedIndex + d + s.options.length) % s.options.length;
  s.dispatchEvent(new Event("change"));
}
$("#presetprev").addEventListener("click", () => presetMove(-1));
$("#presetnext").addEventListener("click", () => presetMove(1));
const dirLabel = (name) => { const d = S.dirs.find((x) => x.name === name); return d ? `${d.negative || "−"} ← ${d.title} → ${d.positive || "+"}` : `${name || ""}`; };

// Steer: the pad and a knob per direction
let doseKnobs = [];
function buildDoses() {
  const [lo, hi] = range(), box = $("#doseknobs");
  doseKnobs.forEach((k) => MODKNOBS.delete(k));
  box.innerHTML = ""; doseKnobs = [];
  if (!S.dirs.length) { box.innerHTML = `<div class="pnote">Directions are being made…</div>`; return; }
  if (S.engine !== "musicgen") {
    const lk = knob({ label: "Layer", min: 1, max: 12, step: 1, int: true, reset: 6, get: () => S.steerLayer, mod: "steer_layer",
      put: async (v) => { v = Math.round(v); if (v === S.steerLayer) return; S.steerLayer = v; buildDoses();
        try { await api("/api/control", { steer_layer: v }); } catch (e) { fail(e); } },
      fmt: (v) => `${Math.round(v)}${steerMeasured(Math.round(v)) ? "" : " ⚠"}`,
      tip: "Where the Steer adds its directions: after this block. Layer 6 is the default. Each layer has its own safe range of push, measured as layer 6's was, and the push knobs keep to the range of the layer it is on; ⚠ would mark a layer with no measurement" });
    box.appendChild(lk); doseKnobs.push(lk);
  }
  for (const d of S.dirs) {
    const k = knob({ label: d.title, min: lo, max: hi, step: 0.005, reset: 0, get: () => S.doses[d.name] || 0, mod: `dose:${d.name}`, curve: `dose:${d.name}`,
      put: (v) => { sendDoses({ [d.name]: v }); drawXY(); }, fmt: (v) => (v >= 0 ? "+" : "") + v.toFixed(3), tip: `Steer toward ${d.positive || "+"} (or ${d.negative || "−"}) at layer ${S.steerLayer}` });
    box.appendChild(k); doseKnobs.push(k);
  }
  $("#xlab").textContent = dirLabel(S.preset?.x); $("#ylab").textContent = dirLabel(S.preset?.y);
  drawXY();
}
const paintDoses = () => doseKnobs.forEach((f) => f.paint());
const cv = $("#xy"), cx = cv.getContext("2d");
function drawXY() {
  const w = cv.width, hh = cv.height, [lo, hi] = range();
  cx.clearRect(0, 0, w, hh);
  cx.strokeStyle = "#1f232b"; cx.lineWidth = 2;
  for (let k = 1; k < 8; k++) { cx.beginPath(); cx.moveTo((w * k) / 8, 0); cx.lineTo((w * k) / 8, hh); cx.moveTo(0, (hh * k) / 8); cx.lineTo(w, (hh * k) / 8); cx.stroke(); }
  cx.strokeStyle = "#343a45"; cx.beginPath(); cx.moveTo(w / 2, 0); cx.lineTo(w / 2, hh); cx.moveTo(0, hh / 2); cx.lineTo(w, hh / 2); cx.stroke();
  const xn = S.preset?.x, yn = S.preset?.y, bx = S.doses[xn] || 0, by = S.doses[yn] || 0;
  const P = (x, y) => [doseT(xn, x) * w, hh - doseT(yn, y) * hh];
  const t = modTime(), mx = effOf(`dose:${xn}`, bx, t), my = effOf(`dose:${yn}`, by, t);
  if (mx !== bx || my !== by) {                       // where modulation has moved it
    const [qx, qy] = P(mx, my);
    cx.fillStyle = "rgba(255,255,255,.85)"; cx.beginPath(); cx.arc(qx, qy, 6, 0, 2 * Math.PI); cx.fill();
  }
  const [px, py] = P(bx, by);
  cx.strokeStyle = "rgba(217,170,63,.35)"; cx.lineWidth = 2; cx.beginPath(); cx.moveTo(w / 2, hh / 2); cx.lineTo(px, py); cx.stroke();
  cx.fillStyle = "#d9aa3f"; cx.shadowColor = "rgba(217,170,63,.7)"; cx.shadowBlur = 16;
  cx.beginPath(); cx.arc(px, py, 14, 0, 2 * Math.PI); cx.fill(); cx.shadowBlur = 0;
  cx.fillStyle = "#0d0f13"; cx.beginPath(); cx.arc(px, py, 5, 0, 2 * Math.PI); cx.fill();
}
function doseT(name, v) { const c = curveOf(`dose:${name}`); if (c) return clamp01(curveScale(c).pos(v)); const [lo, hi] = range(); return clamp01((v - lo) / (hi - lo)); }
function doseV(name, t) { const c = curveOf(`dose:${name}`); if (c) return curveScale(c).val(t); const [lo, hi] = range(); return lo + t * (hi - lo); }
function padMove(e) {
  const r = cv.getBoundingClientRect();
  const fx = clamp01((e.clientX - r.left) / r.width), fy = clamp01(1 - (e.clientY - r.top) / r.height);
  const d = {};
  if (S.preset?.x) d[S.preset.x] = +doseV(S.preset.x, fx).toFixed(4);
  if (S.preset?.y) d[S.preset.y] = +doseV(S.preset.y, fy).toFixed(4);
  sendDoses(d); drawXY(); paintDoses();
}
let dragging = false;
cv.addEventListener("pointerdown", (e) => { dragging = true; cv.setPointerCapture(e.pointerId); padMove(e); });
cv.addEventListener("pointermove", (e) => { if (dragging) padMove(e); });
cv.addEventListener("pointerup", () => { dragging = false; });
$("#full").addEventListener("change", () => {
  if (!$("#full").checked) {
    const [lo, hi] = S.ranges.musical, d = {};
    for (const k in S.doses) d[k] = Math.min(hi, Math.max(lo, S.doses[k]));
    sendDoses(d);
  }
  buildDoses();
});
$("#centre").addEventListener("click", () => { const d = {}; S.dirs.forEach((x) => (d[x.name] = 0)); sendDoses(d); paintDoses(); drawXY(); });

// Engine
$("#preset").addEventListener("change", () => {
  pickPreset(false);
  // a preset brings its sampling (Strength, Temperature, Top-k): its own where it gives them, the model's otherwise
  if (S.engine === "mrt2") { sendSampling({ guidance: 3, temperature: 1.3, top_k: 40, ...(S.preset.mrt2 || {}) }); engKnobs.forEach((k) => k.paint?.()); }
  volumeTo(0.5);                                                 // and Volume goes back to its default, so one left down is not carried over
  if (S.engine === "mrt2" && S.status.state === "ready") api("/api/control", { preset: S.preset.id }).catch(fail);   // playing: the prompt changes; either way the host's Steer X and Y follow it
});
// a typed prompt: the server keeps it under Your prompts and embeds it
$("#pform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#ptype").value.trim();
  if (!text) return;
  $("#puse").disabled = true; info("making the style's tokens…", "", 8000);
  try {
    const r = await api("/api/prompts", { prompt: text });
    await loadPresets();
    $("#preset").value = r.preset.id; pickPreset(false);
    $("#ptype").value = "";
    if (S.playing && S.engine === "mrt2") await api("/api/control", { preset: r.preset.id });
    else await playModel();
    info(`${r.preset.name}${r.embedded && !r.embedded.cached ? ` (tokens made in ${Math.round(r.embedded.ms)} ms)` : ""}`, "ok");
  } catch (err) { fail(err); }
  finally { $("#puse").disabled = false; }
});
$("#pdel").addEventListener("click", async () => {
  if (!S.preset?.user) return;
  try { await api(`/api/prompts/${encodeURIComponent(S.preset.id)}/delete`, {}); await loadPresets(); info("removed from Your prompts", "ok"); } catch (err) { fail(err); }
});
// the model is chosen in Settings, Model; the Engine panel only names it
async function switchEngine(id) {
  if (!id || id === S.engine) return;
  try { await api("/api/engine", { engine: id }); dirsKnown = -1; S.engine = null; listSessions(); } catch (e) { fail(e); }
}
function drawEngine(s) {
  const es = s.engines || [], cur = es.find((e) => e.id === s.engine);
  $("#engname").textContent = cur ? cur.label : (s.engine || "");
  const pick = $("#engpick");
  const html = es.map((e) => `<button type="button" data-e="${esc(e.id)}" aria-pressed="${e.id === s.engine}"><b>${esc(e.label)}</b><span>${e.id === s.engine ? "in use" : e.state === "ready" ? "ready" : esc(e.state)}</span></button>`).join("");
  if (pick && pick._html !== html) { pick.innerHTML = html; pick._html = html; }
}
$("#engname").addEventListener("click", () => openSettings("model"));
const engKnobs = [
  knob({ label: "Strength", min: 0, max: 8, step: 0.1, reset: 3, get: () => +(S.sampling.guidance ?? 3), put: (v) => sendSampling({ guidance: v }), fmt: (v) => v.toFixed(1), mod: "guidance", curve: "guidance", tip: "how strongly the prompt steers the music: the model's guidance, its weight on the style conditioning; live, at no cost" }),
  knob({ label: "Temperature", min: 0.5, max: 2, step: 0.05, reset: 1.3, get: () => +(S.sampling.temperature ?? 1.3), put: (v) => sendSampling({ temperature: v }), fmt: (v) => v.toFixed(2), mod: "temperature", curve: "temperature", tip: "the sampler's temperature" }),
  knob({ label: "Top-k", min: 1, max: 250, int: true, reset: 40, curve: "top_k", get: () => +(S.sampling.top_k ?? 40), put: (v) => sendSampling({ top_k: v }), tip: "how many of the likeliest tokens the sampler chooses among" }),
];
// Key: the notes outside its scale are kept out of what the model plays, and a low root gives it a home (backend keys.py). It is
// part of the sampling, so it travels with a take's recipe; a preset does not change it. Off sends the model nothing.
const KEY_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"], keyText = (k) => k.replace("#", "♯").replace(/^([A-G])b/, "$1♭");
const OFF_TIP = "Off: no key is set, and the model plays as it always has";
const HOLD_TIP = { firm: "Tight: the model is held closely to the key", loose: "Loose: the key is held for one second in eight, so the model wanders out of it and is drawn back" };
let keyHold = "firm", keyOct = 0;                               // Hold and the root's octave (0: not chosen), kept while the key is Off; in the key as "A min loose 2"
const OWN_OCT = 2;                                              // the octave keys.py gives a root by itself
function paintKey() {
  const [n, m, ...more] = (S.sampling.key || "").split(" "), k = m ? `${n} ${m}` : "";
  if (k) { keyHold = more.includes("loose") ? "loose" : "firm"; keyOct = +more[more.length - 1] || 0; }
  $("#keybtn").classList.toggle("loose", !!k && keyHold === "loose");
  $("#keyval").textContent = k ? keyText(k) : "Off";
  $("#keybtn").classList.toggle("on", !!k);
  $("#keybtn").title = k ? `${keyText(n)} ${m === "maj" ? "major" : "minor"}, held ${keyHold === "loose" ? "loosely" : "tightly"}: the model keeps to this scale, with its home on ${keyText(n)}${keyOct || OWN_OCT}. Steer and the units can still pull it away` : OFF_TIP;
  $("#keysel").hidden = S.engine !== "mrt2";
}
function setKey(k) { sendSampling({ key: k && [k, keyHold === "loose" ? "loose" : "", keyOct || ""].filter(Boolean).join(" ") }); paintKey(); }
$("#keybtn").addEventListener("click", () => {
  const at = $("#keybtn"), was = openMenu?._anchor === at, now = (S.sampling.key || "").split(" ").slice(0, 2).join(" ");
  menu(at, [], "keymenu");
  if (was) return;
  const item = (k, text, name) => `<button type="button" role="menuitemradio" aria-checked="${k === now}" data-k="${k}" aria-label="${name}" title="${k ? name : OFF_TIP}">${text}</button>`;
  openMenu.innerHTML = item("", "Off", "Off") + [["maj", "Major"], ["min", "Minor"]].map(([m, t]) =>
    `<div class="am-h">${t}</div><div class="kg" role="group" aria-label="${t}">${KEY_NAMES.map((n) => item(`${n} ${m}`, keyText(n), `${keyText(n)} ${t.toLowerCase()}`)).join("")}</div>`).join("")
    + `<div class="am-h">Hold</div><div class="kh" role="group" aria-label="Hold">${["firm", "loose"].map((x) => `<button type="button" data-hold="${x}" aria-pressed="${x === keyHold}"${now ? "" : " disabled"} title="${HOLD_TIP[x]}">${x === "firm" ? "Tight" : "Loose"}</button>`).join("")}</div>`
    + `<div class="am-h">Root</div><div class="kh kr" role="group" aria-label="Root octave">${[1, 2, 3].map((o) => `<button type="button" data-oct="${o}"${now ? "" : " disabled"} title="The octave of the key's home note">${now ? keyText(now.split(" ")[0]) : ""}${o}</button>`).join("")}</div>`;
  const root = () => openMenu.querySelectorAll("[data-oct]").forEach((x) => x.setAttribute("aria-pressed", String(!!now && +x.dataset.oct === (keyOct || OWN_OCT))));
  root();
  openMenu.addEventListener("click", (e) => {
    const b = e.target.closest("[data-k]"), hd = e.target.closest("[data-hold]"), oc = e.target.closest("[data-oct]");
    if (oc) { keyOct = +oc.dataset.oct; setKey(now); root(); }
    if (b) { setKey(b.dataset.k); closeMenu(); at.focus(); }
    if (hd) {                                                   // the menu stays open, to hear one against the other
      keyHold = hd.dataset.hold; setKey(now);
      openMenu.querySelectorAll("[data-hold]").forEach((x) => x.setAttribute("aria-pressed", String(x === hd)));
    }
  });
  openMenu.addEventListener("keydown", (e) => {                  // arrows walk the grid, four across; Off is above it
    const all = [...openMenu.querySelectorAll("[data-k]")], i = all.indexOf(document.activeElement), d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: i ? 4 : 1, ArrowUp: i > 4 ? -4 : -i }[e.key];
    if (d === undefined || i < 0) return;
    e.preventDefault(); e.stopPropagation(); all[Math.min(all.length - 1, Math.max(0, i + d))].focus();
  });
  placeMenu(openMenu, at);
  openMenu.querySelector('[aria-checked="true"]')?.focus();
});
const speedKnob = knob({ label: "Speed", min: 0.125, max: 1, log: true, step: 0.005, reset: 1, get: () => +(S.master.speed ?? 1), put: (v) => sendMaster({ speed: +v.toFixed(3) }),
  fmt: (v) => ({ 1: "1×", 0.5: "½×", 0.25: "¼×", 0.125: "⅛×" }[+v.toFixed(3)] || `${v.toFixed(2)}×`),
  tip: "how fast the model's sound is played, from 1× down to ⅛×. The model writes only as fast as it is used. A saved clip replays its speed exactly" });
const SPEED_MODES = [["off", "Off", "plays at 1×; Speed keeps its setting"], ["tape", "Tape", "pitch falls with speed, as a slowed tape"],
  ["stretch", "Stretch", "pitch kept: a phase vocoder with locked phases"], ["smear", "Smear", "pitch kept, washed out over 0.34 s windows: for very slow ambient"]];
const modeAt = () => Math.max(0, SPEED_MODES.findIndex(([k]) => k === (S.master.speed_mode || "tape")));
const speedModes = knob({ label: "Mode", min: 0, max: SPEED_MODES.length - 1, step: 1, int: true, reset: 0, get: modeAt,
  put: (v) => { const k = SPEED_MODES[Math.round(v)][0]; if (k !== S.master.speed_mode) { S.master.speed_mode = k; sendMaster({ speed_mode: k }); paintSpeedModes(); } },
  fmt: (v) => SPEED_MODES[Math.round(v)][1],
  tip: "how Speed slows the sound. " + SPEED_MODES.map(([, l, t]) => `${l}: ${t}`).join(". ") + ". Double-click: Off" });
// MusicGen's output is mono and has no Speed stage, so all four are dimmed there; Mode Off dims Speed and keeps its value
const dimKnob = (k, off) => { k.classList.toggle("disabled", off); k.setAttribute("aria-disabled", String(off)); k.tabIndex = off ? -1 : 0; };
const paintSpeedModes = () => {
  speedModes.paint?.();
  const mg = S.engine === "musicgen";
  dimKnob(speedModes, mg);
  dimKnob(speedKnob, mg || (S.master.speed_mode || "tape") === "off");
  widenKnobs?.forEach((k) => dimKnob(k, mg));
};
const speedPair = h(`<div class="seedpair speedpair kgroup" data-label="SPEED CONTROL"></div>`);
speedPair.append(speedModes, speedKnob);
// the seed's value is #seed, read at the next ▶
const seedKnob = knob({ label: "Seed", min: 0, max: 999, int: true, reset: 1, get: () => +$("#seed").value || 0,
  put: (v) => { $("#seed").value = String(Math.round(v)); }, fmt: (v) => String(Math.round(v)),
  tip: "the seed the model starts from; it takes effect at the next ▶. Double-click: seed 1" });
const dice = h(`<button class="ib seeddie" type="button" title="A random seed, at the next ▶">⚄</button>`);
dice.addEventListener("click", () => { $("#seed").value = String(Math.floor(Math.random() * 1000)); seedKnob.paint?.(); });
const seedPair = h(`<div class="seedpair"></div>`);
seedPair.append(seedKnob, dice);
$("#engknobs").appendChild(seedPair);
const [guidKnob, tempKnob, topkKnob] = engKnobs;
$("#pform").appendChild(guidKnob); guidKnob.classList.add("kmini");
const sampPair = h(`<div class="kgroup samppair" data-label="SAMPLING"></div>`);
sampPair.append(tempKnob, topkKnob);
$("#engknobs").appendChild(sampPair);

// Output: the master, after the model
let hdrVol = null;                                               // the header's Volume knob; Output's Volume repaints it
const outKnobs = [
  knob({ label: "Low-pass", min: 500, max: 16000, log: true, step: 10, reset: 16000, get: () => +(S.master.lowpass_hz ?? 16000), put: (v) => sendMaster({ lowpass_hz: v }), fmt: (v) => `${(v / 1000).toFixed(1)}k`, mod: "lowpass_hz", tip: "a low-pass filter on the model's output" }),
  knob({ label: "Volume", min: 0, max: 1, step: 0.01, reset: 0.5, get: () => +(S.master.volume ?? 0.5), put: (v) => { sendMaster({ volume: v }); hdrVol?.paint(); }, fmt: volText, mod: "volume", travel: () => $("#outmeter .vrail").clientHeight - 28 }),
];
const outToggles = [toggle("Bypass", () => !S.master.on, (v) => sendMaster({ on: !v })), toggle("Level", () => !!S.master.level, (v) => sendMaster({ level: v })),
  toggle("Limiter", () => !!S.master.limit, (v) => sendMaster({ limit: v })), toggle("De-click", () => !!S.master.declick, (v) => sendMaster({ declick: v }))];
outToggles[2].title = "Limiter: a peak limiter at the end, at -0.3 dBFS, the same gain on both sides. It holds its reduction for 80 ms and lets go over 250 ms, so a strong bass does not squash the rest at its own rate; below the ceiling the sound passes untouched";
outToggles[3].title = "De-click: redraws the few-sample bursts a unit can make the model write (Quantise at low bits makes them), across 1.3 ms of look-ahead; drum attacks are left as they are";
outToggles[0].title = "Bypass: the model straight to Volume, skipping auto level, the Sources, the effects, Dynamics, Width/Spread, the low-pass and the limiter";
outToggles[1].title = "Auto level: holds the loudness steady (−20 dBFS) while the controls move, so a move is heard as a change of sound more than of level. Saved clips keep it.";
const leadKnob = knob({ label: "Buffer", min: 1, max: 12, int: true, reset: 2, get: () => +(S.status.lead || 2), put: (v) => { S.status.lead = v; api("/api/lead", { lead: v }).catch(fail); }, fmt: (v) => `${(v + (S.status.lead_boost || 0)) * S.frameMs} ms`, tip: `frames made ahead of ${OUTNAME}: shorter answers sooner and risks dropouts. Shown in gold when the engine has added frames by itself after a step ran long (given back one at a time after a quiet minute); the readout is then the total` });
$("#outknobs").appendChild(outKnobs[0]);                        // Volume is the fader on the OUT meter's lights, below
const widenKnobs = [
  knob({ label: "Width", min: 0, max: 2, step: 0.01, reset: 1, get: () => +(S.master.width ?? 1), put: (v) => sendMaster({ width: v }), fmt: (v) => `${Math.round(v * 100)}%`, mod: "width",
    tip: "the side's gain: 0% mono, 100% as the model wrote it, 200% twice as wide" }),
  knob({ label: "Spread", min: 0, max: 1, step: 0.01, reset: 0, get: () => +(S.master.spread ?? 0), put: (v) => sendMaster({ spread: v }), fmt: (v) => `${Math.round(v * 100)}%`, mod: "spread",
    tip: "width from a mono sound: the mid, delayed 12 ms, added to the left and taken from the right; the mono sum is unchanged" }),
];
const stereoPair = h(`<div class="stereopair kgroup" data-label="STEREO"></div>`);
widenKnobs.forEach((k) => stereoPair.appendChild(k));
$("#widen").append(speedPair, stereoPair);
$("#outknobs").appendChild(leadKnob);
$("#outknobs").appendChild((() => { const r = h(`<div class="outtg"></div>`); outToggles.forEach((t) => r.appendChild(t)); return r; })());
// Dynamics: the master's compressor and gate (dsp.Master._dynamics)
const dynKnobs = [
  knob({ label: "Ratio", min: 1, max: 20, log: true, step: 0.1, reset: 4, get: () => +(S.master.dyn_ratio ?? 4), put: (v) => sendMaster({ dyn_ratio: v }), fmt: (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)}:1`, tip: "how hard the level above the threshold is pulled down: 4:1 lets 1 dB out for every 4 dB over" }),
  knob({ label: "Thresh", min: -40, max: 0, step: 0.5, reset: -18, get: () => +(S.master.dyn_thresh ?? -18), put: (v) => sendMaster({ dyn_thresh: v }), fmt: (v) => v.toFixed(0), tip: "the compressor's threshold, dBFS" }),
  knob({ label: "Release", min: 0.05, max: 4, log: true, step: 0.01, reset: 0.3, get: () => +(S.master.dyn_release ?? 0.3), put: (v) => sendMaster({ dyn_release: v }), fmt: (v) => (v < 1 ? `${Math.round(v * 1000)}ms` : `${v.toFixed(1)}s`), tip: "how fast the compressor and the gate let go" }),
  knob({ label: "Gate", min: -80, max: -20, step: 0.5, reset: -80, get: () => +(S.master.gate_thresh ?? -80), put: (v) => sendMaster({ gate_thresh: v }), fmt: (v) => (v <= -79.5 ? "off" : v.toFixed(0)), tip: "the gate's threshold, dBFS: below it the sound drops 40 dB; fully left is off" }),
];
const dynToggles = [toggle("Dyn", () => !!S.master.dyn_on, (v) => sendMaster({ dyn_on: v })), toggle("Fast", () => !!S.master.dyn_fast, (v) => sendMaster({ dyn_fast: v })), toggle("Peak", () => !!S.master.dyn_peak, (v) => sendMaster({ dyn_peak: v }))];
dynToggles[0].title = "Dynamics on: a compressor and a gate after the effects, before Width and the limiter";
dynToggles[1].title = "Fast attack: 3 ms instead of 30 ms";
dynToggles[2].title = "Peak: the compressor and gate follow the peak instead of the average (RMS) level";
// compressor gain reduction steps, dB: Dynamics' Comp LEDs and the Compressor card's gr meter.
// Defined here because DYN below reads it while the script first runs.
const GR_CELLS = [1, 2, 3, 4, 6, 8, 10, 12, 15, 20];
const DYN = (() => {
  const el = $("#dyn"), GATE = [2, 4, 6, 8, 10, 15, 20, 25, 30, 40];   // dB; the gate drops at most 40 dB
  el.innerHTML = `<div class="dyh"></div><div class="dyk"></div>`;
  dynToggles.forEach((t) => el.querySelector(".dyh").appendChild(t));
  dynKnobs.forEach((k) => el.querySelector(".dyk").appendChild(k));
  // the reduction LEDs sit in Output's stage rows, above Auto and Limit
  const rows = h(`<div class="dyrows"><div class="sg"><span>Comp</span><div class="dled c">${GR_CELLS.map((d) => `<i title="${d} dB"></i>`).join("")}</div><span class="sv"></span></div><div class="sg"><span>Gate</span><div class="dled g">${GATE.map((d) => `<i title="${d} dB"></i>`).join("")}</div><span class="sv"></span></div></div>`);
  let cl = null, gl = null;
  return { set(s) {
    if (!cl) { $("#stages").prepend(rows); [cl, gl] = [...rows.querySelectorAll(".dled")].map((x) => [...x.querySelectorAll("i")]); }
    const sv = rows.querySelectorAll(".sv");
    const st = s.playing && S.master.dyn_on ? s.stages || {} : {};
    const c = -(st.comp_db || 0), g = -(st.gate_db || 0);
    GR_CELLS.forEach((d, i) => cl[i].classList.toggle("on", c >= d));
    GATE.forEach((d, i) => gl[i].classList.toggle("on", g >= d));
    sv[0].textContent = S.master.dyn_on ? (st.comp_db != null ? (c >= 0.05 ? `−${c.toFixed(1)}` : "0.0") : "–") : "off";
    sv[1].textContent = S.master.dyn_on ? (st.gate_db != null ? (g >= 0.05 ? `−${g.toFixed(1)}` : "0.0") : "–") : "off";
    el.classList.toggle("off", !S.master.dyn_on); rows.classList.toggle("off", !S.master.dyn_on);
  } };
})();
const engMeter = meter("OUT", true);
$("#outmeter").appendChild(engMeter);
{ // Volume as a thin cap on the lights: its figure above them, and beside them the range a modulator moves it through
  const vf = outKnobs[1], rail = h(`<div class="vrail"><i class="vmod"></i><i class="vdot"></i><i class="vcap"></i></div>`), mm = engMeter.querySelector(".mm");
  vf.classList.add("vfade"); mm.before(vf); rail.prepend(mm); vf.querySelector(".kv").after(rail);
}
const hdrMeter = meter("OUT", true);
hdrMeter.classList.add("hdrmeter");
hdrMeter.title = "The output level: each channel's peak, with a hold line; the figure is the held peak (dBFS). The same as the Output panel's OUT meter";
hdrVol = knob({ label: "Volume", min: 0, max: 1, step: 0.01, reset: 0.5, get: () => +(S.master.volume ?? 0.5),
  put: (v) => { sendMaster({ volume: v }); outKnobs.find((k) => k.getAttribute("aria-label") === "Volume")?.paint(); }, fmt: volText, mod: "volume",
  tip: "the output's volume, the same as Volume in the Output panel" });
hdrVol.classList.add("kmini");
$("#hdrout").append(h(`<b class="voltag" id="voltag" hidden></b>`), hdrVol, hdrMeter);

// Drag to reorder: an item is picked up by its handle and dropped before or after another item in
// the same row; move(from, to) gets the item's old place and its new one.
const DRAG = { row: null, from: -1 };
function sortable(item, handle, row, k, move) {
  handle.draggable = true;
  handle.classList.add("grab");
  handle.addEventListener("dragstart", (e) => {
    DRAG.row = row; DRAG.from = k;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(k));
    try { e.dataTransfer.setDragImage(item, 20, 14); } catch (err) { /* the handle alone is shown */ }
    item.classList.add("dragging");
  });
  handle.addEventListener("dragend", () => { item.classList.remove("dragging"); row.querySelectorAll(".dropl,.dropr").forEach((x) => x.classList.remove("dropl", "dropr")); DRAG.row = null; });
  const side = (e) => { const b = item.getBoundingClientRect(); return e.clientX < b.left + b.width / 2 ? 0 : 1; };
  item.addEventListener("dragover", (e) => {
    if (DRAG.row !== row) return;
    e.preventDefault(); e.dataTransfer.dropEffect = "move";
    const s = side(e);
    item.classList.toggle("dropl", s === 0); item.classList.toggle("dropr", s === 1);
  });
  item.addEventListener("dragleave", () => item.classList.remove("dropl", "dropr"));
  item.addEventListener("drop", (e) => {
    if (DRAG.row !== row) return;
    e.preventDefault();
    const from = DRAG.from, to0 = k + side(e), to = to0 > from ? to0 - 1 : to0;
    item.classList.remove("dropl", "dropr");
    if (to !== from) move(from, to);
  });
}
const moved = (list, from, to) => { const [x] = list.splice(from, 1); list.splice(to, 0, x); };
// A + in the gap before item `slot`; open(button, slot) shows the menu of what can go there.
function gapAdd(slot, title, open) {
  const b = h(`<button type="button" class="addgap" aria-haspopup="menu" title="${esc(title)}" aria-label="${esc(title)}"><span class="plus">+</span></button>`);
  b.addEventListener("click", () => open(b, slot));
  return b;
}
const whereIn = (slot, n, what) => (slot >= n ? (n ? `Add after ${what} ${n}` : `Add the first ${what}`) : slot === 0 ? `Add before ${what} 1` : `Add between ${what}s ${slot} and ${slot + 1}`);

// the effect chain (postfx.py): up to PFX.max effects, in order, on the model's output. Each has an
// id, so the engine keeps its tail when others are added, removed or moved around it.
// The Sources row (postfx INS_TYPES: Oscillators now) is a second row of the same kind, before the effects: R names the
// row: its slots, its key in the master settings ("fx" or "ins") and its prefix for modulation ("pfx" or "ins").
const ROWLABEL = "Sources";
const mkRow = (key, tgt, el, what, max) => ({ key, tgt, el, what, types: {}, order: [], slots: [], ctl: [], touched: 0, max, sent: null, leds: {} });
const PFX = mkRow("fx", "pfx", "#fxrow", "effect", 8);
const PINS = mkRow("ins", "ins", "#insrow", "source", 4);
let FXUID = 0;                                                       // one count for both rows, so an id names one card
const fxId = (x) => (x.id ??= ++FXUID);
for (const R of [PFX, PINS]) R.flush = throttle(() => { followFx(R); sendMaster({ [R.key]: R.slots.map((x) => ({ id: fxId(x), type: x.type, on: x.on, params: { ...x.params } })) }); }, 60);
// One card's setting, as a knob turns: only {row, id, key, value} is sent (every 60 ms at most, the settings changed
// since the last send), where R.flush sends the whole row; a card added, moved, removed or switched still goes by flush.
for (const R of [PFX, PINS]) {
  R.pend = {};
  R.pflush = throttle(() => { const list = Object.values(R.pend); R.pend = {}; if (list.length) api("/api/control", { master: { fx_param: list } }).catch(fail); }, 60);
  R.param = (i, key) => {
    const sl = R.slots[i]; if (!sl) return;
    const id = fxId(sl), value = sl.params[key];
    R.pend[`${id}|${key}`] = { row: R.key, id, key, value };
    const mine = (S.master[R.key] || []).find((x) => x.id === id); if (mine) mine.params = { ...mine.params, [key]: value };
    R.touched = Date.now(); R.pflush();
  };
}
const flushFx = () => PFX.flush();
function fxSet(i, patch, R = PFX) { Object.assign(R.slots[i], patch); R.touched = Date.now(); R.flush(); }
async function loadFx() {
  try {
    const j = await api("/api/fxtypes");
    PFX.types = j.types || {}; PFX.order = Object.keys(PFX.types); PFX.max = j.max || 8;
    PINS.types = j.ins || {}; PINS.order = Object.keys(PINS.types); PINS.max = j.ins_max || 4;
    await loadSamples();
  } catch (e) { PFX.loading = false; return; }                     // tried again at the next status
  PFX.loading = false;
  if (!PFX.order.length) return;
  for (const R of [PFX, PINS]) {
    if (!R.slots.length) R.slots = (S.master[R.key] || []).map((x) => ({ ...x, params: { ...x.params } }));
    R.slots.forEach((x) => { if (typeof x.id === "number") FXUID = Math.max(FXUID, x.id); });
  }
  for (const R of [PFX, PINS]) { R.sent = R.slots.map(fxId); drawFx(R); }
}
// Modulation names an effect's knob by its place in the chain (pfx:<i>:<key>); when effects are
// added, removed or moved, the routes follow their effects, and a removed effect's routes go.
function followFx(R = PFX) {
  const now = R.slots.map(fxId), was = R.sent;
  R.sent = now;
  if (!was) return;
  let changed = false;
  const routes = [];
  const re = new RegExp(`^${R.tgt}:(\\d+):(.+)$`);
  for (const r of MOD.spec.routes) {
    const m = re.exec(r.tgt);
    if (!m) { routes.push(r); continue; }
    const k = now.indexOf(was[+m[1]]);
    if (k < 0) { changed = true; continue; }
    if (k !== +m[1]) changed = true;
    routes.push({ ...r, tgt: `${R.tgt}:${k}:${m[2]}` });
  }
  if (changed) { MOD.spec.routes = routes; sendMod(); drawTiles(); }
}
const INS_GROUPS = [["Synthesis", ["synth", "harmonics", "partials"]], ["Orchestral", ["strings"]], ["Low end", ["sub"]], ["Top end", ["crystal"]], ["Texture", ["wind", "cloud"]], ["Time", ["memory"]], ["Recorded", ["loop"]]];
const FX_GROUPS = [["Space", ["reverb", "plate", "hall", "delay", "shimmer"]], ["Modulation", ["chorus", "phaser", "flanger", "tremolo", "pan"]], ["Tone", ["peq", "eq", "filter", "tape", "resonator"]], ["Pitch and time", ["pitch", "freqshift", "freeze"]], ["Distortion", ["drive", "crush", "abliterated"]], ["Dynamics and stereo", ["compressor", "trim"]], ["Repair", ["declick"]]];
const FX_WHAT = { strings: "an orchestral string section on the model's chord: violins, violas, cellos and basses, each a section of players with their own tuning and vibrato", harmonics: "an additive voice on the model's notes: up to sixteen sine harmonics, tilted, hollowed, stretched like a bell, shimmering", loop: "a saved clip, or a short sample loaded from disk, looped under the model", partials: "additive: the model's strongest partials played back as sines that glide, shifted or stretched apart", wind: "air and breath: noise through a resonant band on the model's root note, or at a frequency you set, drifting slowly", memory: "what the model played up to two minutes ago, quiet and dulled, under what it plays now", cloud: "a granular cloud from the model's own last seconds, transposed and scattered", crystal: "texture in the top: bell-like glints on the model's notes, high up (Glints), or its own top end bent into new harmonics (Exciter)", sub: "a sub an octave or two under the model's bass: its bass line divided note for note (Follow), or a sine on its root note (Root)", synth: "a subtractive voice that plays along: detuned saws, squares or sines through a Moog-style ladder filter, on the notes it hears in its input or at a frequency you set, changing slowly", phaser: "a chain of allpass filters swept by an LFO, with feedback", flanger: "a short delay swept by an LFO, with feedback", tremolo: "the level swung by an LFO", compressor: "turns the loud parts down above a threshold, by a ratio", resonator: "tuned comb filters that ring at a root note and a chord", freqshift: "moves every frequency up or down by the same number of hertz", pitch: "a delay-line pitch shifter with two crossfaded read heads", shimmer: "a reverb whose tail is pitch-shifted on each pass", freeze: "a spectral hold of the last moment of sound", trim: "gain, balance and the stereo field: width, a phase flip on each side, channel swap, bass mono, a mono check and a DC filter", abliterated: "heavy distortion: two clipping stages (Crunch), a wavefolder (Edge), an octave and a ring modulator (Complicate), aimed by Steer", reverb: "an eight-line feedback delay network", plate: "Dattorro's plate: a dense, bright tail", hall: "a larger network whose delays drift slowly at random",
  delay: "repeats, with feedback and ping-pong", chorus: "a modulated short delay", drive: "saturation with a tone control", pan: "places the sound left or right, or swings it with an auto-pan", tape: "a tape machine's colour: saturation, wow and flutter, head bump and roll-off by speed (inches a second), hiss", eq: "three bands", eq8: "the earlier EQ 8: a low cut, six fixed bells and a high cut, kept so saved work plays as it did", peq: "eight bands to drag over the live spectrum: cuts, shelves, bells and a notch", filter: "low-, high- or band-pass with resonance", crush: "fewer bits and a lower rate", declick: "redraws the few-sample bursts a unit can make the model write" };
function addFx(type, slot, R = PFX) {
  slot ??= R.slots.length;
  if (R.slots.length >= R.max) return;
  R.slots.splice(slot, 0, { id: ++FXUID, type, on: true, params: fxDefaults(type, R) });
  R.touched = Date.now(); R.flush(); drawFx(R);
}
function fxDefaults(type, R = PFX) { const o = {}; for (const q of R.types[type].params) o[q.key] = q.default; return o; }
// each effect card's rows of knobs; its menus and switches go in a row below them
const FX_ROWS = {
  reverb: [["size", "predelay", "damp", "mix"]],
  plate: [["decay", "size", "predelay"], ["damp", "mod", "mix"]],
  hall: [["size", "predelay", "damp"], ["mod", "mix"]],
  delay: [["time", "feedback", "damp", "mix"]],
  chorus: [["rate", "depth", "mix"]],
  drive: [["amount"], ["tone"], ["mix"]],
  pan: (p) => (+p.mode === 1 ? [["pos", "rate", "depth"], ["lo", "mid", "hi"], ["x1", "x2", "spread"]] : [["pos"], ["rate"], ["depth"]]),   // Bands: three a row
  tape: [["drive", "wow", "flutter"], ["noise", "mix"]],
  eq: [["low", "mid", "freq", "high"]],
  eq8: [["lowcut", "b60", "b150", "b400"], ["b1k", "b2k5", "b6k", "highcut"]],
  filter: [["cutoff", "res"]],
  crush: [["bits", "hold", "mix"]],
  abliterated: [["crunch", "edge", "complicate", "steer"], ["tone", "level", "mix"]],
  declick: [["sens"], ["longest"]],
  trim: [["width", "gain", "balance"], ["bassf"]],
  phaser: [["rate", "depth", "centre"], ["feedback", "spread", "mix"]],
  flanger: [["rate", "depth", "delay"], ["feedback", "spread", "mix"]],
  tremolo: [["rate", "depth", "phase"]],
  compressor: [["thresh", "ratio", "knee", "makeup"], ["attack", "release", "mix"]],
  resonator: [["root", "decay"], ["bright", "mix"]],
  freqshift: [["shift", "spread"], ["feedback", "mix"]],
  pitch: [["shift", "fine", "window"], ["feedback", "mix"]],
  shimmer: [["decay", "shimmer"], ["damp", "mix"]],
  freeze: [["blur", "drift", "mix"]],
  synth: [["hz", "voices", "octave", "detune", "glide", "hold", "width"], ["cutoff", "reso", "drive", "follow", "swell", "level", "mix"]],   // short and wide
  sub: [["band", "smooth", "drive", "swell", "follow"], ["glide", "hold", "octave", "level", "mix"]],
  crystal: [["octave", "density", "decay", "bell", "spread", "hold"], ["follow", "freq", "amount", "level", "mix"]],
  wind: [["freq", "octave", "colour", "reso", "drift", "rate"], ["width", "follow", "level", "mix"]],
  memory: [["time", "tone", "feedback"], ["width", "level", "mix"]],
  partials: [["count", "hold", "glide", "shift", "stretch"], ["spread", "follow", "level", "mix"]],
  loop: [["start", "length", "xfade", "pitch"], ["follow", "level", "mix"]],
  harmonics: [["hz", "voices", "octave", "glide", "hold", "width", "level"], ["count", "tilt", "even", "stretch", "shimmer", "follow", "mix"]],
  strings: [["violins", "violas", "cellos", "basses", "players", "ensemble", "vibrato", "attack"], ["legato", "hold", "bright", "width", "follow", "level", "mix"]],
  cloud: [["size", "density", "reach", "pitch"], ["scatter", "spread", "level", "mix"]],
};
const FX_SPACE = new Set(["reverb", "plate", "hall", "delay", "shimmer"]);
const FX_NARROW = new Set(["drive", "pan", "declick"]);
const FX_WIDE = new Set(["synth", "harmonics"]);
const FX_MID = new Set(["sub", "partials", "loop"]);                            // two rows of five
const FX_SIX = new Set(["crystal", "wind"]);
const FX_EIGHT = new Set(["strings"]);                      // rows of eight                        // rows of six
// each source's lights in its header, of a kind that suits it: Oscillators a light per voice, Sub five cells of level,
// Crystal three lights, left, centre and right, that flash where each glint lands
const SRC_IND = {
  synth: `<span class="srci srcv" title="A light for each voice, as bright as it sounds now">${"<i></i>".repeat(4)}</span>`,
  harmonics: `<span class="srci srcv" title="A light for each voice, as bright as it sounds now">${"<i></i>".repeat(4)}</span>`,
  strings: `<span class="srci srcv" title="A light for each note of the chord the section plays, as bright as it sounds now">${"<i></i>".repeat(4)}</span>`,
  sub: `<span class="srci srcc" title="The sub's level now">${"<i></i>".repeat(5)}</span>`,
  crystal: `<span class="srci srcl" title="Glints: a flash where each lands, left, centre or right. Exciter: its level">${"<i></i>".repeat(3)}</span>`,
  loop: `<span class="srci srcl" title="Where it is in the loop">${"<i></i>".repeat(8)}</span>`,
  partials: `<span class="srci srcl" title="How many partials are sounding, of Count">${"<i></i>".repeat(6)}</span>`,
  wind: `<span class="srci srcc" title="The wind's level now">${"<i></i>".repeat(3)}</span>`,
  memory: `<span class="srci srcc" title="The level of the memory playing now">${"<i></i>".repeat(7)}</span>`,
  cloud: `<span class="srci srcl" title="A flash where each grain lands, from left to right">${"<i></i>".repeat(4)}</span>`,
};                         // two long rows of knobs, so the Sources line stays short     // a knob a row, on a narrow card
const FX_ZIG = new Set(["drive", "pan"]);                    // its rows offset left and right
const FX_GRAPH = new Set(["filter", "eq", "eq8"]);          // a display only where a curve says more than the knobs
// RBJ biquads as postfx._biquad designs them, for drawing: the magnitude in dB at frequency f
function biquadDb(kind, f0, q, g, f) {
  const SR = 48000, A = 10 ** (g / 40), w = 2 * Math.PI * Math.min(f0, SR / 2 * 0.98) / SR, cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q);
  let b, a;
  if (kind === "lp") { b = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2]; a = [1 + al, -2 * cw, 1 - al]; }
  else if (kind === "hp") { b = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2]; a = [1 + al, -2 * cw, 1 - al]; }
  else if (kind === "bp") { b = [al, 0, -al]; a = [1 + al, -2 * cw, 1 - al]; }
  else if (kind === "peak") { b = [1 + al * A, -2 * cw, 1 - al * A]; a = [1 + al / A, -2 * cw, 1 - al / A]; }
  else if (kind === "notch") { b = [1, -2 * cw, 1]; a = [1 + al, -2 * cw, 1 - al]; }
  else { const s2 = 2 * Math.sqrt(A) * al, lo = kind === "lowshelf", sg = lo ? 1 : -1;
    b = [A * ((A + 1) - sg * (A - 1) * cw + s2), sg * 2 * A * ((A - 1) - sg * (A + 1) * cw), A * ((A + 1) - sg * (A - 1) * cw - s2)];
    a = [(A + 1) + sg * (A - 1) * cw + s2, -sg * 2 * ((A - 1) + sg * (A + 1) * cw), (A + 1) + sg * (A - 1) * cw - s2]; }
  const x = 2 * Math.PI * f / SR, c1 = Math.cos(x), s1 = Math.sin(x), c2 = Math.cos(2 * x), s2_ = Math.sin(2 * x);
  const nr = b[0] + b[1] * c1 + b[2] * c2, ni = -(b[1] * s1 + b[2] * s2_), dr = a[0] + a[1] * c1 + a[2] * c2, di = -(a[1] * s1 + a[2] * s2_);
  return 10 * Math.log10((nr * nr + ni * ni) / Math.max(1e-30, dr * dr + di * di));
}
const GW = 200, GH = 44;                                         // the display's drawing units
const gpath = (pts) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
const clampY = (y) => Math.max(1, Math.min(GH - 1, y));
function fxGraph(type, p) {
  const fx = (i, n) => 20 * Math.pow(1000, i / n);                // 20 Hz to 20 kHz, log
  if (type === "eq8") {                                             // as postfx.EQ8: Butterworth cuts, bells of Q 1.2
    const qs = +p.slope === 0 ? [0.7071] : [0.5412, 1.3066], hz = [60, 150, 400, 1000, 2500, 6000], ks = ["b60", "b150", "b400", "b1k", "b2k5", "b6k"];
    const db = (f) => qs.reduce((a, q) => a + biquadDb("hp", p.lowcut, q, 0, f) + biquadDb("lp", p.highcut, q, 0, f), 0)
      + ks.reduce((a, k, j) => a + biquadDb("peak", hz[j], 1.2, +p[k] || 0, f), 0);
    const pts = []; for (let i = 0; i <= 100; i++) pts.push([i / 100 * GW, clampY(GH / 2 - db(fx(i, 100)) * (GH / 2) / 18)]);
    return `<line class="g0" x1="0" y1="${GH / 2}" x2="${GW}" y2="${GH / 2}"/><path class="ga" d="${gpath(pts)}L${GW},${GH}L0,${GH}Z"/><path class="gl" d="${gpath(pts)}"/>`;
  }
  if (type === "filter" || type === "eq") {
    const db = (f) => type === "filter" ? biquadDb(["lp", "hp", "bp"][+p.mode || 0], p.cutoff, p.res, 0, f)
      : biquadDb("lowshelf", 200, 0.707, p.low, f) + biquadDb("peak", p.freq, 0.9, p.mid, f) + biquadDb("highshelf", 5000, 0.707, p.high, f);
    const pts = []; for (let i = 0; i <= 80; i++) pts.push([i / 80 * GW, clampY(GH / 2 - db(fx(i, 80)) * (GH / 2) / 18)]);
    const mark = type === "filter" ? p.cutoff : p.freq, mx = Math.log(mark / 20) / Math.log(1000) * GW;
    return `<line class="g0" x1="0" y1="${GH / 2}" x2="${GW}" y2="${GH / 2}"/><line class="gm" x1="${mx}" y1="2" x2="${mx}" y2="${GH - 2}"/>`
      + `<path class="ga" d="${gpath(pts)}L${GW},${GH}L0,${GH}Z"/><path class="gl" d="${gpath(pts)}"/>`;
  }
  return "";
}
// EQ 8's card (type "peq"): the selected band's Freq, Gain and Q on the left; the response over the effect's own output
// spectrum in the middle, each band a numbered point to drag (across for frequency, up and down for gain; the wheel for
// Q; a double click turns it on or off); Scale and Gain on the right; the eight bands' switches and types below.
const PEQ_KINDS = [["LC48", "Low cut, 48 dB an octave"], ["LC12", "Low cut, 12 dB an octave"], ["LoSh", "Low shelf"], ["Bell", "Bell"], ["Notch", "Notch"], ["HiSh", "High shelf"], ["HC12", "High cut, 12 dB an octave"], ["HC48", "High cut, 48 dB an octave"]];
const PEQ_BW8 = [0.5098, 0.6013, 0.9, 2.5629];
// each type's shape, drawn small, as on the band's button and in its menu (the page's own markup, not from a file)
const PEQ_ICON = ["M2,11 L7,2 L22,2", "M2,10 C6,9 7,2 11,2 L22,2", "M2,3 L7,3 C10,3 11,8 14,8 L22,8", "M2,8 L7,8 C9,8 10,2 12,2 C14,2 15,8 17,8 L22,8",
  "M2,4 L10,4 L12,11 L14,4 L22,4", "M2,8 L10,8 C13,8 14,3 17,3 L22,3", "M2,2 L13,2 C17,2 18,9 22,10", "M2,2 L17,2 L22,11"]
  .map((d) => `<svg viewBox="0 0 24 12" width="24" height="12" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`);
const PEQ = { sel: {}, view: {} };
function peqBandDb(p, b, f) {
  if (!+p[`b${b}on`]) return 0;
  const k = +p[`b${b}type`], f0 = +p[`b${b}freq`], q = +p[`b${b}q`], g = +p[`b${b}gain`] * (+p.scale) / 100;
  if (k === 0 || k === 7) return PEQ_BW8.reduce((a, bq) => a + biquadDb(k === 0 ? "hp" : "lp", f0, bq, 0, f), 0);
  return biquadDb(["hp", "hp", "lowshelf", "peak", "notch", "highshelf", "lp", "lp"][k], f0, q, g, f);
}
function buildPeq(el, i, sl, T) {
  const id = fxId(sl), def = Object.fromEntries(T.params.map((q) => [q.key, q.default])), byKey = Object.fromEntries(T.params.map((q) => [q.key, q]));
  const P = () => ({ ...def, ...PFX.slots[i].params });
  for (const q of T.params) if (q.scale === "log" || q.scale === "lin" || q.scale === "int")   // every band's knobs can be modulated, shown or not
    MODTGT[`pfx:${i}:${q.key}`] = { label: `${T.label} ${q.label}`, min: q.min, max: q.max, log: q.scale === "log" };
  // as heard: each modulated param where its sources have it now (as the knobs' dots), within its range
  const pre = `pfx:${i}:`, modded = () => MOD.spec.routes.some((r) => r.tgt.startsWith(pre));
  const E = () => {
    const p = P(); if (!modded()) return p;
    const t = modTime(), q = { ...p };
    for (const k of new Set(MOD.spec.routes.filter((r) => r.tgt.startsWith(pre)).map((r) => r.tgt.slice(pre.length)))) {
      const b = byKey[k]; if (b) q[k] = Math.max(b.min, Math.min(b.max, effOf(pre + k, +p[k], t)));
    }
    return q;
  };
  const put = (k, v) => { PFX.slots[i].params[k] = v; PFX.touched = Date.now(); flushFx(); draw(); paintBands(); side.forEach((x) => x.paint?.()); };
  el.classList.add("peq");
  el.querySelector(".fxg")?.remove(); el.querySelector(".fxb")?.remove();
  const body = h(`<div class="peq-body"><div class="peq-l"></div><div class="peq-m"><canvas class="peq-cv"></canvas><div class="peq-bands"></div></div><div class="peq-r"></div></div>`);
  el.querySelector(".fxk").replaceWith(body);
  const cv = body.querySelector(".peq-cv"), left = body.querySelector(".peq-l"), right = body.querySelector(".peq-r"), bands = body.querySelector(".peq-bands");
  let sel = PEQ.sel[id] || 1, side = [];
  const hzFmt = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}k` : `${v < 100 ? v.toFixed(1) : Math.round(v)}`);
  function sideKnobs() {
    left.innerHTML = ""; side = side.filter((x) => !x.band);
    for (const [key, label, fmt] of [["freq", "Freq", (v) => `${hzFmt(v)} Hz`], ["gain", "Gain", (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`], ["q", "Q", (v) => v.toFixed(2)]]) {
      const q = byKey[`b${sel}${key}`], tg = `pfx:${i}:${q.key}`;
      MODTGT[tg] = { label: `${T.label} band ${sel} ${label}`, min: q.min, max: q.max, log: q.scale === "log" };
      const k = knob({ label: `${label} ${sel}`, min: q.min, max: q.max, log: q.scale === "log", step: q.scale === "log" ? undefined : (q.max - q.min) / 300, reset: q.default, get: () => +P()[q.key], put: (v) => put(q.key, v), fmt, mod: tg });
      k.band = true; left.appendChild(k); side.push(k); PFX.ctl.push(k);
    }
  }
  for (const [key, label, fmt] of [["scale", "Scale", (v) => `${Math.round(v)}%`], ["gain", "Gain", (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`]]) {
    const q = byKey[key], tg = `pfx:${i}:${key}`;
    MODTGT[tg] = { label: `${T.label} ${label}`, min: q.min, max: q.max };
    const k = knob({ label, min: q.min, max: q.max, int: q.scale === "int", step: q.scale === "int" ? 1 : (q.max - q.min) / 300, reset: q.default, get: () => +P()[key], put: (v) => put(key, v), fmt, mod: tg });
    right.appendChild(k); side.push(k); PFX.ctl.push(k);
  }
  for (let b = 1; b <= 8; b++) {
    const box = h(`<div class="peq-band"><button type="button" class="peq-shape" aria-haspopup="menu"></button><button type="button" class="peq-on" aria-label="Band ${b} on">${b}</button></div>`);
    const se = box.querySelector(".peq-shape"), on = box.querySelector(".peq-on");
    se.addEventListener("click", () => menu(se, [{ head: `Band ${b}` }, ...PEQ_KINDS.map(([, t], j) => ({ label: t, icon: PEQ_ICON[j], check: j === +P()[`b${b}type`], run: () => { put(`b${b}type`, j); pick(b); } }))]));
    on.addEventListener("click", () => { put(`b${b}on`, +P()[`b${b}on`] ? 0 : 1); pick(b); });
    bands.appendChild(box);
  }
  function paintBands() {
    const p = P();
    bands.querySelectorAll(".peq-band").forEach((box, j) => {
      const b = j + 1, k = +p[`b${b}type`], sh = box.querySelector(".peq-shape");
      if (sh.dataset.k !== String(k)) { sh.dataset.k = String(k); sh.innerHTML = `${PEQ_ICON[k]}<i>▾</i>`; sh.title = `Band ${b}: ${PEQ_KINDS[k][1]}`; sh.setAttribute("aria-label", sh.title); }
      box.querySelector(".peq-on").setAttribute("aria-pressed", String(!!+p[`b${b}on`])); box.classList.toggle("sel", b === sel); box.classList.toggle("off", !+p[`b${b}on`]);
    });
  }
  function pick(b) { sel = PEQ.sel[id] = b; sideKnobs(); paintBands(); draw(); }
  // the display: 20 Hz to 20 kHz across, ±15 dB for the curve, the output spectrum behind it (−90 to 0 dB)
  const X = (f, W) => Math.log(f / 20) / Math.log(1000) * W, F = (x, W) => 20 * 1000 ** (x / W);
  const Y = (db, H) => H / 2 - db / 15 * (H / 2 - 8), DB = (y, H) => (H / 2 - y) / (H / 2 - 8) * 15;
  const shown = PEQ.view[id] || (PEQ.view[id] = { spec: null });
  function draw() {
    if (!cv.isConnected) return;
    const d = devicePixelRatio || 1, W = Math.round(cv.clientWidth * d), H = Math.round(cv.clientHeight * d);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const g = cv.getContext("2d"), p = E(), p0 = P(), fs = Math.round(9 * d);
    g.clearRect(0, 0, W, H); g.fillStyle = "#0b0d11"; g.fillRect(0, 0, W, H);
    const tgt = PFX.leds[id]?.spec;
    if (tgt) shown.spec = shown.spec ? shown.spec.map((v, k) => v * 0.6 + tgt[k] * 0.4) : tgt.slice();
    if (shown.spec) {                                            // the output's spectrum, filled
      const n = shown.spec.length; g.beginPath(); g.moveTo(0, H);
      shown.spec.forEach((v, k) => g.lineTo((k + 0.5) / n * W, H - Math.max(0, Math.min(1, (v + 90) / 90)) * H));
      g.lineTo(W, H); g.closePath(); g.fillStyle = "rgba(160,166,178,0.28)"; g.fill();
    }
    g.font = `${fs}px ui-monospace, Menlo, monospace`; g.fillStyle = "#5a606c"; g.strokeStyle = "#232730"; g.lineWidth = 1;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) { const x = Math.round(X(f, W)) + 0.5; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
    for (const f of [100, 1000, 10000]) g.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, X(f, W) + 3 * d, H - 4 * d);
    for (const db of [-12, -6, 6, 12]) { const y = Math.round(Y(db, H)) + 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); g.fillText(`${db > 0 ? "+" : ""}${db}`, 3 * d, y - 2 * d); }
    g.strokeStyle = "#3a404c"; g.beginPath(); g.moveTo(0, Math.round(Y(0, H)) + 0.5); g.lineTo(W, Math.round(Y(0, H)) + 0.5); g.stroke();
    g.beginPath();                                               // the response, all bands together
    for (let x = 0; x <= W; x += 2 * d) {
      const f = F(x, W); let db = 0; for (let b = 1; b <= 8; b++) db += peqBandDb(p, b, f);
      const y = Math.max(1, Math.min(H - 1, Y(db, H))); x ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.strokeStyle = "#6fc3df"; g.lineWidth = 2 * d; g.stroke(); g.lineWidth = 1;
    for (let b = 1; b <= 8; b++) {                               // the points
      const k = +p[`b${b}type`], on = !!+p[`b${b}on`], gainy = k === 2 || k === 3 || k === 5;
      const x = X(+p[`b${b}freq`], W), y = Y(gainy ? +p[`b${b}gain`] * (+p.scale) / 100 : 0, H), r = 7 * d;
      const x0 = X(+p0[`b${b}freq`], W), y0 = Y(gainy ? +p0[`b${b}gain`] * (+p0.scale) / 100 : 0, H);
      if (Math.hypot(x - x0, y - y0) > 1.5 * d) {                // modulated: a faint ring where the knobs set it
        g.beginPath(); g.arc(x0, y0, r, 0, 2 * Math.PI); g.strokeStyle = "rgba(227,164,60,0.35)"; g.lineWidth = 1 * d; g.stroke();
      }
      g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI);
      if (b === sel) { g.fillStyle = on ? "#e3a43c" : "#6b5427"; g.fill(); } else { g.fillStyle = "#0b0d11"; g.fill(); g.strokeStyle = on ? "#e3a43c" : "#5a606c"; g.lineWidth = 1.5 * d; g.stroke(); g.lineWidth = 1; }
      g.fillStyle = b === sel ? "#14161b" : on ? "#e3a43c" : "#7a808c"; g.textAlign = "center"; g.textBaseline = "middle"; g.font = `600 ${fs}px ui-monospace, Menlo, monospace`;
      g.fillText(String(b), x, y + 0.5 * d); g.textAlign = "start"; g.textBaseline = "alphabetic"; g.font = `${fs}px ui-monospace, Menlo, monospace`;
    }
  }
  const at = (e) => { const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; return [(e.clientX - r.left) * d, (e.clientY - r.top) * d, cv.width, cv.height]; };
  function hit(e) {
    const [x, y, W, H] = at(e), p = P(); let best = 0, bd = 1e9;
    for (let b = 1; b <= 8; b++) {
      const k = +p[`b${b}type`], gy = k === 2 || k === 3 || k === 5;
      const dx = X(+p[`b${b}freq`], W) - x, dy = Y(gy ? +p[`b${b}gain`] * (+p.scale) / 100 : 0, H) - y, dd = dx * dx + dy * dy;
      if (dd < bd) { bd = dd; best = b; }
    }
    return bd < (14 * (devicePixelRatio || 1)) ** 2 ? best : 0;
  }
  cv.addEventListener("pointerdown", (e) => {
    const b = hit(e); if (!b) return;
    e.preventDefault(); cv.setPointerCapture(e.pointerId); pick(b);
    const k = +P()[`b${b}type`], gy = k === 2 || k === 3 || k === 5, sc = Math.max(0.01, +P().scale / 100);
    const move = (ev) => {
      const [x, y, W, H] = at(ev);
      PFX.slots[i].params[`b${b}freq`] = Math.max(20, Math.min(20000, F(Math.max(0, Math.min(W, x)), W)));
      if (gy) PFX.slots[i].params[`b${b}gain`] = Math.max(-15, Math.min(15, Math.round(DB(y, H) / sc * 10) / 10));
      PFX.touched = Date.now(); flushFx(); draw(); side.forEach((x2) => x2.paint?.());
    };
    const up = () => { cv.removeEventListener("pointermove", move); cv.removeEventListener("pointerup", up); cv.removeEventListener("pointercancel", up); };
    cv.addEventListener("pointermove", move); cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  });
  cv.addEventListener("dblclick", (e) => { const b = hit(e); if (b) { put(`b${b}on`, +P()[`b${b}on`] ? 0 : 1); pick(b); } });
  cv.addEventListener("wheel", (e) => {
    const b = hit(e) || sel; e.preventDefault();
    const q = +P()[`b${b}q`] * Math.exp(-e.deltaY * 0.002);
    put(`b${b}q`, Math.max(0.1, Math.min(18, q))); pick(b);
  }, { passive: false });
  cv.title = "Drag a point: across for frequency, up and down for gain. The wheel over a point sets its Q; a double click turns its band on or off.";
  PFX.leds[id] = PFX.leds[id] || {}; PFX.leds[id].peq = { draw };
  MODKNOBS.add({ get isConnected() { return cv.isConnected; }, paint: draw, paintMod: () => { if (modded()) draw(); } });   // moves with its modulation
  sideKnobs(); paintBands();
  requestAnimationFrame(draw);
  PFX.ctl.push({ paint: () => { draw(); paintBands(); } });
}
const fxMenu = (btn, slot, R = PFX) => menu(btn, [{ where: whereIn(slot, R.slots.length, R.what) }, ...(R === PINS ? INS_GROUPS : FX_GROUPS).flatMap(([title, ts]) => [{ head: title },
  ...ts.filter((t) => R.types[t]).map((t) => ({ label: R.types[t].label, sub: FX_WHAT[t] || "", run: () => addFx(t, slot, R) }))])]);
function drawFx(R = PFX) {
  const row = $(R.el);
  row.innerHTML = ""; R.ctl = []; R.leds = {}; dropKnobs();
  const full = R.slots.length >= R.max;
  row.appendChild(h(R === PINS ? `<div class="io" title="The model's sound, after auto level: each source plays along with it and is added to it">in</div>` : `<div class="io" title="The model's sound, after auto level, with the ${ROWLABEL.toLowerCase()} added">in</div>`));
  R.slots.forEach((sl, i) => {
    const T = R.types[sl.type];
    if (!T) return;
    if (!full) row.appendChild(gapAdd(i, i === 0 ? `Add ${R === PINS ? "a source" : "an effect"} before ${R.what} 1` : `Add ${R === PINS ? "a source" : "an effect"} between ${R.what}s ${i} and ${i + 1}`, (b, k) => fxMenu(b, k, R)));
    const el = h(`<div class="fxs ${sl.on ? "" : "off"} ${FX_SPACE.has(sl.type) ? "space" : "tone"} ${FX_NARROW.has(sl.type) && !(sl.type === "pan" && +sl.params.mode === 1) ? "narrow" : ""} ${FX_WIDE.has(sl.type) ? "wide" : ""} ${FX_MID.has(sl.type) ? "mid" : ""} ${FX_SIX.has(sl.type) ? "six" : ""} ${FX_EIGHT.has(sl.type) ? "eight" : ""} ${FX_ZIG.has(sl.type) && !(sl.type === "pan" && +sl.params.mode === 1) ? "zig" : ""}"><div class="fxh"><button class="pw ${sl.on ? "on" : ""}" title="On or bypassed"></button>
      <b class="fxn" title="Drag to move it in the row">${esc(T.label)}</b><span class="fxi">${i + 1}</span>${R === PINS ? SRC_IND[sl.type] || "" : ""}<button class="spre" title="This card's menu" aria-label="Card menu" aria-haspopup="menu">▾</button></div>
      ${FX_GRAPH.has(sl.type) ? `<div class="fxg"><svg viewBox="0 0 ${GW} ${GH}" preserveAspectRatio="none" aria-hidden="true"></svg></div>` : ""}<div class="fxk"></div><div class="fxb"></div><button class="qhelp" type="button" aria-label="Help: ${esc(T.label)}" title="What ${esc(T.label)} does: how it works and its controls">?</button></div>`);
    el.querySelector(".pw").addEventListener("click", () => { fxSet(i, { on: !sl.on }, R); drawFx(R); });
    const fm = el.querySelector(".spre");
    fm.addEventListener("click", () => menu(fm, [
      ...presetItems(T.presets, MY.fx[sl.type], (q) => { fxSet(i, { params: { ...R.slots[i].params, ...q.params } }, R); drawFx(R); }, (q) => delMine("fx", sl.type, q), fxDefaults(sl.type, R)),
      ...mineItems("fx", sl.type, () => ({ ...R.slots[i].params }), () => undefined),
      { sep: true },
      { label: "Remove", danger: true, title: "Or select the card and press Delete", run: () => removeFx(sl, i, R) }], "cardmenu"));
    selectable(el, `${R.key}${i}:${sl.type}`, () => removeFx(sl, i, R));     // by place: the slots are rebuilt from the engine's state
    el.querySelector(".qhelp").addEventListener("click", (e) => { e.stopPropagation(); fxHelp(sl.type, e.currentTarget); });
    sortable(el, el.querySelector(".fxn"), row, i, (from, to) => { moved(R.slots, from, to); R.touched = Date.now(); R.flush(); drawFx(R); });
    if (sl.type === "peq" && R === PFX) { buildPeq(el, i, sl, T); row.appendChild(el); return; }
    if (sl.type === "sub" && R === PINS) { buildSub(el, i, sl, T, R); row.appendChild(el); return; }
    if (sl.type === "compressor") { buildComp(el, i, sl, T, R); row.appendChild(el); return; }
    const svg = el.querySelector(".fxg svg");
    const params = () => { const o = {}; for (const q of T.params) o[q.key] = +(R.slots[i].params[q.key] ?? q.default); return o; };
    const paintG = () => { if (svg) svg.innerHTML = fxGraph(sl.type, params()); };
    paintG(); if (svg) R.ctl.push({ paint: paintG });
    if (sl.type === "drive" || sl.type === "tape") {
      const m = h(`<div class="fxmeter" title="How hard the input drives the curve: green bends it, amber flattens it, red holds it flat at the top (CLIP)"><span>drive</span><div class="cells">${DRIVE_CELLS.map(() => "<i></i>").join("")}</div><b>clip</b></div>`);
      el.querySelector(".fxk").before(m); R.leds[fxId(sl)] = { cells: [...m.querySelectorAll("i")], clip: m.querySelector("b"), hold: 0 };
    }
    if (sl.type === "compressor") {
      const m = h(`<div class="fxmeter grm" title="Gain reduction: how far the compressor is turning the sound down. The cells light at 1, 2, 3, 4, 6, 8, 10, 12, 15 and 20 dB; the figure is the reduction now, in dB"><span>gr</span><div class="cells">${GR_CELLS.map(() => "<i></i>").join("")}</div><b>0.0</b></div>`);
      el.querySelector(".fxk").before(m); R.leds[fxId(sl)] = { gr: [...m.querySelectorAll("i")], grv: m.querySelector("b") };
    }
    if (sl.type === "pan") {
      const bands = +sl.params.mode === 1;
      const m = h(`<div class="fxpan${bands ? " bands" : ""}" title="${bands ? "Where the low, mid and high bands sit now, left to right, the auto-pan included" : "Where the sound sits now, left to right, the auto-pan included"}"><span>L</span><div class="track">${bands ? '<i class="b0"></i><i class="b1"></i><i class="b2"></i>' : "<i></i>"}</div><span>R</span></div>`);
      el.querySelector(".fxk").before(m); R.leds[fxId(sl)] = { pan: [...m.querySelectorAll(".track i")] };
    }
    if (sl.type === "wind" || sl.type === "memory") {
      const c = h(`<div class="fxcount" title="${sl.type === "wind" ? "The band's note and centre now" : "How far back it plays"}"><span>${sl.type === "wind" ? "band" : "from"}</span><b>–</b></div>`);
      el.querySelector(".fxk").before(c); R.leds[fxId(sl)] = { notes: c.querySelector("b") };
    }
    if (sl.type === "crystal") {
      const c = h(`<div class="fxcount" title="The notes the glints are drawn from now, read from the model's sound"><span>notes</span><b>–</b></div>`);
      el.querySelector(".fxk").before(c); R.leds[fxId(sl)] = { notes: c.querySelector("b") };
    }
    if (sl.type === "sub") {
      const c = h(`<div class="fxcount" title="The sub now: its frequency (Follow), or its note and frequency (Root)"><span>sub</span><b>–</b></div>`);
      el.querySelector(".fxk").before(c); R.leds[fxId(sl)] = { notes: c.querySelector("b") };
    }
    if (sl.type === "synth" || sl.type === "harmonics" || sl.type === "strings") {
      const c = h(`<div class="fxcount" title="The notes the ${sl.type === "harmonics" ? "harmonics are built on" : sl.type === "strings" ? "section plays" : "oscillators are playing"} now, taken from the model's sound (or the frequency set by Hz)"><span>notes</span><b>–</b></div>`);
      el.querySelector(".fxk").before(c); R.leds[fxId(sl)] = { notes: c.querySelector("b") };
    }
    if (sl.type === "declick") {
      const c = h(`<div class="fxcount" title="Bursts redrawn since this De-click was added"><span>fixed</span><b>0</b></div>`);
      el.querySelector(".fxk").before(c); R.leds[fxId(sl)] = { count: c.querySelector("b") };
    }
    if (R === PINS && SRC_IND[sl.type]) Object.assign((R.leds[fxId(sl)] ??= {}), { ind: sl.type, cells: [...el.querySelectorAll(".srci i")], b: [0, 0, 0, 0, 0] });
    if (R === PINS && SRC_PIC[sl.type]) addSrcPic(el, sl, i, R);
    const byKey = Object.fromEntries(T.params.map((q) => [q.key, q]));
    const get = (q) => +(R.slots[i].params[q.key] ?? q.default);
    const put = (q, v) => { R.slots[i].params[q.key] = v; R.param(i, q.key); paintG(); };
    const fmt = (q) => (v) => q.key === "pos" && sl.type === "pan" ? (Math.abs(v) < 0.005 ? "C" : `${v < 0 ? "L" : "R"}${Math.round(Math.abs(v) * 100)}`) : (q.unit === "Hz" ? (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v < 10 ? `${v.toFixed(2)}` : `${Math.round(v)}`) : q.unit === "ms" ? `${Math.round(v)} ms` : q.unit === "s" ? `${v.toFixed(1)} s` : q.unit === "dB" ? `${v > 0 ? "+" : ""}${v.toFixed(1)}` : q.unit === "×" ? `${v.toFixed(1)}×` : q.unit === "ct" ? `${Math.round(v)} ct` : q.unit === "/s" ? `${v < 1 ? v.toFixed(1) : Math.round(v)}/s` : q.unit === "st" ? (q.scale === "int" ? `${v > 0 ? "+" : ""}${Math.round(v)} st` : `±${v.toFixed(1)} st`) : q.unit === "s" && v >= 10 ? `${Math.round(v)} s` : q.scale === "int" ? `${Math.round(v)}` : v.toFixed(2));
    const kbox = el.querySelector(".fxk");
    const rowsOf = FX_ROWS[sl.type];
    const rows = (typeof rowsOf === "function" ? rowsOf(R.slots[i].params) : rowsOf) || [T.params.filter((q) => !q.scale.startsWith("choice") && q.scale !== "toggle").map((q) => q.key)];
    for (const keys of rows) {
      const r = h(`<div class="fxkr"></div>`);
      for (const key of keys) {
        const q = byKey[key]; if (!q) continue;
        const tg = `${R.tgt}:${i}:${q.key}`;
        MODTGT[tg] = { label: `${T.label} ${q.label}`, min: q.min, max: q.max, log: q.scale === "log" };
        const k = knob({ label: q.label, min: q.min, max: q.max, log: q.scale === "log", int: q.scale === "int", step: q.scale === "int" ? 1 : q.scale === "log" ? undefined : (q.max - q.min) / 200, reset: q.default, get: () => get(q), put: (v) => put(q, v), fmt: fmt(q), mod: tg });
        r.appendChild(k); R.ctl.push(k);
      }
      kbox.appendChild(r);
    }
    const bot = el.querySelector(".fxb");
    for (const q of T.params) {
      if (q.scale === "text" && sl.type === "loop") { bot.appendChild(loopPicker(R, i, q)); continue; }
      if (q.scale === "toggle") { const t = toggle(q.label, () => get(q) >= 0.5, (v) => put(q, v ? 1 : 0)); bot.appendChild(t); R.ctl.push(t); continue; }
      if (!q.scale.startsWith("choice:")) continue;
      const opts = q.scale.slice(7).split(",");
      const old = !(q.key in R.slots[i].params);                // a slot saved before this param existed plays as it did then
      const seg = h(`<div class="fxseg" role="group" aria-label="${esc(q.label)}" title="${esc(q.label)}${old ? ": as saved before the colour modes (0.1.5); choose one to change it" : ""}"><span>${esc(q.label)}</span>${opts.map((o, j) => `<button type="button" data-j="${j}">${esc(o)}</button>`).join("")}</div>`);
      const paintSeg = () => seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(!(q.key in R.slots[i].params) ? false : +b.dataset.j === get(q))));
      seg.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { put(q, +b.dataset.j); paintSeg(); if (sl.type === "pan" && q.key === "mode") drawFx(R); }));   // Pan's card changes shape with its mode
      paintSeg(); R.ctl.push({ paint: paintSeg });
      bot.appendChild(seg);
    }
    if (!bot.children.length) bot.remove();
    row.appendChild(el);
  });
  const ins = R === PINS;
  const add = h(`<button class="fxadd" title="${full ? `The row holds ${R.max} ${R.what}s` : ins ? "Add a source: a sound that plays along with the model" : "Add an effect to the end of the chain"}" aria-haspopup="menu">+</button>`);
  add.disabled = full || !R.order.length;
  add.addEventListener("click", () => fxMenu(add, R.slots.length, R));
  if (!R.slots.length && !ins) row.appendChild(h(`<div class="empty" title="The sound goes straight on to Dynamics and the output">No Effects units</div>`));
  row.appendChild(add);
  row.appendChild(h(ins ? `<div class="io" title="On to the effects">out</div>` : `<div class="io" title="On to Dynamics, Width, the low-pass, the limiter and the volume">out</div>`));
  drawEditor();                                                 // its links name the effects' knobs, which may have moved
}
// Drive's peak drive into its curve, per cell: below 1 the curve is nearly straight, from 1 it bends,
// from 2 it flattens, above 4 it holds flat (CLIP)
const DRIVE_CELLS = [0.25, 0.5, 0.75, 1, 1.4, 2, 2.8, 4, 5.6, 8];
function paintFxLeds(s) {
  const by = {};
  for (const r of [...((s.playing && s.stages && s.stages.fx) || []), ...((s.playing && s.stages && s.stages.ins) || [])]) if (r.id != null) by[r.id] = r;
  const now = Date.now();
  for (const [id, m] of [...Object.entries(PFX.leds || {}), ...Object.entries(PINS.leds || {})]) {
    if (m.peq) { m.spec = by[id]?.spec || null; m.peq.draw(); continue; }
    if (m.pic) drawSrcPic(m.pic, by[id]?.pic, s.playing);
    if (m.subg) m.subg(by[id], s.playing);
    if (m.comp) { m.comp(by[id], s.playing); continue; }
    if (m.ind) { paintSrcInd(m, by[id] || {}); if (!m.notes) continue; }
    if (m.notes) { m.notes.textContent = (by[id]?.notes || []).join(" ") || "–"; continue; }
    if (m.count) { if (by[id]?.fixed != null) m.count.textContent = by[id].fixed; continue; }
    if (m.pan) {                                                   // one dot, or Bands' three (low, mid, high)
      const at = m.pan.length > 1 ? (by[id]?.bands || [0, 0, 0]) : [by[id]?.pos ?? 0];
      m.pan.forEach((d, j) => { d.style.left = `${(((at[j] ?? 0) + 1) / 2 * 100).toFixed(1)}%`; });
      continue;
    }
    if (m.gr) { const g = by[id]?.gr ?? 0; m.gr.forEach((c, j) => c.classList.toggle("on", g >= GR_CELLS[j])); m.grv.textContent = g >= 0.05 ? `−${g.toFixed(1)}` : "0.0"; continue; }
    const d = by[id]?.drive ?? 0;
    m.cells.forEach((c, j) => c.classList.toggle("on", d >= DRIVE_CELLS[j]));
    if (d > 4) m.hold = now + 1000;
    m.clip.classList.toggle("on", now < m.hold);
  }
}
// ---------------------------------------------------------------- the Sources' pictures, on the left of their cards
// What each source takes from the model and what it adds, drawn from its reading (src_*.reading: "pic") or, for
// Harmonics, from its own knobs. A picture folds to a thin strip; which types are folded is kept.
const SRC_PIC = { partials: "Partials", memory: "Memory", cloud: "Cloud", wind: "Wind", harmonics: "Harmonics" };
const PICFOLD = new Set((() => { try { return JSON.parse(localStorage.getItem("aa-srcpics") || "[]"); } catch (e) { return []; } })());
function addSrcPic(el, sl, i, R) {
  el.classList.add("haspic");
  const pic = h(`<div class="srcpic"><canvas aria-label="${esc(SRC_PIC[sl.type])}: what it takes from the model and adds"></canvas><button class="picfold" type="button"></button></div>`);
  const fold = (f) => {
    el.classList.toggle("picfolded", f);
    const b = pic.querySelector(".picfold");
    b.textContent = f ? "›" : "‹"; b.title = f ? "Show the picture" : "Fold the picture away";
    if (f) PICFOLD.add(sl.type); else PICFOLD.delete(sl.type);
    try { localStorage.setItem("aa-srcpics", JSON.stringify([...PICFOLD])); } catch (e) { /* private window */ }
  };
  pic.querySelector(".picfold").addEventListener("click", (e) => { e.stopPropagation(); fold(!el.classList.contains("picfolded")); });
  fold(PICFOLD.has(sl.type));
  el.querySelector(".fxh").after(pic);
  Object.assign((R.leds[fxId(sl)] ??= {}), { pic: { type: sl.type, cv: pic.querySelector("canvas"), params: () => R.slots[i]?.params || {}, last: null } });
}
// before a sound has played, each picture shows a faint example of itself (its shadow)
const SRC_SHADOW = {
  sub: { mode: "Follow", octave: -1, bass_hz: 70, sub_hz: 35, bass: Array.from({ length: 96 }, (_, j) => Math.sin(j / 96 * 8 * Math.PI)), sub: Array.from({ length: 96 }, (_, j) => Math.tanh(3 * Math.sin(j / 96 * 4 * Math.PI))) },
  partials: { spec: Array.from({ length: 48 }, (_, j) => -60 + 60 * Math.max(0, Math.cos(j / 3.1)) * Math.exp(-j / 30)), parts: [[70, 1], [140, 0.6], [210, 0.45], [440, 0.3], [880, 0.2]] },
  memory: { env: Array.from({ length: 120 }, (_, j) => 0.35 + 0.35 * Math.abs(Math.sin(j / 7))), span: 120 },
  cloud: { dots: Array.from({ length: 24 }, (_, j) => [((j * 37) % 30) / 10, ((j * 53) % 17) - 8]), reach: 3 },
  wind: { centre: 600, q: 4, colour: 0.5, note: null },
};
function drawSrcPic(P, d, playing) {
  const cv = P.cv;
  if (!cv.isConnected || cv.closest(".picfolded")) return;
  if (d) P.last = d; else d = playing ? P.last : null;
  const dpr = devicePixelRatio || 1, W = cv.clientWidth || 104, H = cv.clientHeight || 140;
  if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H); g.globalAlpha = 1;
  const A = "#e0a43a", M = "#7d8290", L = "#2c313c", GR = "rgba(154,160,173,.55)";
  const tx = (t, x, y, c = M, al = "left") => { g.fillStyle = c; g.font = "8px ui-monospace, Menlo, monospace"; g.textAlign = al; g.fillText(t, x, y); };
  const logx = (f, lo, hi, x0, x1) => x0 + (Math.log(f / lo) / Math.log(hi / lo)) * (x1 - x0);
  const p = P.params(), x0 = 4, x1 = W - 4;
  const wave = (arr, y, hgt, col, lw) => { if (!arr || !arr.length) return; g.strokeStyle = col; g.lineWidth = lw; g.beginPath(); arr.forEach((v, j) => { const x = x0 + j * (x1 - x0) / (arr.length - 1), yy = y - v * hgt; j ? g.lineTo(x, yy) : g.moveTo(x, yy); }); g.stroke(); };
  if (P.type === "harmonics") {                                     // from its knobs: Count harmonics, Tilt dB an octave, Even, Stretch
    const n = Math.round(+(p.count ?? 12)), tilt = +(p.tilt ?? -6), even = +(p.even ?? 1), st = +(p.stretch ?? 1), base = H - 18, top = 14;
    for (let k = 1; k <= n; k++) {
      const db = tilt * Math.log2(k) - (k % 2 === 0 ? (1 - even) * 60 : 0), lv = Math.max(0, 1 + db / 36);
      const x = logx(Math.pow(k, st), 1, Math.pow(16, 1.3), x0 + 2, x1 - 2);
      g.fillStyle = A; g.globalAlpha = 0.35 + 0.65 * lv; g.fillRect(x - 1.5, base - lv * (base - top), 3, lv * (base - top)); g.globalAlpha = 1;
    }
    g.strokeStyle = L; g.beginPath(); g.moveTo(x0, base + 0.5); g.lineTo(x1, base + 0.5); g.stroke();
    tx("1", x0, H - 6); tx(`harmonic ${n}`, x1, H - 6, M, "right");
    return;
  }
  if (!d && playing) { tx("listening…", W / 2, H / 2, M, "center"); return; }
  let SH = 1;
  if (!d) { d = SRC_SHADOW[P.type]; SH = 0.28; g.globalAlpha = SH; }           // the shadow: what it will look like
  if (!d) return;
  if (P.type === "sub") {
    // As MaxxBass draws its graph (the original bass and what it generates, either side of a crossover), from the knobs:
    // blue, the model's bass that the Sub follows (high-pass 30 Hz, four-pole low-pass at Band), at the level Mix leaves it;
    // amber, the sub (that band an octave or two down, rounded by Smooth, at Level and Mix) and the upper harmonics Drive
    // adds to it; the dashed line, Band; the dotted line, the sub's pitch while it plays, smoothed.
    const lo = 16, hi = 512, top = 12, base = H - 22, dbLo = -30, dbHi = 6, X = (f) => logx(f, lo, hi, x0 + 14, x1);
    const Y = (db) => base - (Math.max(dbLo, Math.min(dbHi, db)) - dbLo) / (dbHi - dbLo) * (base - top);
    const band = +(p.band ?? 120), oct = +(p.octave ?? -1), drive = +(p.drive ?? 3), smoothHz = 160 * Math.pow(2, -1.6 * Math.min(1, Math.max(0, +(p.smooth ?? 0.5))));
    const mix = Math.min(1, Math.max(0, +(p.mix ?? 0.5))), root = (d && d.mode === "Root") || +(p.mode ?? 0) === 1;
    const db = (v) => 20 * Math.log10(Math.max(1e-4, v));
    const gModel = db(Math.min(1, 2 * (1 - mix))), gSub = db(Math.min(1, 2 * mix)) + +(p.level ?? -6);
    const bassDb = (f) => db(1 / Math.sqrt(1 + (30 / f) ** 4) / Math.sqrt(1 + (f / band) ** 8));
    const subHz = root ? (P.sm?.hz || (oct === -2 ? 32.7 : 65.4)) : null;
    const core = (f) => (root ? db(1 / (1 + ((f - subHz) / (subHz * 0.08)) ** 2)) : bassDb(f * Math.pow(2, -oct))) + db(1 / Math.sqrt(1 + (f / smoothHz) ** 8));
    const subDb = (f) => { let v = core(f); if (drive > 0.05) for (let n = 3; n <= 15; n += 2) v = Math.max(v, core(f / n) + db(1 / n) - 36 * (1 - drive / 24)); return v + gSub; };
    const curve = (fn, col, fill) => { g.beginPath(); g.moveTo(x0 + 14, base); for (let x = x0 + 14; x <= x1; x++) { const f = lo * Math.pow(hi / lo, (x - x0 - 14) / (x1 - x0 - 14)); g.lineTo(x, Y(fn(f))); } g.lineTo(x1, base); g.closePath(); g.fillStyle = fill; g.fill(); g.strokeStyle = col; g.lineWidth = 1.2; g.stroke(); };
    for (const v of [6, 0, -12, -24]) { g.strokeStyle = L; g.lineWidth = 1; g.beginPath(); g.moveTo(x0 + 14, Y(v) + 0.5); g.lineTo(x1, Y(v) + 0.5); g.stroke(); tx(v > 0 ? `+${v}` : `${v}`, x0 + 11, Y(v) + 3, M, "right"); }
    if (!root) curve((f) => bassDb(f) + gModel, "#6fc3d9", "rgba(111,195,217,.16)");
    curve(subDb, A, "rgba(224,164,58,.24)");
    if (!root) { const bx = X(band); g.strokeStyle = "#c9cdd4"; g.lineWidth = 1; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(bx, top); g.lineTo(bx, base); g.stroke(); g.setLineDash([]); }
    P.sm = P.sm || {};
    if (d && d.sub_hz) P.sm.hz = P.sm.hz ? P.sm.hz * 0.85 + d.sub_hz * 0.15 : d.sub_hz;
    if (P.sm.hz && playing && SH === 1) { const sx = X(P.sm.hz); g.strokeStyle = "#f2f3f5"; g.lineWidth = 1; g.setLineDash([1, 2]); g.beginPath(); g.moveTo(sx, top); g.lineTo(sx, base); g.stroke(); g.setLineDash([]); }
    tx(root ? "" : "bass", x1, top + 8, "#6fc3d9", "right"); tx(root ? `sub · ${d?.note || "root"}` : "sub", x0 + 17, top + 8, A);
    for (const f of [32, 64, 128, 256]) tx(`${f}`, X(f), H - 8, M, "center");
    tx(root ? (P.sm.hz ? `${Math.round(P.sm.hz)} Hz` : "") : `Band ${Math.round(band)} Hz${P.sm.hz && playing && SH === 1 ? ` · sub ${Math.round(P.sm.hz)}` : ""}`, x1, H - 0.5, "#c9cdd4", "right");
    return;
  }
  if (P.type === "partials") {
    const base = H - 18, top = 10, lo = 40, hi = 8000, n = (d.spec || []).length;
    g.fillStyle = "rgba(154,160,173,.28)"; g.strokeStyle = "#9aa0ad"; g.lineWidth = 0.8; g.beginPath(); g.moveTo(x0, base);
    (d.spec || []).forEach((db, j) => { const x = x0 + (j + 0.5) * (x1 - x0) / n; g.lineTo(x, base - (1 + db / 60) * (base - top)); });
    g.lineTo(x1, base); g.closePath(); g.fill(); g.stroke();
    for (const [hz, lv] of d.parts || []) { const x = logx(Math.min(hi, Math.max(lo, hz)), lo, hi, x0, x1), y = base - (0.15 + 0.85 * lv) * (base - top); g.strokeStyle = A; g.lineWidth = 1.3; g.beginPath(); g.moveTo(x, base); g.lineTo(x, y); g.stroke(); g.fillStyle = A; g.beginPath(); g.arc(x, y, 1.8, 0, 7); g.fill(); }
    tx("40", x0, H - 6); tx("8k Hz", x1, H - 6, M, "right");
    return;
  }
  if (P.type === "memory") {
    const span = d.span || 120, env = d.env || [], base = H - 22, top = 18, X = (s) => x1 - (s / span) * (x1 - x0);
    g.strokeStyle = "#4a4f5b"; g.lineWidth = 1; g.beginPath();
    env.forEach((v, j) => { const x = X(env.length - 1 - j), y = base - v * (base - top) * 0.8; j ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
    const t = +(p.time ?? 20), fb = +(p.feedback ?? 0);
    for (let k = 1, a = 1; k <= 4 && t * k <= span; k++, a *= fb) { if (k > 1 && a < 0.05) break; g.strokeStyle = A; g.globalAlpha = SH * (k === 1 ? 1 : a); g.lineWidth = 2; g.beginPath(); g.moveTo(X(t * k), top); g.lineTo(X(t * k), base); g.stroke(); }
    g.globalAlpha = SH;
    tx(`−${t.toFixed(t < 10 ? 1 : 0)} s`, Math.min(x1 - 16, X(t)), top - 4, A, "center");
    g.strokeStyle = "#9aa0ad"; g.beginPath(); g.moveTo(x1, top); g.lineTo(x1, base); g.stroke();
    tx(`−${Math.round(span / 60)} min`, x0, H - 8); tx("now", x1, H - 8, M, "right");
    return;
  }
  if (P.type === "cloud") {
    const reach = d.reach || 3, base = H - 20, top = 10, sc = Math.max(12, Math.abs(+(p.pitch ?? 0)) + +(p.scatter ?? 0) + 2);
    g.strokeStyle = L; g.beginPath(); g.moveTo(x0, (base + top) / 2); g.lineTo(x1, (base + top) / 2); g.stroke();
    (d.dots || []).forEach(([back, semi], j, a) => { const x = x1 - (back / reach) * (x1 - x0), y = (base + top) / 2 - (semi / sc) * (base - top) / 2; g.fillStyle = A; g.globalAlpha = SH * (0.25 + 0.75 * (j + 1) / a.length); g.beginPath(); g.arc(x, y, 2.2, 0, 7); g.fill(); });
    g.globalAlpha = SH;
    tx(`−${reach.toFixed(1)} s`, x0, H - 6); tx("now", x1, H - 6, M, "right");
    return;
  }
  if (P.type === "wind") {
    const lo = 40, hi = 8000, base = H - 20, top = 16, fc = d.centre || 400, q = d.q || 2, X = (f) => logx(f, lo, hi, x0, x1);
    g.strokeStyle = "#4a4f5b"; g.lineWidth = 1; g.beginPath();
    for (let x = x0; x <= x1; x += 3) { const y = base - 14 - (1 - d.colour) * 10 * (1 - (x - x0) / (x1 - x0)) - 3 * Math.sin(x * 1.7); x === x0 ? g.moveTo(x, y) : g.lineTo(x, y); } g.stroke();
    g.strokeStyle = A; g.fillStyle = "rgba(224,164,58,.15)"; g.lineWidth = 1.4; g.beginPath(); g.moveTo(x0, base);
    for (let x = x0; x <= x1; x += 1) { const f = lo * Math.pow(hi / lo, (x - x0) / (x1 - x0)), r = f / fc - fc / f; g.lineTo(x, base - (base - top) / Math.sqrt(1 + (q * r) ** 2)); }
    g.lineTo(x1, base); g.closePath(); g.fill(); g.stroke();
    tx(`${d.note ? d.note + " · " : ""}${Math.round(fc)} Hz`, Math.min(x1 - 24, Math.max(x0 + 24, X(fc))), top - 4, A, "center");
    tx("40", x0, H - 6); tx("8k Hz", x1, H - 6, M, "right");
  }
}
// ---------------------------------------------------------------- Sub's card, laid out as MaxxBass lays out its panel
// Left, the graph and Band as a slider under it, then Mode; middle, the knobs in groups by what they act on (they change
// with the mode); right, Levels: Original and Sub (or Lift) as faders, the card's output meter, Mix and Listen.
const SUB_GROUPS = {
  0: [["Sub", ["octave", "smooth", "drive"]], ["Dynamics", ["swell"]]],                       // Follow
  1: [["Sub", ["octave", "smooth", "drive"]], ["Note", ["glide", "hold"]], ["Dynamics", ["swell", "follow"]]],   // Root
  2: [["Harmonics", ["drive", "decay", "slope"]], ["Dynamics", ["ratio", "swell"]]],          // Lift
};
function buildSub(el, i, sl, T, R) {
  const byKey = Object.fromEntries(T.params.map((q) => [q.key, q]));
  const get = (k) => +(R.slots[i].params[k] ?? byKey[k].default);
  const paints = [];
  const put = (k, v) => { R.slots[i].params[k] = v; R.param(i, k); paints.forEach((f) => f()); };
  const tg = (k) => { const t = `${R.tgt}:${i}:${k}`; const q = byKey[k]; MODTGT[t] = { label: `${T.label} ${q.label}`, min: q.min, max: q.max, log: q.scale === "log" }; return t; };
  const fmt = (k) => (v) => k === "ratio" ? `${v.toFixed(1)}:1` : byKey[k].unit === "dB" ? `${v > 0 ? "+" : ""}${v.toFixed(1)}` : byKey[k].unit === "ms" ? `${Math.round(v)} ms` : byKey[k].unit === "Hz" ? `${Math.round(v)}` : v.toFixed(2);
  const mk = (k) => { const q = byKey[k]; const kn = knob({ label: q.label, min: q.min, max: q.max, log: q.scale === "log", step: q.scale === "log" ? undefined : (q.max - q.min) / 200, reset: q.default, get: () => get(k), put: (v) => put(k, v), fmt: fmt(k), mod: tg(k), tip: FX_HELP.sub?.p?.[k] }); R.ctl.push(kn); return kn; };
  const seg = (k, opts, vals, redraw) => {
    const q = byKey[k];
    const g = h(`<div class="fxseg" role="group" aria-label="${esc(q.label)}" title="${esc(q.label)}${FX_HELP.sub?.p?.[k] ? ": " + esc(FX_HELP.sub.p[k]) : ""}"><span>${esc(q.label)}</span>${opts.map((o, j) => `<button type="button" data-j="${j}">${esc(o)}</button>`).join("")}</div>`);
    const paint = () => g.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(vals[+b.dataset.j] === get(k))));
    g.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { put(k, vals[+b.dataset.j]); paint(); if (redraw) drawFx(R); }));
    paint(); R.ctl.push({ paint }); return g;
  };
  const mode = Math.round(get("mode"));
  el.classList.add("subcard"); el.classList.remove("mid");
  const body = h(`<div class="subb"><div class="subl"><div class="subgw"><canvas aria-label="Sub: the model's bass and what Sub adds, by frequency"></canvas><button class="picfold" type="button"></button></div>
    <div class="subband"><input type="range" min="0" max="1000" step="1" aria-label="Band"><b></b></div></div><div class="subm"></div><div class="subx"><h6>Levels</h6><div class="subf"></div><div class="subxb"></div></div></div>`);
  // Band, as a slider under the graph
  const bq = byKey.band, bs = scaleOf({ min: bq.min, max: bq.max, log: true }), bin = body.querySelector(".subband input"), bv = body.querySelector(".subband b");
  tg("band");
  const paintBand = () => { if (document.activeElement !== bin) bin.value = Math.round(bs.pos(get("band")) * 1000); bv.textContent = `Band ${Math.round(get("band"))} Hz`; };
  bin.addEventListener("input", () => { put("band", Math.round(bs.val(bin.value / 1000))); paintBand(); });
  bin.addEventListener("dblclick", () => { put("band", bq.default); paintBand(); });
  body.querySelector(".subband").title = `Band: ${FX_HELP.sub?.p?.band || ""}. Drag, or use the arrow keys; double-click resets.`;
  paints.push(paintBand); paintBand(); R.ctl.push({ paint: paintBand });
  body.querySelector(".subl").append(seg("mode", ["Follow", "Root", "Lift"], [0, 1, 2], true));
  // the middle: groups
  const mid = body.querySelector(".subm");
  for (const [name, keys] of SUB_GROUPS[mode] || SUB_GROUPS[0]) {
    const gr = h(`<div class="subgrp"><h6>${esc(name)}</h6><div class="fxkr"></div></div>`), r = gr.querySelector(".fxkr");
    for (const k of keys) {
      if (k === "octave") gr.insertBefore(seg("octave", ["-1", "-2"], [-1, -2]), r);
      else if (k === "slope") gr.append(seg("slope", ["6", "12", "24"], [0, 1, 2]));
      else r.append(mk(k));
    }
    if (!r.children.length) r.remove();
    mid.append(gr);
  }
  // Levels: Original and Sub/Lift faders, the output, Mix and Listen
  const fx2 = body.querySelector(".subf");
  for (const [k, label] of [["original", "Original"], ["level", mode === 2 ? "Lift" : "Sub"]]) {
    const q = byKey[k];
    const f = fader({ label, min: q.min, max: q.max, reset: q.default, step: 0.1, get: () => get(k), put: (v) => put(k, v), fmt: (v) => (k === "original" && v <= -35.9 ? "off" : `${v > 0 ? "+" : ""}${v.toFixed(1)}`), tip: FX_HELP.sub?.p?.[k] });
    f.classList.add(k === "original" ? "fo" : "fs"); R.ctl.push(f); fx2.append(f);
  }
  const om = meter("OUT", true); om.classList.add("cells"); fx2.append(om);
  const xb = body.querySelector(".subxb");
  // Listen: a small button beside Mix that steps through All, the Sub (or Lift) alone and the model's bass alone
  const LN = ["All", mode === 2 ? "Lift" : "Sub", "Orig"], LT = ["everything", `the ${mode === 2 ? "Lift" : "Sub"} alone`, "the model's bass alone, at its Original level"];
  const lb = h(`<button class="sublisten" type="button"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 9V8a5 5 0 0 1 10 0v1" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor"/><rect x="11" y="9" width="3" height="5" rx="1" fill="currentColor"/></svg><b></b></button>`);
  const paintL = () => { const j = Math.round(get("listen")); lb.querySelector("b").textContent = LN[j] || "All"; lb.classList.toggle("solo", j > 0); lb.title = `Listen: ${LT[j]}. Click for the next (${LN.map((n) => n === "Orig" ? "Original" : n).join(", ")}).`; lb.setAttribute("aria-label", `Listen: ${LT[j]}`); };
  lb.addEventListener("click", () => { put("listen", (Math.round(get("listen")) + 1) % 3); paintL(); });
  paintL(); R.ctl.push({ paint: paintL });
  xb.append(mk("mix"), lb);
  // the graph, from the knobs; the fold hides it
  const gw = body.querySelector(".subgw"), cv = gw.querySelector("canvas"), fb = gw.querySelector(".picfold");
  const fold = (f) => {
    el.classList.toggle("picfolded", f); fb.textContent = f ? "›" : "‹"; fb.title = f ? "Show the graph" : "Fold the graph away";
    if (f) PICFOLD.add("sub"); else PICFOLD.delete("sub");
    try { localStorage.setItem("aa-srcpics", JSON.stringify([...PICFOLD])); } catch (e) { /* private window */ }
  };
  fb.addEventListener("click", (e) => { e.stopPropagation(); fold(!el.classList.contains("picfolded")); draw(null, false); });
  fold(PICFOLD.has("sub"));
  const P = { sm: {} };
  const draw = (d, playing) => { drawSubGraph(cv, R.slots[i]?.params || {}, byKey, d && d.pic, playing, P); if (d && d.out) om.set(Math.max(...d.out), d.out, d.out); else if (!playing) om.set(0, [0, 0], [0, 0]); };
  paints.push(() => draw(null, false));
  el.querySelector(".fxk").replaceWith(body); el.querySelector(".fxb")?.remove();
  Object.assign((R.leds[fxId(sl)] ??= {}), { subg: draw, ind: "sub", cells: [...el.querySelectorAll(".srci i")], b: [0, 0, 0, 0, 0] });   // and the header's level cells
  requestAnimationFrame(() => draw(null, false));
}
// ---------------------------------------------------------------- the Compressor's card, laid out as Logic's Compressor
// IN and OUT meters at the sides; a display that shows the gain reduction on a needle (Meter) or the curve with
// the sound's level on it (Graph); Threshold, Ratio and Makeup large under it with Auto gain beside them; Attack,
// Release, Knee, Mix and Limit on the right.
const COMPVIEW = { v: (() => { try { return localStorage.getItem("aa-compview") || "meter"; } catch (e) { return "meter"; } })() };
function buildComp(el, i, sl, T, R) {
  const byKey = Object.fromEntries(T.params.map((q) => [q.key, q]));
  const get = (k) => +(R.slots[i].params[k] ?? byKey[k].default);
  const put = (k, v) => { R.slots[i].params[k] = v; R.param(i, k); redraw(); };
  const tg = (k) => { const t = `${R.tgt}:${i}:${k}`; const q = byKey[k]; MODTGT[t] = { label: `${T.label} ${q.label}`, min: q.min, max: q.max, log: q.scale === "log" }; return t; };
  const help = (k) => FX_HELP.compressor?.p?.[k];
  const fmt = (k) => (v) => k === "ratio" ? `${v.toFixed(1)}:1` : byKey[k].unit === "dB" ? `${v > 0 ? "+" : ""}${v.toFixed(1)}` : byKey[k].unit === "ms" ? (v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`) : v.toFixed(2);
  const mk = (k, label) => { const q = byKey[k]; const kn = knob({ label: label || q.label, min: q.min, max: q.max, log: q.scale === "log", step: q.scale === "log" ? undefined : (q.max - q.min) / 200, reset: q.default, get: () => get(k), put: (v) => put(k, v), fmt: fmt(k), mod: tg(k), tip: help(k) }); R.ctl.push(kn); return kn; };
  const seg = (k, name, opts) => {             // a choice or a switch as a row of buttons; opts are [label, value]
    const g = h(`<div class="fxseg" role="group" aria-label="${esc(name)}" title="${esc(name)}${help(k) ? ": " + esc(help(k)) : ""}"><span>${esc(name)}</span>${opts.map(([l, v]) => `<button type="button" data-v="${v}">${esc(l)}</button>`).join("")}</div>`);
    const paint = () => g.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.v === Math.round(get(k)))));
    g.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { put(k, +b.dataset.v); paint(); }));
    paint(); R.ctl.push({ paint }); return g;
  };
  const fd = (k, label) => { const q = byKey[k]; const f = fader({ label, min: q.min, max: q.max, reset: q.default, step: 0.1, get: () => get(k), put: (v) => put(k, v), fmt: (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`, tip: help(k) }); R.ctl.push(f); return f; };
  el.classList.add("compcard"); el.classList.remove("mid", "wide", "six", "eight");
  const body = h(`<div class="cmp"><div class="cmpm subf cin"></div><div class="cmpc"><div class="cmpd"><canvas aria-label="Compressor: gain reduction, or the curve"></canvas></div><div class="cmpk"></div><div class="cmpk2"></div></div><div class="cmpr"></div><div class="cmpm subf cout"></div></div>`);
  const inm = meter("IN", true), outm = meter("OUT", true); inm.classList.add("cells"); outm.classList.add("cells");
  body.querySelector(".cin").append(inm, fd("input", "Input")); body.querySelector(".cout").append(fd("output", "Output"), outm);
  // the display and its switch
  const vs = h(`<div class="fxseg cmpvs" role="group" aria-label="Display"><button type="button" data-v="meter">Meter</button><button type="button" data-v="graph">Graph</button></div>`);
  const paintVs = () => vs.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === COMPVIEW.v)));
  vs.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { COMPVIEW.v = b.dataset.v; try { localStorage.setItem("aa-compview", COMPVIEW.v); } catch (e) { /* private window */ } paintVs(); redraw(); }));
  paintVs(); body.querySelector(".cmpd").append(vs);
  // Threshold, Ratio, Make Up and Auto gain; under them Knee, Attack, Release, Release mode and Detect
  const kb = body.querySelector(".cmpk");
  for (const [k, l] of [["thresh"], ["ratio"], ["makeup", "Make Up"]]) kb.append(mk(k, l));
  const ag = seg("autogain", "Auto gain", [["Off", 0], ["0 dB", 1], ["-12", 2]]); ag.classList.add("cmpag"); kb.append(ag);
  const k2 = body.querySelector(".cmpk2");
  k2.append(mk("knee"), mk("attack"), mk("release"));
  const sw = h(`<div class="cmpsw"></div>`); sw.append(seg("autorel", "Release", [["Manual", 0], ["Auto", 1]]), seg("detect", "Detect", [["Peak", 0], ["RMS", 1]])); k2.append(sw);
  // the right: Limiter (on and its Threshold), Distortion, Mix
  const rc = body.querySelector(".cmpr");
  rc.append(h(`<h6>Limiter</h6>`));
  const lr = h(`<div class="cmplr"></div>`); const lsw = seg("limit", "", [["Off", 0], ["On", 1]]); lsw.querySelector("span").remove(); lsw.classList.add("cmplim");
  lr.append(lsw, mk("limthresh", "Threshold")); rc.append(lr);
  rc.append(h(`<h6>Distortion</h6>`)); const ds = seg("dist", "", [["Off", 0], ["Soft", 1], ["Hard", 2], ["Clip", 3]]); ds.querySelector("span").remove(); rc.append(ds);
  rc.append(h(`<h6>Mix</h6>`), mk("mix"));
  el.querySelector(".fxk").replaceWith(body); el.querySelector(".fxb")?.remove(); el.querySelector(".fxg")?.remove();
  const cv = body.querySelector("canvas"), P = { gr: 0, lvl: -120, hold: 0 };
  const redraw = () => drawComp(cv, (k) => get(k), P);
  const draw = (d, playing) => {
    if (d && playing) {
      P.gr = Math.max(d.gr || 0, P.gr * 0.75);                        // the needle falls back over a few readings
      P.lvl = d.lvl ?? -120;
      if ((d.lim || 0) > 0.05) P.hold = Date.now() + 300;
      if (d.in) inm.set(Math.max(...d.in), d.in, d.in);
      if (d.out) outm.set(Math.max(...d.out), d.out, d.out);
    } else if (!playing) { P.gr = 0; P.lvl = -120; inm.set(0, [0, 0], [0, 0]); outm.set(0, [0, 0], [0, 0]); }
    lsw.classList.toggle("act", Date.now() < P.hold);
    redraw();
  };
  Object.assign((R.leds[fxId(sl)] ??= {}), { comp: draw });
  requestAnimationFrame(() => redraw());
}
function drawComp(cv, v, P) {
  if (!cv.isConnected) return;
  const dpr = devicePixelRatio || 1, W = cv.clientWidth || 330, H = cv.clientHeight || 132;
  if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
  const A = "#e0a43a", B = "#6fc3d9", M = "#7d8290", L = "#2c313c";
  const tx = (t, x, y, col = M, al = "center", f = "9px") => { c.fillStyle = col; c.font = `${f} ui-monospace, Menlo, monospace`; c.textAlign = al; c.fillText(t, x, y); };
  if (COMPVIEW.v !== "graph") {                                     // gain reduction on an arc, 0 at the right
    const cx = W / 2, R = Math.min(W * 0.46, 150), cy = H + R * 0.47, a0 = -0.62, a1 = 0.62, at = (gr) => a1 - (Math.log10(1 + gr) / Math.log10(51)) * (a1 - a0) - Math.PI / 2;
    c.strokeStyle = B; c.lineWidth = 2; c.beginPath(); c.arc(cx, cy, R, -Math.PI / 2 + a0, -Math.PI / 2 + a1); c.stroke();
    for (const gr of [50, 30, 20, 10, 5, 3, 2, 1, 0]) {
      const a = at(gr), big = [50, 30, 20, 10, 5, 0].includes(gr); c.lineWidth = big ? 2 : 1;
      c.beginPath(); c.moveTo(cx + R * Math.cos(a), cy + R * Math.sin(a)); c.lineTo(cx + (R + (big ? 9 : 5)) * Math.cos(a), cy + (R + (big ? 9 : 5)) * Math.sin(a)); c.stroke();
      if (big) tx(gr ? `-${gr}` : "0", cx + (R + 19) * Math.cos(a), cy + (R + 19) * Math.sin(a) + 3, B, "center", "10px");
    }
    const a = at(Math.min(50, P.gr)); c.strokeStyle = "#f2f3f5"; c.lineWidth = 1.5;
    c.beginPath(); c.moveTo(cx + (R - 60) * Math.cos(a), cy + (R - 60) * Math.sin(a)); c.lineTo(cx + (R + 6) * Math.cos(a), cy + (R + 6) * Math.sin(a)); c.stroke();
    tx("gain reduction, dB", W / 2, H - 8, M); tx(P.gr >= 0.05 ? `-${P.gr.toFixed(1)}` : "0.0", W - 10, H - 8, "#f2f3f5", "right", "10px");
    return;
  }
  // the curve: the level at the compressor (after Input) across, the output's up, from the knobs (Distortion's 0 dB
  // ceiling, the limiter's Threshold and Output included); the dot is the input's peak now
  const x0 = 30, x1 = W - 10, y0 = H - 18, y1 = 34, lo = -60, X = (d) => x0 + (d - lo) / -lo * (x1 - x0), Y = (d) => y0 - (Math.max(lo, Math.min(0, d)) - lo) / -lo * (y0 - y1);
  for (const d of [-48, -36, -24, -12, 0]) { c.strokeStyle = L; c.lineWidth = 1; c.beginPath(); c.moveTo(X(d), y1); c.lineTo(X(d), y0); c.stroke(); c.beginPath(); c.moveTo(x0, Y(d)); c.lineTo(x1, Y(d)); c.stroke(); tx(`${d}`, X(d), H - 5, M); tx(`${d}`, x0 - 4, Y(d) + 3, M, "right"); }
  c.strokeStyle = "#4a4f5b"; c.setLineDash([2, 3]); c.beginPath(); c.moveTo(X(lo), Y(lo)); c.lineTo(X(0), Y(0)); c.stroke(); c.setLineDash([]);
  const T = v("thresh"), S = 1 - 1 / v("ratio"), K = Math.max(1e-6, v("knee")), ag = Math.round(v("autogain"));
  const red = (d) => { const e = d - T, q = Math.min(Math.max(e + K / 2, 0), K); return S * (q * q / (2 * K) + Math.max(e - K / 2, 0)); };
  const off = v("makeup") + (ag ? red(0) - (ag === 2 ? 12 : 0) : 0), lim = v("limit") >= 0.5, lt = v("limthresh"), og = v("output");
  const out = (d) => { let o = d - red(d) + off; if (v("dist") > 0) o = Math.min(0, o); return (lim ? Math.min(lt, o) : o) + og; };
  c.strokeStyle = A; c.lineWidth = 2; c.beginPath(); for (let d = lo; d <= 0; d += 0.5) { const x = X(d), y = Y(out(d)); d === lo ? c.moveTo(x, y) : c.lineTo(x, y); } c.stroke();
  c.strokeStyle = "#c9cdd4"; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(X(T), y1); c.lineTo(X(T), y0); c.stroke(); c.setLineDash([]);
  if (P.lvl > lo) { c.fillStyle = "#f2f3f5"; c.beginPath(); c.arc(X(Math.min(0, P.lvl)), Y(out(Math.min(0, P.lvl))), 3.5, 0, 7); c.fill(); }
  tx("in", x1, y0 - 4, M, "right"); tx("out", x0 + 4, y1 + 8, M, "left");
}
function drawSubGraph(cv, prm, byKey, d, playing, P) {
  if (!cv.isConnected || cv.closest(".picfolded")) return;
  const v = (k) => +(prm[k] ?? byKey[k].default);
  const dpr = devicePixelRatio || 1, W = cv.clientWidth || 260, H = cv.clientHeight || 150;
  if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const A = "#e0a43a", B = "#6fc3d9", M = "#7d8290", L = "#2c313c";
  const tx = (t, x, y, c = M, al = "left") => { g.fillStyle = c; g.font = "9px ui-monospace, Menlo, monospace"; g.textAlign = al; g.fillText(t, x, y); };
  const lo = 16, hi = 1024, x0 = 26, x1 = W - 8, top = 12, base = H - 18, dbLo = -30, dbHi = 6;
  const X = (f) => x0 + Math.log(f / lo) / Math.log(hi / lo) * (x1 - x0), Y = (q) => base - (Math.max(dbLo, Math.min(dbHi, q)) - dbLo) / (dbHi - dbLo) * (base - top);
  const db = (q) => 20 * Math.log10(Math.max(1e-5, q));
  const mode = Math.round(v("mode")), band = v("band"), oct = Math.round(v("octave")), drive = v("drive"), mix = Math.min(1, Math.max(0, v("mix")));
  const gModel = db(Math.min(1, 2 * (1 - mix))), gSub = db(Math.min(1, 2 * mix)) + v("level"), orig = v("original") <= -35.9 ? -120 : v("original");
  const smoothHz = 160 * Math.pow(2, -1.6 * Math.min(1, Math.max(0, v("smooth"))));
  const bass = (f) => db(1 / Math.sqrt(1 + (30 / f) ** 4) / Math.sqrt(1 + (f / band) ** 8));
  const lr = (f) => db(1 / (1 + (f / band) ** 4));                                   // Linkwitz-Riley low-pass at Band
  const model = (f) => db(10 ** (lr(f) / 20) * 10 ** (orig / 20) + (1 - 10 ** (lr(f) / 20))) + gModel;   // its bass at Original
  const shaped = (core) => (f) => { let q = core(f); if (drive > 0.05) for (let n = 3; n <= 15; n += 2) q = Math.max(q, core(f / n) + db(1 / n) - 36 * (1 - drive / 24)); return q + gSub; };
  let add, name;
  if (mode === 2) {                                                                     // Lift: the harmonics above Band
    const dec = v("decay"), r = Math.max(1, v("ratio")), sl = Math.round(v("slope"));
    const hp = (f) => sl === 0 ? db(1 / Math.sqrt(1 + (16 / f) ** 2)) : db(1 / Math.sqrt(1 + (band / f) ** (sl === 1 ? 4 : 8)));
    const comp = 20 * Math.log10(0.25) * (1 - 1 / r) * -0.5;                             // upward compression raises a quiet bass
    add = shaped((f) => { let q = -120; for (let n = 2; n <= 8; n++) q = Math.max(q, bass(f / n) + dec * (n - 2)); return q + hp(f) - 6 + comp; }); name = "Lift";
  } else if (mode === 1) {
    const hz = P.sm.hz || (oct === -2 ? 32.7 : 65.4);
    add = shaped((f) => db(1 / (1 + ((f - hz) / (hz * 0.08)) ** 2)) + db(1 / Math.sqrt(1 + (f / smoothHz) ** 8))); name = "Sub";
  } else {
    add = shaped((f) => bass(f * Math.pow(2, -oct)) + db(1 / Math.sqrt(1 + (f / smoothHz) ** 8))); name = "Sub";
  }
  const curve = (fn, col, fill, from = lo) => { g.beginPath(); g.moveTo(X(from), base); for (let x = Math.round(X(from)); x <= x1; x++) { const f = lo * Math.pow(hi / lo, (x - x0) / (x1 - x0)); g.lineTo(x, Y(fn(f))); } g.lineTo(x1, base); g.closePath(); g.fillStyle = fill; g.fill(); g.strokeStyle = col; g.lineWidth = 1.3; g.stroke(); };
  for (const q of [6, 0, -12, -24]) { g.strokeStyle = L; g.lineWidth = 1; g.beginPath(); g.moveTo(x0, Y(q) + 0.5); g.lineTo(x1, Y(q) + 0.5); g.stroke(); tx(q > 0 ? `+${q}` : `${q}`, x0 - 4, Y(q) + 3, M, "right"); }
  if (orig !== 0) { g.globalAlpha = 0.35; curve((f) => bass(f) + gModel, B, "rgba(111,195,217,.04)"); g.globalAlpha = 1; }   // the bass as it came
  curve((f) => bass(f) + (model(f) - gModel) * (lr(f) > -40 ? 1 : 0) + gModel, B, "rgba(111,195,217,.18)");
  curve(add, A, "rgba(224,164,58,.26)");
  const bx = X(band); g.strokeStyle = "#c9cdd4"; g.lineWidth = 1; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(bx, top); g.lineTo(bx, base); g.stroke(); g.setLineDash([]);
  const hz = d && (mode === 2 ? d.bass_hz : d.sub_hz);
  if (hz) P.sm.hz = P.sm.hz ? P.sm.hz * 0.85 + hz * 0.15 : hz; else if (!playing) P.sm.hz = 0;
  if (playing && P.sm.hz) { const sx = X(P.sm.hz); g.strokeStyle = "#f2f3f5"; g.setLineDash([1, 2]); g.beginPath(); g.moveTo(sx, top); g.lineTo(sx, base); g.stroke(); g.setLineDash([]); tx(`${Math.round(P.sm.hz)}`, sx, top - 2, "#f2f3f5", "center"); }
  tx("Original", x0 + 4, top + 9, B); tx(name + (mode === 1 && d?.note ? ` · ${d.note}` : ""), mode === 2 ? x1 - 2 : x0 + 4, mode === 2 ? top + 9 : top + 20, A, mode === 2 ? "right" : "left");
  for (const f of [16, 32, 64, 128, 256, 512]) tx(`${f}`, X(f), H - 5, M, "center");
}
// Loop's clip: a sample loaded from disk (data/samples/) or a saved clip, and an icon that loads a sample
const SAMPLES = { list: [], max: 60 };
async function loadSamples() { try { const j = await api("/api/samples"); SAMPLES.list = j.samples || []; SAMPLES.max = j.max_s || 60; } catch (e) { /* tried again on the next load */ } }
const LOAD_ICON = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M1.8 4.2h4.1l1.5 1.5h6.8v7.6H1.8z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 12V7.6M6.1 9.4 8 7.5l1.9 1.9" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
function loopPicker(R, i, q) {
  const cur = String(R.slots[i].params[q.key] || "");
  const opt = (x) => `<option value="${esc(x.id)}" ${x.id === cur ? "selected" : ""}>${esc(x.name)}${x.seconds ? ` · ${(+x.seconds).toFixed(1)} s` : ""}</option>`;
  const clips = (SND.list || []).filter((x) => x.id);
  const box = h(`<div class="lpick"><select title="What it loops: a sample loaded from disk, or a clip saved from the model" aria-label="Loop clip">
    <option value="" ${cur ? "" : "selected"}>Choose a sample or clip</option>
    ${SAMPLES.list.length ? `<optgroup label="Samples">${SAMPLES.list.map(opt).join("")}</optgroup>` : ""}
    ${clips.length ? `<optgroup label="Clips">${clips.map(opt).join("")}</optgroup>` : ""}</select>
    <button type="button" class="lload" title="Load a sample from disk: WAV, AIFF, FLAC, OGG or MP3, up to ${SAMPLES.max} s" aria-label="Load a sample from disk">${LOAD_ICON}</button>
    <input type="file" hidden accept=".wav,.aif,.aiff,.flac,.ogg,.mp3,audio/*"></div>`);
  const sel = box.querySelector("select"), file = box.querySelector("input");
  const set = (v) => { R.slots[i].params[q.key] = v; R.touched = Date.now(); R.flush(); };
  sel.addEventListener("change", () => set(sel.value));
  box.querySelector(".lload").addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const f = file.files[0]; file.value = "";
    if (!f) return;
    info(`Loading ${f.name}…`, "", 3000);
    try {
      const r = await fetch("/api/samples", { method: "POST", headers: { "X-Abliterator": "1", "X-Name": encodeURIComponent(f.name) }, body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.statusText);
      await loadSamples(); set(j.id); drawFx(R);
      info(`${j.name}: ${(+j.seconds).toFixed(1)} s, looping`, "", 3000);
    } catch (e) { fail(e); }
  });
  return box;
}
// a source card's lights (SRC_IND), from its reading: each falls back slowly so a short burst is seen
function paintSrcInd(m, r) {
  const lvl = Math.max(0, Math.min(1, ((r.level ?? -120) + 60) / 54));          // -60 to -6 dBFS RMS of what it adds
  if (m.ind === "synth" || m.ind === "harmonics" || m.ind === "strings") {
    const nv = r.nv || 1, v = r.voices || [];
    m.cells.forEach((c, j) => {
      c.hidden = j >= nv;
      m.b[j] = Math.max(Math.min(1, v[j] || 0), m.b[j] * 0.7);
      c.style.opacity = (0.15 + 0.85 * m.b[j]).toFixed(2);
    });
  } else if (m.ind === "loop") {
    const j = r.ready ? Math.min(7, Math.floor((r.pos || 0) * 8)) : -1;
    m.cells.forEach((c, k) => { c.style.opacity = k === j ? "1" : "0.15"; });
  } else if (m.ind === "partials") {
    const share = r.count ? (r.active || 0) / r.count : 0;
    m.b[0] = Math.max(share, m.b[0] * 0.8);
    const n = Math.round(m.b[0] * 6);
    m.cells.forEach((c, j) => { c.style.opacity = j < n ? "1" : "0.15"; });
  } else if (m.ind === "cloud") {
    for (let j = 0; j < 4; j++) m.b[j] *= 0.6;
    for (const pan of r.grains || []) { const j = Math.max(0, Math.min(3, Math.floor((pan + 1) / 2 * 4))); m.b[j] = 1; }
    m.cells.forEach((c, j) => { c.style.opacity = (0.15 + 0.85 * m.b[j]).toFixed(2); });
  } else if (m.ind === "sub" || m.ind === "wind" || m.ind === "memory") {
    m.b[0] = Math.max(lvl, m.b[0] * 0.8);
    const n = Math.round(m.b[0] * m.cells.length);
    m.cells.forEach((c, j) => c.classList.toggle("on", j < n));
  } else if (m.ind === "crystal") {
    for (let j = 0; j < 3; j++) m.b[j] *= 0.55;
    if (r.mode === "Exciter") {
      m.b[3] = Math.max(lvl, m.b[3] * 0.8);
      for (let j = 0; j < 3; j++) m.b[j] = m.b[3] * 3 > j ? Math.min(1, m.b[3] * 3 - j) : 0;
    } else {
      for (const [pan, amp] of r.glints || []) { const j = pan < -0.33 ? 0 : pan > 0.33 ? 2 : 1; m.b[j] = Math.max(m.b[j], Math.min(1, 0.4 + 0.6 * amp)); }
    }
    m.cells.forEach((c, j) => { c.style.opacity = (0.15 + 0.85 * m.b[j]).toFixed(2); });
  }
}
function adoptFx(fx, R = PFX) {
  if (!fx || holding || Date.now() - R.touched < 800) return;
  const key = JSON.stringify(fx);
  if (key === R.seen) return;
  const shape = JSON.stringify(fx.map((x) => [x.type, x.on]));
  const was = JSON.stringify(R.slots.map((x) => [x.type, x.on]));
  R.seen = key; R.slots = JSON.parse(key);
  R.slots.forEach((x) => { if (typeof x.id === "number") FXUID = Math.max(FXUID, x.id); });
  R.sent = R.slots.map(fxId);
  if (shape !== was || !$(R.el).children.length) drawFx(R); else R.ctl.forEach((c) => c.paint());
}

// Patches: the whole instrument's settings under a name (backend patches.py), opened from the Engine panel's ▾ as a card's
// presets are from its own. PT.sig is what the settings were when the patch was opened or saved, to tell when they change.
const PT = { name: "", group: "", sig: "", settle: 0, all: null, busy: false };
try { Object.assign(PT, JSON.parse(localStorage.getItem("aa-patch") || "{}"), { settle: 0, all: null, busy: false }); } catch (e) { /* private window */ }
const patchKeep = () => { try { localStorage.setItem("aa-patch", JSON.stringify({ name: PT.name, group: PT.group, sig: PT.sig })); } catch (e) { /* private window */ } };
const patchUnits = () => U.chain.map((c) => ({ line: lineOf(c), on: !!c.on }));
const seedNow = () => Math.max(0, +$("#seed").value || 0);
function patchSig() {
  const s = S.status, { volume, ...master } = s.master || {};
  return JSON.stringify([S.preset?.id, seedNow(), s.sampling, s.doses, s.steer_on, s.layers_on, patchUnits(), s.mod, master]);
}
const patchChanged = () => !!PT.name && PT.sig !== "" && patchSig() !== PT.sig;
function paintPatch() {                                         // at each reading of the status
  const b = $("#patchbtn"), on = S.engine === "mrt2" && S.status.state === "ready";
  if (b.hidden === on) b.hidden = !on;
  if (!on || PT.busy) return;
  if (PT.settle && Date.now() > PT.settle) { PT.settle = 0; PT.sig = patchSig(); patchKeep(); }
  const ch = !PT.settle && patchChanged();
  b.classList.toggle("changed", ch);
  b.title = PT.name ? `Patch: ${PT.name}${ch ? ", changed since" : ""}` : "Patches: the whole instrument's settings";
}
const patchIs = (name, group) => { Object.assign(PT, { name, group, sig: "", settle: Date.now() + 1200 }); };   // once the engine's readings have settled
const patchDo = (b) => api("/api/patches", b);
const patchBody = (more) => ({ preset: S.preset?.id, seed: seedNow(), units: patchUnits(), ...more });
function patchWords(p) {
  const n = (k, one) => k ? `${k} ${one}${k > 1 ? "s" : ""}` : "", sp = +(p.master.speed ?? 1), [k, m] = (p.sampling.key || "").split(" ");
  return [S.presets.find((x) => x.id === p.preset)?.name || p.prompt.slice(0, 28), m ? `${keyText(k)} ${m}` : "", sp < 0.999 && p.master.speed_mode !== "off" ? `${+sp.toFixed(2)}×` : "",
    n(p.units.length, "unit"), n(p.master.ins.length, "source"), n(p.master.fx.length, "effect")].filter(Boolean).join(" · ");
}
async function openPatch(name, group) {
  if (PT.busy) return;
  PT.busy = true;
  try {
    const r = await patchDo(patchBody({ do: "open", name, group, keep: group !== "unsaved" && (patchChanged() || !PT.name) }));
    PT.all = r.all;
    if (!S.presets.some((p) => p.id === r.preset)) { try { localStorage.setItem("aa-preset", r.preset); } catch (e) { /* private window */ } S.presets = (await api("/api/presets")).presets; await loadPresets(); }
    $("#preset").value = r.preset; pickPreset(true);
    $("#seed").value = r.patch.seed; seedKnob.paint?.();
    pendingDoses = null; dosesTouched = masterTouched = samplingTouched = MOD.touched = PFX.touched = PINS.touched = SW.touched = 0;
    await loadUnits();                                          // the strips playing; then those switched off, in their places
    const on = U.chain.slice();
    U.chain = r.patch.units.map((u) => u.on ? on.shift() : stripOf(u.line, false)).filter(Boolean).concat(on);
    U.sentOn = U.chain.filter((c) => c.on).map((c) => (c.uid ??= ++U.uid));
    drawStrips(); showChainErrors(r.report || []);
    if (group === "unsaved") Object.assign(PT, { name: "", group: "", sig: "", settle: 0 }); else patchIs(name, group);
    patchKeep(); info(group === "unsaved" ? "your unsaved settings are back" : `patch: ${name}`, "ok");
  } catch (e) { fail(e); } finally { PT.busy = false; }
}
async function savePatch(name) {
  const r = await patchDo(patchBody({ do: "save", name }));
  PT.all = r.all; Object.assign(PT, { name: r.patch.name, group: "user", settle: 0, sig: patchSig() }); patchKeep(); paintPatch(); info(`saved ${r.patch.name}`, "ok");
}
$("#patchbtn").addEventListener("click", async () => {
  const at = $("#patchbtn"), was = openMenu?._anchor === at;
  menu(at, [], "patchmenu");
  if (was) return;
  const m = openMenu, right = () => { placeMenu(m, at); m.style.left = `${Math.max(8, at.getBoundingClientRect().right - m.offsetWidth)}px`; };
  const run = (fn) => async (e) => { e?.preventDefault?.(); try { await fn(e); } catch (x) { fail(x); } };
  const list = () => {
    const A = PT.all, ch = patchChanged();
    const row = (p, g) => `<div class="pt-row${p.name === PT.name && g === PT.group ? " on" : ""}"><button type="button" role="menuitem" data-g="${g}" data-n="${esc(p.name)}" title="${esc(p.name)}"><b>${esc(p.name)}</b><span>${esc(g === "unsaved" ? "As it was before the last patch was opened" : patchWords(p))}</span></button>${g === "user" ? `<button type="button" class="pt-x" data-del="${esc(p.name)}" aria-label="Delete ${esc(p.name)}" title="Delete">×</button>` : ""}</div>`;
    const group = (t, ps, g) => ps.length ? `<div class="pt-g"><div class="am-h">${t}</div>${ps.map((p) => row(p, g)).join("")}</div>` : "";
    m.innerHTML = `<input class="am-find" type="search" placeholder="Find a patch" aria-label="Find a patch"><div class="pt-list">${group("Unsaved", A.unsaved ? [{ ...A.unsaved, name: "Unsaved settings" }] : [], "unsaved")}${group("User Patches", A.user, "user")}${group("Patches", A.supplied, "supplied")}</div>`
      + `<div class="pt-foot"><button type="button" data-do="save" class="${ch && PT.group === "user" ? "lit" : ""}" title="${PT.group === "user" ? `Save the settings in ${esc(PT.name)}` : "Save the settings as a new patch"}"${PT.group === "user" && !ch ? " disabled" : ""}>Save</button><button type="button" data-do="as">Save as…</button><button type="button" data-do="export" title="The settings as they are, as a file">Export</button><button type="button" data-do="import" title="Add a patch from a file">Import</button></div>`;
    const f = m.querySelector(".am-find");
    f.addEventListener("input", () => { const q = f.value.trim().toLowerCase(); m.querySelectorAll(".pt-g").forEach((g) => { let any = false; g.querySelectorAll(".pt-row").forEach((r) => { r.hidden = !!q && !r.textContent.toLowerCase().includes(q); any ||= !r.hidden; }); g.hidden = !any; }); });
    right(); f.focus();
  };
  const naming = () => {
    const c = (k, w) => k ? `${k} ${w}${k > 1 ? "s" : ""}` : "", M = S.status.master || {};
    const kept = ["Preset and seed", S.sampling.key ? "Key" : "", "Sampling", "Steer", c(U.chain.length, "unit"), c(M.ins?.length, "source"), c(M.fx?.length, "effect"), c(MOD.spec.routes.length, "modulation route"), "Speed", "Output"].filter(Boolean);
    m.innerHTML = `<div class="am-h">Save patch</div><form class="pt-as"><input class="pt-name" maxlength="40" aria-label="The patch's name" placeholder="A name" value="${esc(PT.group === "user" ? PT.name : "")}"><button class="pt-go">Save</button></form><div class="am-h">What is kept</div><div class="pt-kept">${kept.map((k) => `<div><i>✓</i>${k}</div>`).join("")}</div><div class="pt-note">Volume and the buffer stay as they are when a patch is opened.</div>`;
    const n = m.querySelector(".pt-name");
    m.querySelector("form").addEventListener("submit", run(async () => { const name = n.value.trim().replace(/\s+/g, " "); if (!name) return n.focus(); const go = m.querySelector(".pt-go");
      if (PT.all.user.some((p) => p.name === name) && name !== PT.name && go.dataset.sure !== name) { go.dataset.sure = name; go.textContent = "Replace"; go.title = "A patch has this name. Press again to replace it"; return; }
      await savePatch(name); closeMenu(); }));
    right(); n.focus(); n.select();
  };
  m.addEventListener("keydown", (e) => {                        // ↑ and ↓ walk the patches; Enter opens the one under them and the menu stays
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...m.querySelectorAll(".pt-row:not([hidden]) > button:first-child")], i = rows.indexOf(document.activeElement);
    if (!rows.length) return;
    e.preventDefault(); rows[Math.min(rows.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))].focus();
  });
  m.addEventListener("click", run(async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.g) { const { g, n } = b.dataset; await openPatch(n, g); if (openMenu === m) { list(); [...m.querySelectorAll("[data-n]")].find((x) => x.dataset.n === n && x.dataset.g === g)?.focus(); } }
    else if (b.dataset.del) {
      if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "?"; b.title = "Press again to delete"; return; }
      PT.all = (await patchDo({ do: "delete", name: b.dataset.del })).all; if (PT.group === "user" && PT.name === b.dataset.del) { Object.assign(PT, { name: "", group: "", sig: "", settle: 0 }); patchKeep(); } list();
    } else if (b.dataset.do === "as" || (b.dataset.do === "save" && PT.group !== "user")) naming();
    else if (b.dataset.do === "save") { await savePatch(PT.name); list(); }
    else if (b.dataset.do === "export") {
      const { patch } = await patchDo(patchBody({ do: "now", name: PT.name || S.preset?.name })), a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify({ abliterator_patch: 1, ...patch }, null, 1)], { type: "application/json" })); a.download = `${patch.name.replace(/[^\w \-]+/g, "").trim() || "patch"}.abliterator.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } else if (b.dataset.do === "import") {
      const f = Object.assign(document.createElement("input"), { type: "file", accept: ".json,application/json" });
      f.addEventListener("change", run(async () => { if (!f.files[0]) return; let p; try { p = JSON.parse(await f.files[0].text()); } catch (x) { throw new Error("that file is not a patch."); } const r = await patchDo({ do: "import", patch: p }); PT.all = r.all; info(`added ${r.patch.name}`, "ok"); if (openMenu === m) list(); }));
      f.click();
    }
  }));
  try { PT.all = await api("/api/patches"); if (openMenu === m) { list(); at.setAttribute("aria-expanded", "true"); } } catch (e) { fail(e); closeMenu(); }
});

// the transport: the model in Synth, the tracks in Session
async function playModel() {
  if (!S.preset) return;
  $("#play").disabled = true;
  const body = { preset: S.preset.id, seed: Math.max(0, +$("#seed").value || 0) };
  if (S.engine === "mrt2") body.sampling = { guidance: +(S.sampling.guidance ?? 3), temperature: +(S.sampling.temperature ?? 1.3), top_k: +(S.sampling.top_k ?? 40), key: S.sampling.key || "" };
  else body.cfg = $("#cfg").checked ? (S.preset.cfg > 1 ? S.preset.cfg : 3) : 1;
  try { await api("/api/play", body); } catch (e) { fail(e); }
}
$("#play").addEventListener("click", () => (view !== "session" ? playModel() : deskCall("/api/desk/play")));
// Space plays or stops, except while typing in a field or a menu
document.addEventListener("keydown", (e) => {
  if (PLUGIN || e.key !== " " || e.repeat || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;   // in Live, Space is Live's transport
  const t = e.target;
  if (t.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], .addmenu")) return;
  e.preventDefault();
  if (!$("#play").disabled) $("#play").click(); else if (!$("#stop").disabled) $("#stop").click();
});
$("#stop").addEventListener("click", async () => {
  if (view === "session") return deskCall("/api/desk/stop");
  REC.armed = false; paintRec();
  try { const r = await api("/api/stop", {}); listSessions(); if (r.saved) info(`stopped; the session is saved as ${r.saved}`, "ok"); } catch (e) { fail(e); }
  finishRecording();                                    // after the stop, so ■ answers at once; the take is kept
});
function transport() {
  const s = S.status;
  if (view !== "session") {
    $("#play").disabled = s.state !== "ready" || !!s.playing;
    $("#stop").disabled = !s.playing;
    $("#play").classList.toggle("on", !!s.playing);
  } else {
    const live = (D.state?.tracks || []).some((t) => t.live);
    $("#play").disabled = !(D.state?.tracks || []).some((t) => t.current !== null);
    $("#stop").disabled = !live && !D.state?.playing;
    $("#play").classList.toggle("on", live);
  }
  if (REC.armed && s.playing) { REC.armed = false; REC.on = true; REC.from = 0; REC.fromSample = 0; startTimer(); }   // armed before ▶: from the first frame
  if (REC.on && !s.playing && !REC.stopping) finishRecording();               // the take ended some other way
  $("#snapbtn").disabled = s.state !== "ready" || REC.busy;
  paintRec();
  $("#snapsave").disabled = !s.playing;
}

// saving sounds
async function saveLast() {
  try {
    const r = await api("/api/sounds/snapshot", { seconds: +$("#snaplen").value, name: "" });
    SND.list = r.sounds; SND.fresh = r.snapshot.snapshot; drawSounds();
    info(`saved “${r.snapshot.label}” (${fmtDur(r.snapshot.seconds)})`, "ok");
  } catch (e) { fail(e); }
}
$("#snapsave").addEventListener("click", (e) => { if (e.target.tagName !== "SELECT") saveLast(); });
// recording: armed before ▶ it takes the whole take from its first frame; pressed while playing, from that
// frame. Pressing it again, or ■, saves everything since as a sound. The engine renders the save beside its loop.
function paintRec() {
  const b = $("#snapbtn");
  b.classList.toggle("armed", REC.armed); b.classList.toggle("recording", REC.on);
  b.setAttribute("aria-pressed", String(REC.armed || REC.on));
  paintTimer();
}
// the timer by the record button: the length of the sound heard since the recording began, which is the length the
// clip will have at any Speed; afterwards the saved clip's own length, until the next recording. Between two readings
// of the engine's count it runs on by the clock, for a second at most.
function startTimer() { REC.t0 = performance.now(); REC.len = 0; }
function recSeconds() {
  const n = S.status.samples_heard, now = performance.now();
  const sec = n == null ? (now - REC.t0) / 1000 : Math.max(0, n - REC.fromSample) / 48000 + Math.min(1, (now - (S.statusAt || now)) / 1000);
  return REC.len = Math.max(REC.len || 0, sec);
}
function paintTimer() {
  const el = $("#rectime"), armed = REC.armed && !REC.on, t = REC.on ? Math.floor(recSeconds()) : armed ? 0 : Math.round(REC.len || 0);   // rounded once saved, as the clip list does
  const txt = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`, cls = "rectime" + (REC.on ? " on" : armed ? " armed" : REC.len ? " done" : "");
  if (el.textContent !== txt) el.textContent = txt;
  if (el.className !== cls) el.className = cls;
}
setInterval(() => { if (REC.on) paintTimer(); }, 200);
async function finishRecording() {
  if (!REC.on) return;
  REC.on = false; REC.busy = true; REC.stopping = true; paintRec();
  try {
    const r = await api("/api/sounds/snapshot", { from_frame: REC.from, from_sample: REC.fromSample, name: "" });
    SND.list = r.sounds; SND.fresh = r.snapshot.snapshot; drawSounds();
    REC.len = r.snapshot.seconds;
    info(`recorded “${r.snapshot.label}” (${fmtDur(r.snapshot.seconds)})`, "ok");
  } catch (e) { fail(e); }
  REC.busy = false; REC.stopping = false; transport();
}
$("#snapbtn").addEventListener("click", () => {
  if (REC.on) return finishRecording();
  if (!S.status.playing) { REC.armed = !REC.armed; paintRec(); info(REC.armed ? "record armed: it starts with ▶" : "record off"); return; }
  REC.on = true; REC.from = S.status.frames_recorded || 0; REC.fromSample = S.status.samples_heard || 0; startTimer(); paintRec(); info("recording");
});

// the scope: the last three seconds the model made; a click flips between the two channels' mix
// and left and right, one above the other
const sc = $("#scope"), scx = sc.getContext("2d");
let scopeLR = false, scopeLast = null;
try { scopeLR = localStorage.getItem("aa-scope-lr") === "1"; } catch (e) { /* private window */ }
function setScopeLR(on) {
  scopeLR = on;
  try { localStorage.setItem("aa-scope-lr", scopeLR ? "1" : "0"); } catch (e) { /* private window */ }
  if (typeof paintScopeMode === "function") paintScopeMode();
  if (scopeLast) drawScope(scopeLast.pairs, scopeLast.lr);
}
sc.addEventListener("click", () => { if (SPC.scope !== "spec") setScopeLR(!scopeLR); });
sc.title = "Click, or Mono and Stereo above: the two channels mixed, or left and right";
function trace(pairs, y0, hh, peak) {
  const n = pairs.length, w = sc.width;
  scx.save(); scx.translate(scopeOff, 0);
  const g = scx.createLinearGradient(0, y0, 0, y0 + hh);
  g.addColorStop(0, "#3fb6d9"); g.addColorStop(0.5, "#2a8fb3"); g.addColorStop(1, "#3fb6d9");
  scx.fillStyle = g;
  scx.beginPath();
  pairs.forEach(([, b], i) => scx.lineTo((i / (n - 1)) * w, y0 + hh / 2 - (b / peak) * hh * 0.45));
  for (let i = n - 1; i >= 0; i--) scx.lineTo((i / (n - 1)) * w, y0 + hh / 2 - (pairs[i][0] / peak) * hh * 0.45);
  scx.closePath(); scx.fill();
  scx.restore();
}
// cues for the eye: the older sound fades toward the left, and the right edge is labelled now
function scopeCues() {
  const w = sc.width, hh = sc.height;
  const f = scx.createLinearGradient(0, 0, w * 0.7, 0);
  f.addColorStop(0, "rgba(13,15,19,0.78)"); f.addColorStop(1, "rgba(13,15,19,0)");
  scx.fillStyle = f; scx.fillRect(0, 0, w * 0.7, hh);
  scx.font = "bold 17px ui-monospace, Menlo, monospace"; scx.textAlign = "right";
  scx.fillStyle = "rgba(13,15,19,.8)"; scx.fillRect(w - 62, hh - 28, 54, 22);
  scx.fillStyle = "#f3a33b"; scx.fillText("◀ now", w - 10, hh - 11); scx.textAlign = "left";
}
function drawScope(pairs, lr) {
  scopeLast = { pairs, lr };
  if (scopeLR && lr && lr.length === 2 && lr[0] && lr[0].length) {
    const w = sc.width, hh = sc.height, half = hh / 2;
    scx.clearRect(0, 0, w, hh);
    scx.strokeStyle = "#1c2028"; scx.lineWidth = 1;
    for (let k = 1; k < 6; k++) { const x = (w * k) / 6; scx.beginPath(); scx.moveTo(x, 0); scx.lineTo(x, hh); scx.stroke(); }
    scx.fillStyle = "#4a5160"; scx.font = "18px ui-monospace, Menlo, monospace";
    for (let k = 0; k < 6; k++) scx.fillText(`-${(3 - k * 0.5).toFixed(1)}s`, (w * k) / 6 + 6, 22);
    scx.strokeStyle = "#2a2f39";
    for (const y of [half / 2, half + half / 2]) { scx.beginPath(); scx.moveTo(0, y); scx.lineTo(w, y); scx.stroke(); }
    scx.strokeStyle = "#20242c"; scx.beginPath(); scx.moveTo(0, half); scx.lineTo(w, half); scx.stroke();
    const peak = Math.max(0.05, ...lr.flat().map(([a, b]) => Math.max(-a, b)));
    trace(lr[0], 0, half, peak); trace(lr[1], half, half, peak);
    scopeCues();
    scx.font = "bold 18px ui-monospace, Menlo, monospace";
    for (const [t, y] of [["L", half / 2], ["R", half + half / 2]]) { scx.fillStyle = "rgba(14,16,21,.55)"; scx.fillRect(4, y - 13, 22, 24); scx.fillStyle = "#5c6270"; scx.fillText(t, 9, y + 6); }
    return;
  }
  const w = sc.width, hh = sc.height;
  scx.clearRect(0, 0, w, hh);
  scx.strokeStyle = "#1c2028"; scx.lineWidth = 1;
  for (let k = 1; k < 6; k++) { const x = (w * k) / 6; scx.beginPath(); scx.moveTo(x, 0); scx.lineTo(x, hh); scx.stroke(); }
  scx.fillStyle = "#4a5160"; scx.font = "18px ui-monospace, Menlo, monospace";
  for (let k = 0; k < 6; k++) scx.fillText(`-${(3 - k * 0.5).toFixed(1)}s`, (w * k) / 6 + 6, 22);
  scx.strokeStyle = "#2a2f39"; scx.beginPath(); scx.moveTo(0, hh / 2); scx.lineTo(w, hh / 2); scx.stroke();
  if (!pairs || !pairs.length) return;
  trace(pairs, 0, hh, Math.max(0.05, ...pairs.map(([a, b]) => Math.max(-a, b))));
  scopeCues();
}
// Smooth scrolling: the engine sends the last three seconds at each reading (every 250 ms or so).
// The picture is drawn one reading behind and slides left between readings, so the sound moves
// steadily from right (now) to left (three seconds ago) instead of jumping a step at a time.
let scopeOff = 0, scopeAt = 0, scopeIv = 280;
function newScope(pairs, lr) {
  const t = performance.now();
  if (scopeAt) scopeIv = Math.min(600, Math.max(150, 0.8 * scopeIv + 0.2 * (t - scopeAt)));
  scopeAt = t; scopeLast = { pairs, lr };
}
requestAnimationFrame(function waveLoop() {                       // started on the next frame, once the page's state is all defined
  if (!document.hidden && view === "make" && SPC.scope === "wave" && scopeLast && S.playing) {
    const e = Math.min(performance.now() - scopeAt, scopeIv);
    scopeOff = ((scopeIv - e) / 3000) * sc.width;               // px still to travel before this reading reaches its place
    drawScope(scopeLast.pairs, scopeLast.lr);
  } else scopeOff = 0;
  requestAnimationFrame(waveLoop);
});

// Bend: the strips (VAU units inside the model)
const U = { units: [], chain: [], uid: 0, sentOn: null, noSnap: new Set() };   // chain: [{id, tk, layer, params, on, uid}]; noSnap: uids with snap-back off
// Modulation names a unit's knob by the strip's place among those playing (unit:<k>:<key>), as the
// engine counts them. When strips are switched off, removed or added, the routes follow their strips.
function followStrips() {
  const now = U.chain.filter((c) => c.on).map((c) => (c.uid ??= ++U.uid));
  const was = U.sentOn;
  U.sentOn = now;
  if (!was) return {};
  const ends = { anchor: now.filter((u) => !was.includes(u)), snap: was.filter((u) => !now.includes(u) && !U.noSnap.has(u)) };
  let moved = false;
  const routes = [];
  for (const r of MOD.spec.routes) {
    const m = /^unit:(\d+):(.+)$/.exec(r.tgt);
    if (!m) { routes.push(r); continue; }
    const k = now.indexOf(was[+m[1]]);
    if (k < 0) { moved = true; continue; }
    if (k !== +m[1]) moved = true;
    routes.push({ ...r, tgt: `unit:${k}:${m[2]}` });
  }
  if (moved) { MOD.spec.routes = routes; sendMod(); drawTiles(); }
  return ends;
}
function stripOf(line, on) {                                     // a strip from the engine's line for it; null for a unit not here
  const [id, ...kv] = line.split(/\s+/), params = {}, u = U.units.find((x) => x.id === id);
  let layer = 6, tk = "layer";
  if (!u) return null;
  for (const x of kv) { const [k, v] = x.split("="); if (k === "layer") layer = +v; else if (k === "block") { tk = "block"; layer = v; } else params[k] = v; }
  for (const p of u.params) if (!(p.key in params)) params[p.key] = p.default ?? "";
  return { id, tk, layer, params, on };
}
async function loadUnits() {
  try {
    const j = await api("/api/units");
    U.units = (j.units || []).filter((u) => u.available);
    U.missing = (j.units || []).filter((u) => !u.available);
    const st = await api("/api/status");                 // the engine's chain, as it was before a reload
    U.chain = (st.chain || []).map((line) => stripOf(line, true)).filter(Boolean);
    U.sentOn = U.chain.filter((c) => c.on).map((c) => (c.uid ??= ++U.uid));
    SC.layers = (st.scopes || []).slice();
    drawStrips();
  } catch (e) { $("#stripdesk").innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}
const lineOf = (c) => [c.id, `${c.tk || "layer"}=${c.layer}`, ...Object.entries(c.params).map(([k, v]) => `${k}=${v}`)].join(" ");
// a strip's move re-attaches it (resetting its memory), so the chain goes at most every 150 ms
const sendChain = throttle(async () => {
  const ends = followStrips();
  try { const r = await api("/api/chain", { lines: U.chain.filter((c) => c.on).map(lineOf), anchor: ends.anchor || [], snap: ends.snap || [] }); showChainErrors(r.report || []); }
  catch (e) { info(e.message, "bad", 8000); }
}, 150);
// a strip the engine could not attach is marked on the desk with why; the others still play
function showChainErrors(report) {
  const on = U.chain.filter((c) => c.on);
  U.chain.forEach((c) => { c.error = null; });
  report.forEach((r, i) => { if (r.error && on[i]) on[i].error = r.error.replace(/^(Strip|Line) \d+: /, ""); });
  document.querySelectorAll("#stripdesk .strip").forEach((el, k) => {
    const c = U.chain[k], e = el.querySelector(".serr");
    el.classList.toggle("bad", !!(c && c.error));
    if (e) e.textContent = c && c.error ? c.error : "";
  });
  const bad = U.chain.filter((c) => c.error);
  if (bad.length) info(`${bad.length} unit${bad.length > 1 ? "s" : ""} not playing: ${bad[0].error}`, "bad", 6000);
}
function dropKnobs() { for (const k of MODKNOBS) if (!k.isConnected) MODKNOBS.delete(k); }    // after a panel is cleared
function drawStrips() {
  const desk = $("#stripdesk");
  desk.innerHTML = ""; dropKnobs();
  if (!U.chain.length && !SC.layers.length) desk.appendChild(h(`<div class="empty">${S.engine === "musicgen" ? "Units run on Magenta RT 2; MusicGen plays with Steer only" : "No VAU units"}</div>`));
  const unitMenu = (btn, slot) => menu(btn, [{ where: whereIn(slot, U.chain.length, "unit") },
    ...unitGroups().flatMap(([title, us]) => [{ head: title }, ...us.map((u) => ({ label: u.title, sub: u.what, run: () => addStrip(u, slot) }))])]);
  U.chain.forEach((c, k) => { if (U.units.length) desk.appendChild(gapAdd(k, k === 0 ? "Add a unit before unit 1" : `Add a unit between units ${k} and ${k + 1}`, unitMenu)); desk.appendChild(stripEl(c, k)); });
  if (U.units.length && SC.layers.length)                          // scopes sit after the units: a + after the last unit, before them
    desk.appendChild(gapAdd(U.chain.length, U.chain.length ? `Add a unit after unit ${U.chain.length}` : "Add the first unit", unitMenu));
  SC.layers.forEach((L, k) => desk.appendChild(scopeEl(L, k)));
  const add = h(`<button class="addend" title="Add a unit that acts on the model's stream at a layer (not an audio effect)" aria-haspopup="menu">+</button>`);
  add.addEventListener("click", () => menu(add, [
    ...unitGroups().flatMap(([title, us]) => [{ head: title }, ...us.map((u) => ({ label: u.title, sub: u.what, run: () => addStrip(u) }))]),
    { head: "Meters on the model's stream (they change nothing)" },
    { label: "Scope", sub: "draws the stream at a layer as it plays: its shape, its bands, and how it moves", run: addScope, disabled: SC.layers.length >= 4 },
    ...(U.missing?.length ? [{ head: "Not on this engine yet" }, ...U.missing.map((u) => ({ label: u.title, sub: `needs ${u.missing.join(", ")}`, disabled: true }))] : []),
  ]));
  if (!U.units.length) add.disabled = true;
  desk.appendChild(add);
}
// the units grouped by what they act on (units.space_of): along time, the stream's size, coordinate by
// coordinate, directions and bands, inside a block
const GROUP_ORDER = ["time", "size", "element", "subspace", "block", "other"];
function unitGroups() {
  const by = {};
  U.units.forEach((u) => { (by[u.group || "other"] = by[u.group || "other"] || { title: u.group_title || "VAU units", us: [] }).us.push(u); });
  return GROUP_ORDER.filter((g) => by[g]).map((g) => [by[g].title, by[g].us]);
}
function unitDefaults(u) {
  const params = {};
  for (const p of u.params) {
    let v = p.default ?? (p.kind === "direction" ? (S.dirs[0]?.name || "") : p.kind === "choice" ? p.choices[0] : "");
    if (p.kind === "direction" && !S.dirs.some((d) => d.name === v)) v = S.dirs[0]?.name || "";
    params[p.key] = v;
  }
  return params;
}
function addStrip(u, slot = U.chain.length) {
  const params = unitDefaults(u);
  const tk = u.site === "output" ? "block" : "layer";
  const pd = u.place_default;                                   // measured: the nearest placement that holds up
  const layer = tk === "block" ? (pd === undefined || pd === -1 ? "all" : pd) : (pd === undefined ? 6 : pd);
  U.chain.splice(slot, 0, { id: u.id, tk, layer, params, on: true, fresh: true });
  drawStrips(); sendChain();
}
// Each strip's change to the stream (status.activity, by its line in the chain sent: the strips that are on,
// in order), as a dot that lights while it acts and a trace of the last ACT_N readings.
const ACT_N = 24;
const WIDE_UNITS = new Set(["neuron"]);                       // its cell needs the width
const actLevel = (v) => Math.max(0, Math.min(1, (Math.log10(Math.max(v, 1e-6)) + 3) / 3));    // 0.1% to 100%
function paintAct(c) {
  const a = c._act, hs = c._hist || [];
  if (!a) return;
  a.bars.forEach((b, j) => { const v = hs[hs.length - ACT_N + j]; b.style.height = v == null ? "0" : `${Math.max(v > 0 ? 1 : 0, actLevel(v) * 100)}%`; });
  const last = hs[hs.length - 1] || 0;
  if (!a.bars.length) {                                          // the header light: a slow green breath while it acts, quicker the more it changes
    const on = last > 1e-3, step = on ? Math.round(actLevel(last) * 3) : -1;
    a.dot.classList.toggle("live", on);
    if (step !== a.step) { a.step = step; a.dot.style.setProperty("--br", `${(3 - 0.66 * Math.max(0, step)).toFixed(2)}s`); }
    return;
  }
  a.dot.style.opacity = last > 1e-3 ? String(0.35 + 0.65 * actLevel(last)) : "0.12";
}
// N.show(v): v is [the neuron's index, its value before, its value after], for the neuron the unit changes most
function neuronAnim(c, box) {
  const el = box.appendChild(h(`<div class="sneu" title="The neuron this unit changes most, this frame: its value before (faint) and after (the body), and pulses at a rate set by how hard it is driven"><svg viewBox="0 0 120 46" aria-hidden="true">
    <g class="dend"><path d="M14 20 L4 10 M14 22 L2 22 M14 25 L5 36 M9 15 L6 7"/></g><path class="axon" d="M30 22 C 54 14, 78 30, 116 22"/>
    <circle class="soma" cx="20" cy="22" r="7"/><circle class="sin" cx="20" cy="22" r="3"/><g class="spk"></g></svg><small>·</small></div>`));
  const soma = el.querySelector(".soma"), sin = el.querySelector(".sin"), spk = el.querySelector(".spk"), axon = el.querySelector(".axon"), txt = el.querySelector("small");
  const len = axon.getTotalLength ? axon.getTotalLength() : 90;
  const N = { v: null, peak: 1e-6, lvl: 0, acc: 0, dots: [], t: performance.now() };
  c._neu = N;
  const frame = (now) => {
    if (!el.isConnected) return;
    const dt = Math.min(0.1, (now - N.t) / 1000); N.t = now;
    const v = N.v, live = !!v;
    if (live) { N.peak = Math.max(N.peak * 0.999, Math.abs(v[1]), Math.abs(v[2])); }
    const out = live ? Math.min(1, Math.abs(v[2]) / N.peak) : 0, inn = live ? Math.min(1, Math.abs(v[1]) / N.peak) : 0;
    N.lvl += (out - N.lvl) * Math.min(1, dt * 2.5);                  // about 0.4 s to follow
    soma.setAttribute("r", (4 + 9 * N.lvl).toFixed(2)); soma.style.opacity = String(0.25 + 0.75 * N.lvl);
    sin.setAttribute("r", (1.5 + 9 * inn).toFixed(2));
    N.acc += dt * (live && !STILL ? 1 + 5 * N.lvl : 0);             // pulses a second: 1 to 6, none if the system asks for less motion
    while (N.acc >= 1) { N.acc -= 1; N.dots.push(0); }
    N.dots = N.dots.map((d) => d + dt / 0.9).filter((d) => d < 1);
    spk.innerHTML = N.dots.map((d) => { const p = axon.getPointAtLength ? axon.getPointAtLength(d * len) : { x: 30 + d * 86, y: 22 }; return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="1.8" opacity="${(1 - d).toFixed(2)}"/>`; }).join("");
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  N.show = (v) => { N.v = v; txt.textContent = v ? `n ${Math.round(v[0])}  ${numQ(v[1])} → ${numQ(v[2])}` : "·"; };
}
// Each unit's display, from status.probe (32 of the stream's values in and out at the strip, and |out| / |in|)
// and status.activity. A view is built once per strip and returns update(probe, activity); null while stopped.
const svgEl = (w, hgt, inner = "", fit = "none") => `<svg viewBox="0 0 ${w} ${hgt}" preserveAspectRatio="${fit}" aria-hidden="true">${inner}</svg>`;
const viewBox = (st, cls, tip, html) => st.appendChild(h(`<div class="uview ${cls}" title="${esc(tip)}">${html}</div>`));
const dbOf = (g) => 20 * Math.log10(Math.max(g, 1e-6));
function numberRows(st, tip, pick, n = 5) {
  const el = viewBox(st, "sq", tip, `${"<div><span>·</span><b>·</b></div>".repeat(n)}`);
  const rows = [...el.children].map((r) => [r.querySelector("span"), r.querySelector("b"), r]);
  let n0 = 0;
  return (p) => { if (!p || n0++ % 2) return; pick(p).forEach(([a, b], j) => { if (!rows[j]) return; rows[j][0].textContent = numQ(a); rows[j][1].textContent = numQ(b); rows[j][2].classList.toggle("hit", Math.abs(b) < Math.abs(a) - 1e-4); }); };
}
function grLeds(st, tip, bipolar) {
  const n = bipolar ? 9 : 8;
  const el = viewBox(st, "sgr", tip, `<div class="leds">${"<i></i>".repeat(n)}</div><b>·</b>`);
  const cells = [...el.querySelectorAll("i")], txt = el.querySelector("b");
  let sm = 0;                                                     // held like a meter: quick to rise, about 0.6 s to fall
  return (p) => {
    const raw = p ? dbOf(p[2][0]) : 0;
    sm = Math.abs(raw) > Math.abs(sm) ? sm + (raw - sm) * 0.6 : sm + (raw - sm) * 0.2;
    const d = sm;
    txt.textContent = p ? `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(d).toFixed(1)} dB` : "·";
    cells.forEach((c, j) => {
      if (!bipolar) { c.classList.toggle("on", p && -d >= 1.5 * (j + 1)); return; }
      const mid = 4, step = 1.5;
      c.classList.toggle("on", !!p && (j < mid ? d <= -step * (mid - j) : j > mid ? d >= step * (j - mid) : true));
    });
  };
}
const UNIT_VIEW = {
  erosion: (c, st) => numberRows(st, "Five of the stream's 1,024 values at this layer going in, and what the quantiser makes of them, this frame", (p) => p[0].slice(0, 5).map((a, j) => [a, p[1][j]])),
  limiter: (c, st) => numberRows(st, "The five largest of 32 of the stream's values going in, and what the clamp lets out; the rows it held back are marked", (p) => p[0].map((a, j) => [a, p[1][j]]).sort((x, y) => Math.abs(y[0]) - Math.abs(x[0])).slice(0, 5)),
  compressor: (c, st) => grLeds(st, "How much it shrinks the stream's size this frame: an LED for each 1.5 dB", false),
  multiband: (c, st) => grLeds(st, "How much it shrinks the stream's size this frame: an LED for each 1.5 dB", false),
  eq: (c, st) => grLeds(st, "The stream's size after the bands against before: cut to the left, boost to the right, 1.5 dB an LED", true),
  gate: (c, st) => {
    const el = viewBox(st, "spx", "32 of the stream's values as pixels, lit by their size after the unit; the ones it set to zero are dark with an outline", `<div class="px">${"<i></i>".repeat(32)}</div><b>·</b>`);
    const px = [...el.querySelectorAll("i")], txt = el.querySelector("b");
    let n0 = 0;
    return (p) => {
      if (!p || n0++ % 2) return;
      const m = Math.max(1e-6, ...p[0].map(Math.abs));
      let kept = 0;
      px.forEach((x, j) => { const o = p[1][j], zero = Math.abs(o) < 1e-6 && Math.abs(p[0][j]) > 1e-6; kept += zero ? 0 : 1; x.classList.toggle("zero", zero); x.style.opacity = zero ? "" : String(0.15 + 0.85 * Math.min(1, Math.abs(o) / m)); });
      txt.textContent = `${kept} of 32 kept`;
    };
  },
  saturator: (c, st) => {
    const el = viewBox(st, "sxy", "32 of the stream's values: out (up) against in (across), over the last ten frames; the bend is the squash", svgEl(100, 60, `<line class="ax" x1="50" y1="0" x2="50" y2="60"/><line class="ax" x1="0" y1="30" x2="100" y2="30"/><line class="id" x1="20" y1="60" x2="80" y2="0"/><g class="pts"></g>`));
    const g = el.querySelector(".pts"), hist = [];
    return (p) => {
      if (!p) return;
      hist.push(p); if (hist.length > 10) hist.shift();
      const m = Math.max(1e-6, ...hist.flatMap((q) => q[0].map(Math.abs)));
      g.innerHTML = hist.map((q, t) => q[0].map((a, j) => `<circle cx="${(50 + 50 * a / m).toFixed(1)}" cy="${(30 - 30 * q[1][j] / m).toFixed(1)}" r="1.4" opacity="${((t + 1) / hist.length).toFixed(2)}"/>`).join("")).join("");
    };
  },
  reverb: (c, st) => {
    const el = viewBox(st, "str", "One of the stream's values over the last few seconds: going in (grey) and after the average (amber)", svgEl(100, 40, `<polyline class="tin"/><polyline class="tout"/>`));
    const pin = el.querySelector(".tin"), pout = el.querySelector(".tout"), hin = [], hout = [];
    return (p) => {
      if (!p) return;
      hin.push(p[0][3]); hout.push(p[1][3]); if (hin.length > 48) { hin.shift(); hout.shift(); }
      const m = Math.max(1e-6, ...hin.map(Math.abs), ...hout.map(Math.abs));
      const pts = (a) => a.map((v, j) => `${(j * 100 / 47).toFixed(1)},${(20 - 18 * v / m).toFixed(1)}`).join(" ");
      pin.setAttribute("points", pts(hin)); pout.setAttribute("points", pts(hout));
    };
  },
  beatrepeat: (c, st) => {
    const el = viewBox(st, "sstep", "Lights on each reading where the unit is repeating frames instead of passing the stream through", `<div class="leds">${"<i></i>".repeat(16)}</div>`);
    const cells = [...el.querySelectorAll("i")], hist = [];
    return (p, a) => { hist.push(a != null && a > 0.02); if (hist.length > 16) hist.shift(); cells.forEach((x, j) => x.classList.toggle("on", !!hist[hist.length - 16 + j])); };
  },
  delay: (c, st) => {
    const el = viewBox(st, "stape", "The last 32 frames, newest on the left: the frames it reads back (Time, then each pass of Feedback) light as it acts", `<div class="leds">${"<i></i>".repeat(32)}</div><b>·</b>`);
    const cells = [...el.querySelectorAll("i")], txt = el.querySelector("b");
    return (p, a) => {
      const t = Math.max(1, Math.round(+c.params.time || 1)), fb = +c.params.feedback || 0, lv = a == null ? 0 : actLevel(a);
      cells.forEach((x, j) => { const k = (j + 1) / t, tap = Number.isInteger(k); x.style.opacity = tap ? String(0.15 + 0.85 * lv * Math.pow(fb, k - 1)) : ""; x.classList.toggle("tap", tap); });
      txt.textContent = `${t} frames · ${t * 40} ms`;
    };
  },
  shifter: (c, st) => {
    const el = viewBox(st, "sdial", "The turn in the plane of the two directions: the arc is the angle, and a point runs along it while the unit acts", svgEl(60, 60, `<circle class="ring" cx="30" cy="30" r="22"/><line class="ax" x1="30" y1="30" x2="52" y2="30"/><path class="arc"/><circle class="run" r="2.4"/>`, "xMidYMid meet"));
    const arc = el.querySelector(".arc"), run = el.querySelector(".run");
    let ph = 0, t0 = performance.now(), lv = 0;
    const tick = (now) => {
      if (!el.isConnected) return;
      const dt = Math.min(0.1, (now - t0) / 1000); t0 = now;
      const ang = (+c.params.angle || 0) * Math.PI / 180, end = [30 + 22 * Math.cos(-ang), 30 + 22 * Math.sin(-ang)];
      arc.setAttribute("d", `M52 30 A22 22 0 ${Math.abs(ang) > Math.PI ? 1 : 0} ${ang > 0 ? 0 : 1} ${end[0].toFixed(1)} ${end[1].toFixed(1)}`);
      ph = STILL ? 1 : (ph + dt * (0.2 + 1.2 * lv)) % 1;
      const a = -ang * ph; run.setAttribute("cx", (30 + 22 * Math.cos(a)).toFixed(1)); run.setAttribute("cy", (30 + 22 * Math.sin(a)).toFixed(1)); run.style.opacity = String(0.2 + 0.8 * lv);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return (p, a) => { lv = a == null ? 0 : actLevel(a); };
  },
};
const shortWord = (w) => (String(w).length > 7 ? String(w).slice(0, 6) + "." : String(w));
const numQ = (v) => (v < 0 ? "−" : "+") + Math.abs(v).toFixed(3);
// The Signal path panel: the stream through the model's layers (Steer and each unit marked where it acts, lit by
// its reading), the codec, the model's sound, the Sources and the effects. A stage scrolls to its panel when clicked.
const FLOW = { el: null, key: null };
function flowInit(N = 12, codec = "SpectroStream") {
  const host = $("#flow");
  if (!host) return;
  const dots = (path, n, dur, cls) => Array.from({ length: n }, (_, j) => `<circle class="${cls}" r="2"><animateMotion dur="${dur}s" repeatCount="indefinite" begin="${(-j * dur / n).toFixed(2)}s"><mpath href="#${path}"/></animateMotion></circle>`).join("");
  const X0 = 24, MW = 352;                                       // the model's box: a column per layer
  const cols = Array.from({ length: N + 1 }, (_, L) => `<line class="fcol" x1="${X0 + L * MW / N}" y1="24" x2="${X0 + L * MW / N}" y2="152"/>`).join("");
  FLOW.n = N; FLOW.codec = codec; FLOW.key = null;
  host.innerHTML = `<svg viewBox="0 0 400 292" aria-label="The signal path, live">
    <path id="fp1" class="fpath v" d="M2 88 H392 V180 H44 V208"/><path id="fp2" class="fpath a" d="M80 238 H396"/>
    <g class="fdots">${dots("fp1", 9, 6, "dv")}${dots("fp2", 7, 2.2, "da")}</g>
    <text class="fcap" id="fl-cap1" x="200" y="169">Model stream</text>
    <text class="fcap" id="fl-cap2" x="200" y="285">its sound</text>
    <g class="fnode fgo" data-go="#pn-engine"><title>From the Engine, beside this panel</title><path class="farr" d="M12 84 L18 88 L12 92Z"/></g><path class="farr" d="M40 196 L44 202 L48 196Z"/>
    <path class="farr" d="M96 234 L102 238 L96 242Z"/><path class="farr" d="M204 234 L210 238 L204 242Z"/><path class="farr" d="M290 234 L296 238 L290 242Z"/>
    <g class="fnode" data-go="#pn-bend"><rect x="${X0}" y="24" width="${MW}" height="128" rx="5"/>${cols}<text class="fh" x="200" y="19">MODEL ${N} LAYERS - STEER${codec === "SpectroStream" ? " + MODEL UNITS" : ""}</text><rect id="fl-sweep" class="fsweep" x="${X0}" y="25" width="10" height="126"/><g id="fl-units"></g></g>
    <g class="fnode"><rect x="8" y="208" width="72" height="60" rx="5"/><text class="fh" x="44" y="232">CODEC</text><text class="fv" x="44" y="248">${codec}</text></g>
    <g class="fnode" data-go="#pn-engine"><rect x="108" y="208" width="92" height="60" rx="5"/><text class="fh" x="154" y="222">MODEL SOUND</text><polyline id="fl-wave" class="fwave"/></g>
    <g class="fnode" data-go="#pn-ins"><rect x="214" y="208" width="72" height="60" rx="5"/><text class="fh" x="250" y="222">${ROWLABEL.toUpperCase()}</text><g id="fl-ins"></g><text class="fv" id="fl-insn" x="250" y="256">·</text></g>
    <g class="fnode" data-go="#pn-fx"><rect x="300" y="208" width="84" height="60" rx="5"/><text class="fh" x="342" y="222">EFFECTS</text><g id="fl-fx"></g><text class="fv" id="fl-fxn" x="342" y="256">·</text></g>
    <g class="fnode fgo" data-go="#pn-out"><title>On to the Output section, beside this panel</title><path class="farr" d="M390 234 L396 238 L390 242Z"/></g>
  </svg>`;
  host.querySelectorAll(".fnode[data-go]").forEach((g) => g.addEventListener("click", () => $(g.dataset.go)?.scrollIntoView({ behavior: "smooth", block: "center" })));
  FLOW.el = host;
  // a frame's pass through the layers, slowed to 1.6 s: each unit's dots flash as it passes, by the unit's
  // reading; Steer's by the size of its doses
  const sweep = host.querySelector("#fl-sweep"), t0 = performance.now();
  const tick = (now) => {
    if (!host.isConnected) return;
    const live = FLOW.live && !STILL, x = X0 + ((now - t0) / 1600 % 1) * MW;
    sweep.style.opacity = live ? "1" : "0";
    sweep.setAttribute("x", (x - 5).toFixed(1));
    host.querySelectorAll(".fu").forEach((g) => {
      const lv = live ? +g.dataset.lv || 0 : 0;
      const pulse = live && g.classList.contains("hi") ? lv * (0.5 + 0.5 * Math.sin((now - t0) / 1400 * 2 * Math.PI)) : 0;
      g.querySelectorAll("circle").forEach((c) => { const f = Math.exp(-((((+c.getAttribute("cx")) - x) / 9) ** 2)) * lv; c.style.opacity = String(0.3 + 0.5 * lv + 0.2 * Math.max(f, pulse)); c.setAttribute("r", (3.2 + 2.6 * f + 1.6 * pulse).toFixed(2)); });
    });
    const cells = host.querySelectorAll("#fl-fx rect.on"), n = cells.length;   // the sound passing through the effects in turn
    cells.forEach((c, j) => { const w = 0.5 + 0.5 * Math.sin(2 * Math.PI * ((now - t0) / 1400 - j / Math.max(1, n))); c.style.opacity = String(live ? 0.7 + 0.3 * FLOW.lvl * w : 0.7); });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
// a lane's name, right-aligned at the lane's end on a dark backing drawn over the dots, so they cannot hide it
const laneTag = (x, y, t) => { const w = String(t).length * 4.6 + 6; return `<g class="flane"><rect x="${(x - w).toFixed(1)}" y="${(y - 5.5).toFixed(1)}" width="${w.toFixed(1)}" height="10" rx="2"/><text x="${(x - 3).toFixed(1)}" y="${(y + 2.5).toFixed(1)}">${esc(t)}</text></g>`; };
// A card under the pointer, or selected by a click on it, lights its lane in the Signal path and dims the others
function flowHi(k = FLOW.hover ?? FLOW.sel) {
  const g = FLOW.el?.querySelectorAll(".fu") || [];
  g.forEach((x) => { x.classList.toggle("hi", k != null && x.dataset.k === String(k)); x.classList.toggle("dim", k != null && x.dataset.k !== String(k)); });
  document.querySelectorAll(".strip[data-flow]").forEach((x) => x.classList.toggle("flowsel", FLOW.sel != null && x.dataset.flow === String(FLOW.sel)));
}
function flowLink(el, k) {
  el.dataset.flow = String(k);
  el.addEventListener("mouseenter", () => { FLOW.hover = k; flowHi(); });
  el.addEventListener("mouseleave", () => { FLOW.hover = null; flowHi(); });
  el.addEventListener("click", (e) => {
    if (e.target.closest("button, input, select, .knob, canvas, label, .sseg")) return;   // only a click on the card itself selects it
    FLOW.sel = FLOW.sel === k ? null : k; flowHi();
  });
}
// ---------------------------------------------------------------- the Vector meter (the Signal path panel's Meter switch)
// The engine reads the view the panel shows (layerview.py) once a frame while a take plays; Path reads
// nothing. The page keeps the last 5 s and plays each poll's frames out at 40 ms.
const LV = { mode: "path", view: "depth", layer: 6, sub: "stream", block: 5, dmode: "size",
  hist: [], queue: [], last: -1, meta: null, cloud: null, arrows: null, peak: null, bmax: 0.5, amax: 0.3, sent: null, tNext: 0, dirty: true, s: null };
const LV_COL = { brightness: "#e0a43a", pulse: "#6aa8f0" }, LV_MORE = ["#7fd18a", "#c78be0", "#e07a6a", "#9fb4c8"];
const lvCol = (k, i) => LV_COL[k] || LV_MORE[i % LV_MORE.length];
try { Object.assign(LV, JSON.parse(localStorage.getItem("aa-lview") || "{}"), { hist: [], queue: [], last: -1 }); } catch (e) { /* private window */ }
function lvSave() { try { localStorage.setItem("aa-lview", JSON.stringify({ mode: LV.mode, view: LV.view, layer: LV.layer, sub: LV.sub, block: LV.block, dmode: LV.dmode })); } catch (e) { /* private window */ } }
async function lvSend() {
  const body = { view: LV.mode === "layers" ? LV.view : null, layer: LV.layer, sub: LV.sub, block: LV.block, mode: LV.dmode };
  LV.sent = "pending";
  try { const m = await api("/api/layerview", body); LV.meta = m; if (m.cloud) { LV.cloud = m.cloud; LV.arrows = m.arrows; } LV.sent = JSON.stringify(body); lvShow(); }
  catch (e) { LV.sent = null; LV.failed = Date.now(); }
}
function lvClear() { LV.hist = []; LV.queue = []; LV.last = -1; LV.peak = null; LV.dirty = true; }
function lvSet(ch) {
  const reset = ["mode", "view", "layer", "sub", "block"].some((k) => k in ch && ch[k] !== LV[k]);
  Object.assign(LV, ch);
  if (reset) { lvClear(); if ("view" in ch || "layer" in ch) LV.cloud = LV.arrows = null; }
  lvSave(); lvShow(); lvSend();
}
function lvShow() {
  const on = LV.mode === "layers";
  document.querySelectorAll(".lvmode button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lvm === LV.mode)));
  $("#flow").hidden = on; $("#lview").hidden = !on; $("#lvsel").hidden = !on; $("#lvsel").value = LV.view;
  $("#flowtitle").textContent = on ? "Vector meter" : "Signal path";
  const seg = (k, opts) => `<div class="scopemode" role="group">${opts.map(([v, t]) => `<button data-k="${k}" data-v="${v}" aria-pressed="${LV[k] === v}">${t}</button>`).join("")}</div>`;
  const step = (k, lo, hi, label) => `${label} <button class="lvstep" data-k="${k}" data-d="-1" aria-label="Down">‹</button><span class="lvn">${LV[k]}</span><button class="lvstep" data-k="${k}" data-d="1" aria-label="Up" data-lo="${lo}" data-hi="${hi}">›</button>`;
  const dirs = (LV.meta?.directions || ["brightness", "pulse"]).map((k, i) => `<span class="lvkey" style="color:${lvCol(k, i)}">${esc(k)}</span>`).join("");
  const sub = {
    depth: [`Layers 0–12 · last 5 s`, seg("dmode", [["size", "Size"], ["motion", "Motion"]]),
      LV.dmode === "size" ? "how far the stream is from its usual at each layer" : "how far the stream turned since the last frame"],
    orbit: [step("layer", 0, 12, "Layer"), "", "grey: the stream's usual range · line: the last 5 s"],
    directions: ["Through the layers", dirs, "each direction in the stream · 0.1 ≈ a push of 0.1"],
    blocks: ["What each block adds", `<span class="lvkey" style="color:#6aa8f0">Attention</span><span class="lvkey" style="color:#7fd18a">MLP</span>`, "each part's output against the stream going in · peak hold"],
    neurons: [LV.sub === "stream" ? step("layer", 0, 12, "Layer") + " · 1,024" : step("block", 0, 11, "Block") + " · MLP units", seg("sub", [["stream", "Stream"], ["mlp", "MLP units"]]),
      LV.sub === "stream" ? "blue below its usual · amber above" : "each unit against its own last 2 s · ringed: the Neuron card's"],
    heads: [`Attention heads${LV.meta?.heads ? " · " + LV.meta.heads + " a block" : ""}`, "", "each head's output against its block's mean"],
  }[LV.view];
  $("#lvsub").innerHTML = `<span>${sub[0]}</span><div class="r">${sub[1]}</div>`;
  $("#lvcv").title = sub[2];                                    // what the picture shows, on hover
  LV.dirty = true;
}
document.querySelectorAll(".lvmode button").forEach((b) => b.addEventListener("click", () => lvSet({ mode: b.dataset.lvm })));
$("#lvsel").addEventListener("change", (e) => lvSet({ view: e.target.value }));
$("#lvsub").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.classList.contains("lvstep")) {
    const k = b.dataset.k, hi = k === "block" ? 11 : 12;
    lvSet({ [k]: Math.max(0, Math.min(hi, LV[k] + +b.dataset.d)) });
  } else if (b.dataset.k) lvSet({ [b.dataset.k]: b.dataset.v });
});
// each status: the engine's frames for this view, queued to play out; the view sent again if the engine lost it
function lvStatus(s) {
  LV.s = s;
  const p = s.layerview, want = LV.mode === "layers" ? LV.view : null;
  // sent at the first ready status, and again if the engine lost the view (a restart); another window may show another view
  if (s.state === "ready" && LV.sent !== "pending" && Date.now() - (LV.failed || 0) > 5000 && (LV.sent === null || (!p && want && Date.now() - (LV.at || 0) > 5000))) { LV.at = Date.now(); lvSend(); }
  const same = p && p.view === LV.view && (LV.view !== "orbit" || p.layer === LV.layer)          // the frames are this view's
    && (LV.view !== "neurons" || (p.sub === LV.sub && (LV.sub === "stream" ? p.layer === LV.layer : p.block === LV.block)));
  if (!same) return;
  if (p.heads && LV.meta && LV.meta.heads !== p.heads) { LV.meta.heads = p.heads; lvShow(); }
  if (LV.meta && !LV.meta.directions) LV.meta.directions = p.directions;
  for (const f of p.frames || []) if (f.frame > LV.last) { LV.queue.push(f); LV.last = f.frame; }
  if (f0(p.frames) < LV.last - 400) lvClear();          // a new take: frames start again from 0
}
const f0 = (fr) => (fr && fr.length ? fr[fr.length - 1].frame : Infinity);
function lvUnpack(b64) { const s = atob(b64), z = new Float32Array(s.length); for (let i = 0; i < s.length; i++) z[i] = (s.charCodeAt(i) - 128) / 127 * 4; return z; }
function lvHeat(v) {
  const st = [[23, 26, 33], [28, 70, 96], [46, 140, 150], [224, 164, 58], [255, 236, 190]];
  v = Math.max(0, Math.min(1, v)) * (st.length - 1); const i = Math.min(st.length - 2, Math.floor(v)), f = v - i;
  return `rgb(${st[i].map((a, k) => Math.round(a + (st[i + 1][k] - a) * f))})`;
}
// the units' places: Steer's layer and each unit's layers or blocks (as layers: block b writes layer b + 1)
function lvMarks() {
  const s = LV.s || {}, out = [];
  (s.chain_report || []).filter((r) => !r.error).forEach((r) => (r.at || []).forEach((a) => { const b = /^block (\d+)$/.exec(String(a)); out.push(b ? +b[1] + 1 : +a); }));
  return { steer: s.model?.steer_layer ?? 6, units: [...new Set(out.filter((x) => Number.isFinite(x)))] };
}
function lvNeuronCard(block) {
  const out = new Set();
  for (const l of LV.s?.chain || []) { const m = /^\s*neuron\b.*\bblock=(\d+)\b.*\bn=([\d,]+)/.exec(l); if (m && +m[1] === block) m[2].split(",").forEach((n) => out.add(+n)); }
  return out;
}
function lvDraw() {
  const cv = $("#lvcv"), box = cv.parentElement, dpr = devicePixelRatio || 1;
  const W = Math.max(10, box.clientWidth), H = Math.max(10, box.clientHeight);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const M = "#7d8290", LN = "#2c313c", A = "#e0a43a", B = "#6aa8f0", G = "#7fd18a";
  const txt = (t, x, y, c = M, al = "left") => { g.fillStyle = c; g.font = "8.5px ui-monospace, Menlo, monospace"; g.textAlign = al; g.fillText(t, x, y); };
  const hs = LV.hist, last = hs[hs.length - 1], mk = lvMarks(), N = LV.meta?.n_layers || 12;
  const live = !!LV.s?.playing;
  if (!last) { txt(live ? "reading…" : "press ▶ to read the layers", W / 2, H / 2, M, "center"); return; }
  g.globalAlpha = live ? 1 : 0.55;
  const view = LV.view;
  if (view === "depth") {
    const x0 = 26, y0 = 2, w = W - x0 - 4, h = H - 16, rh = h / (N + 1), T = 125, cw = w / T, key = LV.dmode;
    hs.slice(-T).forEach((f, j, arr) => { const x = x0 + (T - arr.length + j) * cw, row = f[key] || []; row.forEach((v, l) => { g.fillStyle = key === "size" ? lvHeat((v - 0.7) / 1.0) : lvHeat(Math.sqrt(Math.max(0, v) / 0.7)); g.fillRect(x, y0 + (N - l) * rh, cw + 0.6, rh - 1); }); });
    for (let l = 0; l <= N; l += 3) txt(String(l), x0 - 5, y0 + (N - l) * rh + rh * 0.75, M, "right");
    const dot = (l, c, r) => { g.fillStyle = c; g.beginPath(); g.arc(x0 - 19, y0 + (N - l) * rh + rh / 2, r, 0, 7); g.fill(); };
    mk.units.forEach((l) => dot(l, "#c9cdd4", 2.2)); dot(mk.steer, A, 3);
    g.strokeStyle = A; g.lineWidth = 1; g.strokeRect(x0 - 0.5, y0 + (N - mk.steer) * rh - 0.5, w + 1, rh);
    txt("−5 s", x0, H - 3); txt("now", x0 + w, H - 3, M, "right"); txt("● Steer  ● units", x0 + w / 2, H - 3, M, "center");
  } else if (view === "orbit") {
    const cx = W / 2, cy = H / 2, s = Math.min(W, H) / 2 / 2.6;
    g.strokeStyle = LN; g.lineWidth = 1; g.beginPath(); g.moveTo(cx, 4); g.lineTo(cx, H - 4); g.moveTo(8, cy); g.lineTo(W - 8, cy); g.stroke();
    g.beginPath(); g.arc(cx, cy, 2 * s, 0, 7); g.stroke();
    g.fillStyle = "rgba(138,144,156,.28)"; for (const [a, b] of LV.cloud || []) g.fillRect(cx + a * s - .8, cy - b * s - .8, 1.6, 1.6);
    Object.entries(LV.arrows || {}).forEach(([k, v], i) => {
      const n = Math.hypot(v[0], v[1]) || 1, L = 2 * s * Math.min(1, n * 1.2), x = cx + v[0] / n * L, y = cy - v[1] / n * L, c = lvCol(k, i), a = Math.atan2(y - cy, x - cx);
      g.strokeStyle = c; g.fillStyle = c; g.lineWidth = 1.5; g.beginPath(); g.moveTo(cx, cy); g.lineTo(x, y); g.stroke();
      g.beginPath(); g.moveTo(x, y); g.lineTo(x - 6 * Math.cos(a - .4), y - 6 * Math.sin(a - .4)); g.lineTo(x - 6 * Math.cos(a + .4), y - 6 * Math.sin(a + .4)); g.fill();
      txt(k, x + 4 * Math.cos(a), y + 4 * Math.sin(a) + 3, c, Math.cos(a) < 0 ? "right" : "left");
    });
    const tr = hs.filter((f) => f.xy).map((f) => f.xy), P = (p) => [cx + Math.max(-3, Math.min(3, p[0])) * s, cy - Math.max(-3, Math.min(3, p[1])) * s];
    for (let i = 1; i < tr.length; i++) { const [a, b] = P(tr[i - 1]), [c, d] = P(tr[i]); g.strokeStyle = `rgba(57,135,229,${0.1 + 0.9 * i / tr.length})`; g.lineWidth = 1.3; g.beginPath(); g.moveTo(a, b); g.lineTo(c, d); g.stroke(); }
    if (tr.length) { const [a, b] = P(tr[tr.length - 1]); g.fillStyle = "#fff"; g.beginPath(); g.arc(a, b, 3, 0, 7); g.fill(); }
  } else if (view === "directions") {
    const x0 = 30, x1 = W - 6, y0 = 6, y1 = H - 14, X = (l) => x0 + l * (x1 - x0) / N;
    const al = hs.filter((f) => f.along), names = Object.keys(last.along || {});
    const now = Math.max(0.15, ...al.slice(-25).flatMap((f) => Object.values(f.along).flat().map(Math.abs)));
    LV.amax = Math.max(now, LV.amax * 0.995); const mx = LV.amax, Y = (v) => (y0 + y1) / 2 - v / mx * (y1 - y0) / 2;
    g.strokeStyle = LN; g.lineWidth = 1; for (let l = 0; l <= N; l++) { g.beginPath(); g.moveTo(X(l), y0); g.lineTo(X(l), y1); g.stroke(); }
    g.strokeStyle = "#3a404c"; g.beginPath(); g.moveTo(x0, Y(0)); g.lineTo(x1, Y(0)); g.stroke();
    g.strokeStyle = A; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(mk.steer), y0); g.lineTo(X(mk.steer), y1); g.stroke(); g.setLineDash([]); txt("Steer", X(mk.steer) + 3, y0 + 8, A);
    names.forEach((k, i) => { const c = lvCol(k, i); al.forEach((f, t) => { const isLast = t === al.length - 1; if (t % 3 && !isLast) return; g.strokeStyle = isLast ? c : c + "24"; g.lineWidth = isLast ? 2 : 1; g.beginPath(); f.along[k].forEach((v, l) => l ? g.lineTo(X(l), Y(v)) : g.moveTo(X(l), Y(v))); g.stroke(); }); });
    for (let l = 0; l <= N; l += 2) txt(String(l), X(l), H - 3, M, "center");
    txt("+" + mx.toFixed(2), x0 - 3, y0 + 6, M, "right"); txt("0", x0 - 3, Y(0) + 3, M, "right"); txt("−" + mx.toFixed(2), x0 - 3, y1, M, "right");
    mk.units.forEach((l) => { g.fillStyle = "#c9cdd4"; g.beginPath(); g.arc(X(l), y1 + 1, 2, 0, 7); g.fill(); });
  } else if (view === "blocks") {
    const fr = last.attn ? last : hs.findLast((f) => f.attn); if (!fr) return;
    const top = Math.max(0.05, ...fr.attn, ...fr.mlp); LV.bmax = Math.max(top * 1.15, LV.bmax * 0.997);
    if (!LV.peak) LV.peak = { attn: fr.attn.slice(), mlp: fr.mlp.slice() };
    const x0 = 28, y0 = 6, y1 = H - 16, bw = (W - x0 - 4) / N, sc = (v) => Math.min(1, v / LV.bmax) * (y1 - y0);
    for (let k = 0; k <= 4; k++) { const y = y1 - k * (y1 - y0) / 4; g.strokeStyle = LN; g.beginPath(); g.moveTo(x0, y); g.lineTo(W - 4, y); g.stroke(); }
    txt("×" + LV.bmax.toFixed(2), x0 - 3, y0 + 6, M, "right"); txt("0", x0 - 3, y1, M, "right");
    const steerBlock = mk.steer - 1, ub = new Set(mk.units.map((l) => l - 1));
    for (let b = 0; b < N; b++) {
      const x = x0 + b * bw + 2, w = (bw - 6) / 2;
      [["attn", B], ["mlp", G]].forEach(([k, c], j) => {
        const v = fr[k][b] || 0, xx = x + j * (w + 2), h = sc(v);
        LV.peak[k][b] = Math.max(v, (LV.peak[k][b] || 0) * 0.985);
        for (let s2 = 0; s2 < h; s2 += 3) { g.fillStyle = c; g.globalAlpha = (live ? 1 : .55) * (.35 + .65 * s2 / (y1 - y0)); g.fillRect(xx, y1 - s2 - 2, w, 2); }
        g.globalAlpha = live ? 1 : .55; g.fillStyle = "#e8eaee"; g.fillRect(xx, y1 - sc(LV.peak[k][b]) - 1, w, 1.5);
      });
      txt(String(b), x + bw / 2 - 3, H - 5, b === steerBlock ? A : M, "center");
      if (ub.has(b) || b === steerBlock) { g.fillStyle = b === steerBlock ? A : "#c9cdd4"; g.beginPath(); g.arc(x + bw / 2 - 3, H - 1.5, 1.6, 0, 7); g.fill(); }
    }
  } else if (view === "neurons") {
    const z = last.z ? lvUnpack(last.z) : null; if (!z) return;
    const n = Math.round(Math.sqrt(z.length)), cs = Math.max(1, Math.floor(Math.min(W - 4, H - 4) / n)), x0 = (W - cs * n) / 2, y0 = (H - cs * n) / 2, gap = cs > 3 ? 1 : 0;
    for (let i = 0; i < z.length; i++) { const v = z[i], a = Math.min(1, Math.abs(v) / 3), r = i % n, c = Math.floor(i / n); g.fillStyle = v >= 0 ? `rgba(224,164,58,${.08 + .92 * a})` : `rgba(57,135,229,${.08 + .92 * a})`; g.fillRect(x0 + c * cs, y0 + r * cs, cs - gap, cs - gap); }
    if (LV.sub === "mlp") { g.strokeStyle = "#fff"; g.lineWidth = 1; for (const i of lvNeuronCard(LV.block)) if (i < z.length) { const r = i % n, c = Math.floor(i / n); g.strokeRect(x0 + c * cs - 1.5, y0 + r * cs - 1.5, cs + 2, cs + 2); } }
  } else if (view === "heads") {
    const rows = last.heads; if (!rows) return;
    const nh = Math.max(1, ...rows.map((r) => r.length)), x0 = 22, y0 = 2, cw = (W - x0 - 4) / nh, ch = (H - 14) / N;
    rows.forEach((r, b) => r.forEach((v, h) => { g.fillStyle = lvHeat(v / 2.5); g.fillRect(x0 + h * cw, y0 + b * ch, cw - 1.5, ch - 1.5); }));
    for (let b = 0; b < N; b += 2) txt(String(b), x0 - 4, y0 + b * ch + ch * .75, M, "right");
    for (let h = 0; h < nh; h += 4) txt(String(h), x0 + h * cw + cw / 2, H - 3, M, "center");
    txt("head", W - 4, H - 3, M, "right");
  }
  g.globalAlpha = 1;
}
(function lvTick(now) {
  if (LV.mode === "layers") {
    if (LV.queue.length > 12) LV.queue.splice(0, LV.queue.length - 4);       // behind by more than half a second: catch up
    if (!LV.tNext || now - LV.tNext > 200) LV.tNext = now;
    while (LV.queue.length && now >= LV.tNext) { LV.hist.push(LV.queue.shift()); if (LV.hist.length > 125) LV.hist.shift(); LV.tNext += 40; LV.dirty = true; }
    if (STILL && LV.queue.length) { LV.hist.push(...LV.queue.splice(0)); LV.hist.splice(0, Math.max(0, LV.hist.length - 125)); LV.dirty = true; }
    if (LV.dirty && !$("#lview").hidden) { LV.dirty = false; lvDraw(); }
  }
  requestAnimationFrame(lvTick);
})(performance.now());
new ResizeObserver(() => { LV.dirty = true; }).observe($("#lview"));
lvShow();

function drawFlow(s) {
  const N = s.model?.n_layers || 12, codec = s.model?.codec || "SpectroStream";
  if (!FLOW.el || FLOW.n !== N || FLOW.codec !== codec) flowInit(N, codec);   // the engine's own shape
  const md = s.model || {}, fps = s.frame_ms ? Math.round(1000 / s.frame_ms) : 25;
  FLOW.el.querySelector("#fl-cap1").textContent = `Model stream: ${(md.d_model || 1024).toLocaleString("en-GB")} numbers/frame, ${fps} fps`;
  FLOW.el.querySelector("#fl-cap2").textContent = `its sound: ${Math.round((md.sample_rate || 48000) / 1000)} kHz ${(md.channels || 2) > 1 ? "stereo" : "mono"}`;
  const host = FLOW.el;
  if (!host || !s) return;
  const svg = host.querySelector("svg"), playing = !!s.playing;
  if (playing && !STILL) svg.unpauseAnimations(); else svg.pauseAnimations();
  host.classList.toggle("live", playing);
  // a lane each for Steer (at its layer, SL) and the units
  const W = 352 / N, xL = (L) => 24 + L * W, xB = (b) => 24 + (b + 0.5) * W, SL = s.model?.steer_layer ?? 6;
  const rep = (s.chain_report || []).filter((r) => !r.error), key = JSON.stringify(rep.map((r) => [r.title, r.at])) + s.steer_on + s.layers_on + SL + N;

  if (key !== FLOW.key) {
    FLOW.key = key;
    const n = rep.length + 1, lane = (k) => 28 + (k + 0.5) * 120 / n;
    host.querySelector("#fl-units").innerHTML = `<g class="fu fs ${s.steer_on === false ? "off" : ""}" data-k="steer"><title>Steer: layer ${SL}</title><circle cx="${xL(SL).toFixed(1)}" cy="${lane(0).toFixed(1)}" r="3.2"/>${laneTag(xL(N) - 2, lane(0), "Steer")}</g>`
      + rep.map((r, k) => `<g class="fu ${s.layers_on === false ? "off" : ""}" data-k="${k + 1}"><title>${esc(r.title)}: ${esc((r.at || []).join(", "))}</title>${(r.at || []).map((a) => { const b = /^block (\d+)$/.exec(String(a)); return `<circle cx="${(b ? xB(+b[1]) : xL(+a)).toFixed(1)}" cy="${lane(k + 1).toFixed(1)}" r="3.2"/>`; }).join("")}${laneTag(xL(N) - 2, lane(k + 1), r.short || r.title)}</g>`).join("");
  }
  flowHi();                                                       // reapplied after the lanes are redrawn
  const act = playing ? s.activity || {} : {};
  FLOW.live = playing;
  host.querySelectorAll(".fu:not(.fs)").forEach((g) => { const v = act[g.dataset.k]; g.dataset.lv = v ? actLevel(v).toFixed(3) : "0"; });
  const d = Object.values(s.doses || {}).reduce((m, v) => Math.max(m, Math.abs(+v || 0)), 0);
  FLOW.dose = s.steer_on === false ? 0 : Math.min(1, d / 0.15);
  const st = host.querySelector(".fu.fs");
  if (st) st.dataset.lv = FLOW.dose.toFixed(3);
  // the model's sound and its effects
  const sc = playing && s.scope ? s.scope : [];
  const pts = []; for (let j = 0; j < sc.length; j += 4) pts.push(`${(114 + j * 80 / Math.max(1, sc.length - 1)).toFixed(1)},${(244 - Math.max(-1, Math.min(1, sc[j][1] * 4)) * 14).toFixed(1)}`);
  host.querySelector("#fl-wave").setAttribute("points", pts.join(" ") || "114,244 194,244");
  FLOW.lvl = playing && s.level > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(s.level) + 48) / 42)) : 0;
  for (const [key, onKey, x0, w] of [["fx", "fx_on", 306, 72], ["ins", "ins_on", 220, 60]]) {
    const fx = (s.master && s.master[key]) || [], fxOn = !(s.master && s.master[onKey] === false), m = Math.max(1, fx.length);
    host.querySelector(`#fl-${key}`).innerHTML = fx.map((x, j) => `<rect class="${x.on && fxOn ? "on" : ""}" x="${(x0 + j * w / m).toFixed(1)}" y="232" width="${Math.max(3, w / m - 2).toFixed(1)}" height="9" rx="1"><title>${esc(x.type)}</title></rect>`).join("");
    host.querySelector(`#fl-${key}n`).textContent = !fxOn ? "bypassed" : fx.length ? `${fx.filter((x) => x.on).length} of ${fx.length} on` : "none";
  }
}
function paintActivity(s) {
  const act = (s.playing && s.layers_on !== false && s.activity) || null;
  U.chain.filter((c) => c.on).forEach((c, k) => {
    c._hist = (c._hist || []).concat([act ? act[k + 1] || 0 : null]).slice(-ACT_N);
    paintAct(c);
    const p = act && s.probe && s.probe[k + 1];
    if (c._neu) c._neu.show(p ? [p[0][0], p[0][1], p[1][1]] : null);
    if (c._view) c._view(p || null, act ? act[k + 1] || 0 : null);
  });
}
function stripEl(c, k) {
  const u = U.units.find((x) => x.id === c.id);
  const nonKnob = u.params.filter((p) => p.kind === "toggle" && !p.hidden).length, knobs = 1 + u.params.filter((p) => p.kind !== "toggle" && p.kind !== "text" && !p.hidden).length;
  const wide = nonKnob >= 3 || knobs > 6 || WIDE_UNITS.has(c.id);           // menus and switches in two columns, or room for a display
  const st = h(`<div class="strip ${c.on ? "" : "off"} ${wide ? "wide" : ""}"><div class="sh">
    <button class="led" aria-pressed="${c.on}" title="On or bypassed"></button><span class="st" title="${esc((u.short !== u.title ? `${u.title}. ` : "") + u.what + (u.note ? "\n" + u.note : ""))}">${esc(u.short || u.title)}</span></div></div>`);
  c.fresh = false;
  const uid = (c.uid ??= ++U.uid);
  {
    const mb = h(`<button class="spre" title="Presets and settings for this card" aria-label="Card menu" aria-haspopup="menu">▾</button>`);
    const apply = (q) => { Object.assign(c.params, q.params); if (q.block !== undefined) c.layer = q.block; drawStrips(); sendChain(); };
    mb.addEventListener("click", () => menu(mb, [
      ...presetItems(u.presets, MY.units[c.id], apply, (q) => delMine("units", c.id, q), unitDefaults(u)),
      ...mineItems("units", c.id, () => ({ ...c.params }), () => c.layer),
      { head: "Card" },
      { label: "Snap-back", check: !U.noSnap.has(uid), sub: "Return the model to its pre-unit state immediately when the unit is switched off",
        title: "On: switching this unit off or removing it returns the model to the state it had when the unit went on, at the next frame. Off: the unit's sound lingers for a while, since the model reads back about 20 s of its own frames.",
        run: () => { U.noSnap.has(uid) ? U.noSnap.delete(uid) : U.noSnap.add(uid); } },
      { sep: true },
      { label: "Remove", danger: true, title: "Or select the card and press Delete", run: () => removeUnit(c) },
    ], "cardmenu"));
    st.querySelector(".st").after(mb);
  }
  selectable(st, c, () => removeUnit(c));
  st.appendChild(h(`<div class="serr"></div>`));
  if (c.error) { st.classList.add("bad"); st.querySelector(".serr").textContent = c.error; }
  st.querySelector(".led").addEventListener("click", () => { c.on = !c.on; drawStrips(); sendChain(); });
  st.querySelector(".st").title += "\nDrag to move it along the row: units at the same layer act in this order.";
  sortable(st, st.querySelector(".st"), $("#stripdesk"), k, (from, to) => { moved(U.chain, from, to); drawStrips(); sendChain(); });
  const opts = c.tk === "block" ? ["all", ...Array.from({ length: 12 }, (_, j) => String(j))] : Array.from({ length: 12 }, (_, j) => String(j + 1));
  const places = u.places, measured = (o) => (c.tk === "block" ? (o === "all" ? -1 : +o) : +o);
  const swept = CAL.controls[`unit:${c.id}:at`]?.steps || [];
  const mark = (o) => (places && swept.includes(measured(o)) && !places.includes(measured(o)) ? " ⚠" : "");
  const at = () => Math.max(0, opts.indexOf(String(c.layer)));
  const place = knob({ label: c.tk === "block" ? "Block" : "Layer", min: 0, max: opts.length - 1, step: 1, int: true, reset: at(),
    get: at, put: (v) => { const o = opts[Math.round(v)]; if (o !== String(c.layer)) { c.layer = c.tk === "block" ? o : +o; sendChain(); } },
    fmt: (v) => opts[Math.round(v)] + mark(opts[Math.round(v)]),
    mod: c.tk !== "block" && c.on && U.chain.filter((x) => x.on).indexOf(c) >= 0 ? `unit:${U.chain.filter((x) => x.on).indexOf(c)}:layer` : undefined,
    tip: `Where it acts: ${c.tk === "block" ? "a transformer block, or all twelve" : "between layers; at 6 it changes what layers 6 to 11 read. Modulated, it moves a whole layer at a time and steps over the layers marked ⚠"}. ⚠: the measures found the sound fails with this unit here` });
  const box = wide ? st.appendChild(h(`<div class="sgrid"></div>`)) : st;
  const krow = h(`<div class="krow"></div>`);
  krow.appendChild(place);
  for (const p of u.params) {
    if (p.hidden) continue;                                       // cannot change the sound on this model (units.HOST_HIDDEN)
    const redraw = u.params.some((q) => q.when?.key === p.key);   // another setting's dimming depends on this one
    const set = (v) => { c.params[p.key] = v; sendChain(); if (redraw) drawStrips(); };
    const k0 = krow.children.length, b0 = box.children.length;
    const words = p.kind === "choice" ? p.choices.map(String) : p.kind === "direction" && S.dirs.length ? S.dirs.map((d) => d.name) : null;
    if (p.kind === "direction" && words && words.length >= 2 && words.length <= 4) {
      const g = h(`<div class="dseg" role="group" aria-label="${esc(p.label)}" title="${esc(p.tip || "")}"><span class="dsl">${esc(p.label)}</span><div class="dsb">${words.map((x) =>
        `<button type="button" data-v="${esc(x)}" title="${esc(x)}" aria-pressed="${x === String(c.params[p.key])}">${esc(x.charAt(0).toUpperCase() + x.slice(1))}</button>`).join("")}</div></div>`);
      g.querySelectorAll("button").forEach((btn) => btn.addEventListener("click", () => {
        if (btn.dataset.v === String(c.params[p.key])) return;
        g.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === btn)));
        set(btn.dataset.v);
      }));
      box.appendChild(g);
    } else if (words) {
      const ch = words, at = () => Math.max(0, ch.indexOf(String(c.params[p.key])));
      krow.appendChild(knob({ label: p.label, min: 0, max: Math.max(1, ch.length - 1), step: 1, int: true, reset: Math.max(0, ch.indexOf(String(p.default ?? ch[0]))),
        get: at, put: (v) => { const x = ch[Math.min(ch.length - 1, Math.round(v))]; if (x !== String(c.params[p.key])) set(x); }, fmt: (v) => shortWord(ch[Math.min(ch.length - 1, Math.round(v))]), tip: p.tip || "" }));
    } else if (p.kind === "choice" || p.kind === "direction") {
      const ch = p.kind === "direction" ? S.dirs.map((d) => d.name) : p.choices.map(String);
      const s = h(`<label class="sl"><span>${esc(p.label)}</span><select class="sel" title="${esc(p.tip || "")}">${ch.map((x) => `<option ${x === String(c.params[p.key]) ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>`);
      s.querySelector("select").addEventListener("change", (e) => set(e.target.value));
      box.appendChild(s);
    } else if (p.kind === "toggle") {
      const t = toggle(p.label, () => !!+c.params[p.key], (v) => set(v ? 1 : 0));
      t.title = p.tip || ""; box.appendChild(t);
    } else if (p.kind === "text" && c.id === "neuron" && p.key === "n" && S.status?.mlp_width && /^\s*\d+\s*$/.test(String(c.params[p.key]))) {
      const W = S.status.mlp_width;                               // one neuron: a knob over the MLP's hidden units; a list stays text
      krow.appendChild(knob({ label: p.label, min: 0, max: W - 1, step: 1, int: true, reset: +(p.default ?? 0), get: () => +c.params[p.key],
        put: (v) => { const n = String(Math.round(v)); if (n !== String(c.params[p.key])) set(n); }, fmt: (v) => String(Math.round(v)),
        tip: `${p.tip || ""}; one of ${W} hidden units` }));
    } else if (p.kind === "text") {
      const s = h(`<label class="sl"><span>${esc(p.label)}</span><input class="rawargs" value="${esc(c.params[p.key])}" title="${esc(p.tip || "")}"></label>`);
      s.querySelector("input").addEventListener("change", (e) => set(e.target.value));
      box.appendChild(s);
    } else {
      const k = U.chain.filter((x) => x.on).indexOf(c), tg = c.on && k >= 0 ? `unit:${k}:${p.key}` : null;
      if (tg) MODTGT[tg] = { label: `${u.short || u.title} ${p.label}`, min: +p.min, max: +p.max, log: false };
      krow.appendChild(knob({ label: p.label + (p.fragile ? " ⚠" : ""), min: +p.min, max: +p.max, step: p.step || (p.kind === "int" ? 1 : (p.max - p.min) / 200), int: p.kind === "int",
        reset: +(p.default ?? p.min), get: () => +c.params[p.key], put: set, curve: p.taper ? undefined : `unit:${c.id}:${p.key}`, taper: p.taper, mod: tg || undefined,
        fmt: (v) => (p.kind === "int" ? String(Math.round(v)) : Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(2)),
        tip: (p.tip || "") + (p.fragile ? ". ⚠ Away from this setting the sound can break; listen in Tune" : "") }));
    }
    if (p.when && !p.when.in.includes(String(c.params[p.when.key]))) {   // dimmed: acts only for some values of another setting
      const el = krow.children.length > k0 ? krow.lastElementChild : box.children.length > b0 ? box.lastElementChild : null;
      if (el) { el.classList.add("unit-inert"); { const base = el.title || el.dataset.tip || ""; el.title = `${base ? base + ". " : ""}${p.when.why}`; } }
    }
  }
  if (wide && krow.children.length > 6) { krow.classList.add("two"); krow.style.maxWidth = `${Math.ceil(krow.children.length / 2) * 46}px`; }
  if (wide && box.children.length % 2 && krow.children.length && krow.children.length <= 2) box.appendChild(krow);   // into the free cell
  else if (krow.children.length) st.appendChild(krow);
  c._act = c._view = null;
  if (c.on) flowLink(st, U.chain.filter((x) => x.on).indexOf(c) + 1);
  if (c.on && c.id === "neuron") neuronAnim(c, st);
  else if (c.on && UNIT_VIEW[c.id]) c._view = UNIT_VIEW[c.id](c, st);
  else if (c.on) {
    const led = h(`<i class="sled" title="Breathes while this unit changes the model's stream: quicker the more it changes it"></i>`);
    st.querySelector(".sh").appendChild(led);
    c._act = { dot: led, bars: [] };
    paintAct(c);
  }
  const q = h(`<button class="qhelp" type="button" aria-label="Help: ${esc(u.title)}" title="What ${esc(u.title)} does, with a figure and its parameters">?</button>`);
  q.addEventListener("click", (e) => { e.stopPropagation(); unitHelp(u, q); });
  st.appendChild(q);
  return st;
}
// A unit's help: what it does, the animated figure VAU ships for it (vau.explain, served from
// /vau/explain/ and loaded the first time it is needed), its parameters, VAU's own text, where it
// sits here, and its sweep on the site.
const EXPLAIN = "/vau/explain/", SITE = "https://vector-lab-tools.github.io/abliterator/", VAUSITE = "https://vector-lab-tools.github.io/vector-abliteration-units/";
const loadingX = {};
function loadX(src, css) {
  if (!loadingX[src]) loadingX[src] = new Promise((ok, no) => {
    const el = css ? Object.assign(document.createElement("link"), { rel: "stylesheet", href: src }) : Object.assign(document.createElement("script"), { src });
    el.onload = ok; el.onerror = () => { delete loadingX[src]; no(new Error(src)); };
    document.head.appendChild(el);
  });
  return loadingX[src];
}
const numX = (v) => (typeof v === "number" ? String(+v.toFixed(4)).replace("-", "−") : esc(String(v)));
function paramRange(p) {
  if (p.kind === "choice") return (p.choices || []).map(esc).join(", ");
  if (p.kind === "direction") return "a direction";
  if (p.kind === "toggle") return "on or off";
  if (p.kind === "text") return p.hint ? esc(p.hint) : "text";
  return p.min !== undefined ? `${numX(+p.min)} to ${numX(+p.max)}` : "";
}
let helpFig = null;
async function unitHelp(u, opener) {
  const box = $("#unithelp"), body = box.querySelector(".uhbody");
  box.querySelector(".uht").innerHTML = `<b>${esc(u.title)}</b>${u.vau_title && u.vau_title !== u.title ? `<span>VAU: ${esc(u.vau_title)}</span>` : ""}`;
  const rows = (u.params || []).map((p) => `<tr><td><b>${esc(p.label)}</b> <code>${esc(p.key)}</code></td><td>${paramRange(p)}${p.default !== undefined && p.default !== null && p.default !== "" ? `<br><span class="uh-dim">default ${numX(typeof p.default === "number" ? p.default : p.default)}${p.neutral !== undefined ? `, neutral ${numX(p.neutral)}` : ""}</span>` : ""}</td><td>${p.tip ? `<code class="uh-tip">${esc(p.tip)}</code>` : ""}${p.fragile ? `<br><span class="uh-warn">⚠ measured: away from its default the sound breaks on at least one preset</span>` : ""}</td></tr>`).join("");
  body.innerHTML = `<p class="uh-what">${esc(u.what)}.</p>
    ${u.explain ? `<div class="uh-fig"><p class="uh-dim">Drawing the figure…</p></div>` : ""}
    ${u.group_title ? `<p class="uh-where"><b>${esc(u.group_title)}.</b> ${u.note ? esc(u.note) : ""}</p>` : ""}
    ${u.host_note ? `<h4>On this instrument</h4><p class="uh-help">${esc(u.host_note)}</p>` : ""}
    <h4>The ▾ menu by its name</h4>
    <p class="uh-help">The unit's presets, then your own under User Presets: type a name in Save preset… to keep the card's settings, and × deletes one. Then Snap-back, on or off, and Remove. A card clicked is selected, and Delete or Backspace removes it.</p>
    ${u.presets?.length ? `<h4>Presets</h4><ul class="uh-presets">${u.presets.map((q) => `<li><b>${esc(q.name)}</b>: ${esc(q.tip || "")}</li>`).join("")}</ul><p class="uh-dim">${u.id === "abliterate" ? "Each keeps the direction you chose." : "Each was kept only if it broke the sound on none of ten seeds the search did not use. Its tip names what moved on those seeds beyond chance."}</p>` : ""}
    <h4>Snap-back (on the ▾ menu)</h4>
    <p class="uh-help">On by default. The model writes each frame by reading back about 20 seconds of the frames it made, so a unit's sound would linger after it goes off. With snap-back, the model's state is kept when you switch the unit on. When you switch it off or remove it, the model returns to that state, crossfaded over one 40 ms frame, and goes on as if the unit had never played. With snap-back off, its sound fades over up to 20 seconds. A saved sound replays it as heard.</p>
    <h4>Order on the row</h4>
    <p class="uh-help">The order of the cards matters only among units on the same layer. Each unit acts at its own layer or block, wherever its card sits: Lookback at layer 6 and Tanh Squash at layer 10 do the same in either order. Units on the same layer run left to right, and at layer 6 after Steer. Where their edits do not commute, the order changes the sound: Tanh Squash then Norm Shrink is not Norm Shrink then Tanh Squash, and even two Principal Bands cards give a different take in each order, since the stream is rounded after each unit. Lookback and Running Average record the stream as it reaches them: a unit before them on that layer goes into what they repeat, and a unit after them acts on their output without being repeated. Neuron and Abliterate act inside the blocks, so their place among the stream units makes no difference. Drag a card by its name to move it. Measured on seven pairs over ten seeds, the two orders on a shared layer never gave the same audio, and three of the five pairs moved level, brightness or spectral shape the same way on most seeds. Tech specs has the figures.</p>
    <h4>Parameters</h4>
    ${rows ? `<table class="uh-params"><thead><tr><th>Parameter</th><th>Range</th><th>What it does</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="uh-dim">None.</p>`}
    ${u.example ? `<p class="uh-ex">Example line: <code>${esc(u.example)}</code></p>` : ""}
    ${u.inspired_by ? `<p class="uh-insp"><b>Inspired by</b> ${esc(u.inspired_by)}.</p>` : ""}
    ${u.help ? `<h4>More</h4><p class="uh-help">${u.help}</p>` : ""}
    <p class="uh-links"><a href="${SITE}units.html#u-${encodeURIComponent(u.id)}" target="_blank" rel="noopener">Its measured sweep, to listen to ↗</a> · <a href="${VAUSITE}units.html#${encodeURIComponent(u.id)}" target="_blank" rel="noopener">On the VAU site ↗</a></p>
    <p class="uh-src uh-dim">A VAU unit${u.file ? ` · ${esc(u.file)}` : ""}${u.version ? `, version ${esc(u.version)}` : ""}${u.author ? `, ${esc(u.author)}` : ""}</p>`;
  box.hidden = false; box.dataset.opener = "";
  box._opener = opener;
  box.querySelector(".uhclose").focus();
  if (helpFig) { try { helpFig.destroy(); } catch (e) { /* gone */ } helpFig = null; }
  const slot = body.querySelector(".uh-fig");
  if (!slot) return;
  try {
    await loadX(EXPLAIN + "explain.css", true);
    await loadX(EXPLAIN + "explain.js");
    await loadX(EXPLAIN + encodeURIComponent(u.id) + ".explain.js");
    if (!box.hidden && window.VAUExplain && VAUExplain.has(u.id)) helpFig = VAUExplain.mount(slot, u.id, { title: u.title, examples: false });
    else slot.remove();
  } catch (e) { slot.innerHTML = `<p class="uh-dim">The figure did not load (${esc(e.message)}).</p>`; }
}
// What each effect does, for its help box (?): how it works, each control, and where the Effects page says more
const FX_HELP = {
  strings: {"at": "each", "how": "It reads the model's chord as Oscillators does and voices it as an orchestra would: the violins play the chord an octave above C3, the violas the chord from C3, the cellos the root an octave below and the basses the root two octaves below, the root being the strongest note the model plays. Every note is played by Players players, each a little out of tune with the others (Ensemble) and with a vibrato of its own, so a section is heard rather than an oscillator. Notes swell in and fade over Attack, as bows do, and slide from note to note over Legato. Brightness low-passes the section, as bow pressure does, and a body resonance lifts it near 300 Hz and 2.8 kHz. The sections sit as on a concert stage, violins left to basses right, as far apart as Width says.", "p": {"violins": "the violins' level: the chord an octave up", "violas": "the violas' level: the chord", "cellos": "the cellos' level: the root an octave down", "basses": "the basses' level: the root two octaves down", "players": "how many players each note has, 1 to 6", "ensemble": "how far out of tune the players are with each other, in cents", "vibrato": "how deep each player's vibrato is, in cents", "attack": "how slowly a note swells in and fades, as a bow does", "legato": "how long the section takes to slide to a new note", "hold": "how long the chord reading is smoothed: longer, the chord changes less often", "bright": "the bow pressure: lower is softer and darker", "width": "how far apart the sections sit, violins left to basses right", "follow": "how far the model's loudness sets the section's level", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the strings alone"}},
  harmonics: {"at": "each", "how": "It takes its notes as Oscillators does: a chord of up to four voices, the root, the root and a fifth, the root and an octave, or one note at Hz, gliding over Glide and changing over Hold. Each voice is built from Count sine harmonics. Tilt sets their levels in dB an octave (−6 is a saw's 1/n); Even takes the even harmonics from silent (hollow, as a clarinet's) to full; Stretch moves harmonic k to k^Stretch times the fundamental, so above 1 they spread like a bell's. Shimmer sets each harmonic's level drifting on its own slow line. Odd and even harmonics are placed left and right by Width. The voice keeps the same loudness whatever its shape.", "p": {"notes": "Chord, Root, Fifth, Octave, or Hz (one note at Hz)", "hz": "the note in Hz mode", "voices": "how many notes Chord plays, 1 to 4", "octave": "moves the notes by octaves from C3", "glide": "how long a voice takes to reach a new note; voices fade in and out over it too", "hold": "how long the note reading is smoothed: longer, the notes change less often", "width": "how far odd and even harmonics are placed left and right", "level": "its level", "count": "how many harmonics each voice has, 1 to 16", "tilt": "the harmonics' levels, in dB an octave: lower is darker", "even": "the even harmonics, from none (hollow) to full", "stretch": "spreads the harmonics: above 1 like a bell, below 1 crowded together", "shimmer": "how far each harmonic's level drifts on its own", "follow": "how far the model's loudness sets its level", "mix": "0 the model alone, 0.5 both at full, 1 the harmonics alone"}},
  synth: {"at": "each", "how": "Every 40 ms it reads the pitch classes in the model's sound (a chroma from 65 Hz to 2.1 kHz, smoothed over Hold) and plays them from C3: a chord of the strongest, the root alone, the root and a fifth, or the root and an octave; or, in Hz mode, one note at the frequency Hz sets. A held note is replaced only by one 20% stronger, and each voice glides to its new note over Glide. Each voice is two oscillators detuned up and down by Detune, through Drive (a tanh) into a Moog-style ladder of 24 dB an octave. The model's loudness, followed over Swell, opens the filter by up to three octaves and sets the level as far as Follow says.", "p": {"notes": "Chord (the strongest Voices), Root, Fifth (root and fifth), Octave (root and octave), or Hz (one note at Hz)", "hz": "the note in Hz mode, 20 Hz to 2 kHz; it glides there as it is turned", "voices": "how many notes Chord plays, 1 to 4", "octave": "moves the notes by octaves from C3", "wave": "Saw, Square, Saw + sub (a square an octave below), or Sine", "detune": "the two oscillators of each voice, this many cents up and down", "glide": "how long a voice takes to reach a new note; voices fade in and out over it too", "hold": "how long the note reading is smoothed: longer, the notes change less often", "cutoff": "the ladder filter's cutoff before the model's loudness opens it", "reso": "the filter's resonance, up to just short of ringing on its own", "follow": "how far the model's loudness opens the filter and sets the level; at 0 they hold", "swell": "how slowly the loudness it follows rises and falls", "drive": "how hard the voices go into the tanh before the filter", "width": "how far the two oscillators of each voice are spread left and right", "level": "the voice's level", "mix": "0 the model alone, 0.5 both at full, 1 the oscillators alone"}},
  partials: {"at": "each", "how": "Every 40 ms it takes the spectrum of the model's last 160 ms (40 Hz to 8 kHz), smoothed over Hold, and its Count strongest peaks become sines at their level against the strongest. A peak within a semitone of a sine already sounding continues it, gliding there over Glide; a sine with no peak fades out. Shift transposes them and Stretch spreads them about the lowest, pulling the harmonics apart (bell-like) or pressing them together (a beating cluster).", "p": {"count": "how many partials it plays, 4 to 32", "hold": "how long the spectrum is smoothed: longer, the partials change more slowly", "glide": "how long a partial takes to move to a new frequency or level", "shift": "transposes them all, in semitones", "stretch": "spreads them about the lowest: above 1 apart, below 1 together", "spread": "how far they are placed left and right, in turn", "follow": "how far the model's loudness sets their level", "level": "their level", "mix": "0 the model alone, 0.5 both at full, 1 the partials alone"}},
  sub: {"at": "each", "how": "Follow plays a sine an octave (Octave -1) or two (-2) under the model's bass, note for note: it takes out the model's bass (30 Hz up to Band), follows its pitch from the time between its zero crossings, ignoring noise near zero, and glides to each new note over 8 ms, at the bass's own level. Smooth rounds what Drive adds. Root plays a sine on the root note the model plays instead, from C1 or C2. Drive then bends it at its own level, adding the upper harmonics that let small speakers carry it. The sub is mono. Lift goes the other way, as Waves' MaxxBass does: it adds the harmonics of the model's bass (2 to 8, each Decay dB below the last) above Band, so the ear hears the bass on speakers too small to play it; Ratio compresses them upwards and Slope takes the fundamental back out. Original turns the model's own bass below Band up or down in every mode, and Listen plays one part alone.", "p": {"mode": "Follow (the bass divided), Root (a sine on the root note) or Lift (the bass's harmonics above Band, so small speakers carry it)", "octave": "one octave under the bass, or two", "band": "the top of the bass band it listens to (Follow)", "smooth": "a low-pass on the sub after Drive, from 160 Hz down to 53 Hz, rounding the harmonics Drive adds; at 0 it is off, so they all pass (for small speakers)", "drive": "upper harmonics, so small speakers carry the sub", "swell": "how quickly its level follows the bass", "follow": "how far the model's loudness sets its level (Root)", "glide": "how long the sine takes to reach a new note (Root)", "hold": "how long the note reading is smoothed (Root)", "level": "the sub's level", "mix": "0 the model alone, 0.5 both at full, 1 the sub alone", "original": "the level of the model's own bass below Band (all the way down: off)", "decay": "how far each harmonic falls below the one before (Lift)", "ratio": "upward compression of the harmonics: higher keeps them up when the bass is quiet (Lift)", "slope": "the high-pass that takes the fundamental out of the harmonics: 6 dB an octave at 16 Hz, or 12 or 24 at Band (Lift)", "listen": "All, the Sub or Lift alone, or the model's bass alone at its Original level"}},
  crystal: {"at": "each", "how": "Glints: short bell-like tones on the notes the model plays, from C5 to C8, scattered in time (Density a second on average) and across the stereo field (Spread), each rising over 2 ms and dying away over Decay, with a quieter partial at 2.76 times its frequency (Bell). The notes are read every 40 ms and smoothed over Hold. Exciter: the model's own top end above Freq, bent through a tanh at its own level (Amount) and high-passed again, so that mostly new harmonics are added.", "p": {"mode": "Glints (tones on the model's notes) or Exciter (new harmonics from its top)", "octave": "how high the glints are, from C5 (2) to C8 (5)", "density": "how many glints a second, on average", "decay": "how long each glint rings", "bell": "the second partial's level: more like a struck bar", "spread": "how far the glints are scattered left and right", "hold": "how long the note reading is smoothed", "follow": "how far the model's loudness sets the glints' level", "freq": "where the Exciter's top end begins", "amount": "how hard the Exciter bends the top end", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the crystal alone"}},
  wind: {"at": "each", "how": "Noise from brown (Colour 0) through pink to white (1), through a resonant band-pass on the root note the model plays (Root) or at Freq (Free). Resonance takes it from a breath to a whistle. Drift moves the band up to an octave either way, and its level, along a smooth random line with a point every 1/Rate seconds. Its level is held steady while the band moves.", "p": {"mode": "Root (on the model's root note) or Free (at Freq)", "octave": "the octave of the root note, from C3", "freq": "the band's centre in Free mode", "colour": "brown (0), pink (0.5) or white (1) noise, or between", "reso": "how narrow the band is: from a breath to a whistle", "drift": "how far the band and its level wander", "rate": "how often the wander changes direction", "width": "how independent the right channel's noise is from the left's", "follow": "how far the model's loudness sets its level", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the wind alone"}},
  cloud: {"at": "each", "how": "The model's sound is kept for its last ten seconds. Grains Size long, Density a second on average, each read from up to Reach ago and transposed by Pitch, plus or minus up to Scatter semitones, under a Hann window and placed across the stereo field. Grains read only what has already been played, and their level is scaled by how many overlap.", "p": {"size": "how long each grain is", "density": "how many grains a second, on average", "reach": "how far back the grains are read from", "pitch": "transposes the grains, in semitones", "scatter": "a random transposition of each grain, up to this many semitones either way", "spread": "how far the grains are scattered left and right", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the cloud alone"}},
  memory: {"at": "each", "how": "The model's sound goes into a line two minutes long; what comes out Time later passes a low-pass at Tone and is added under what the model plays now. Feedback sends it back into the line, so a memory comes round again, duller each time. Changing Time crossfades.", "p": {"time": "how far back it plays, 5 s to 2 minutes", "tone": "the low-pass on the memory: lower, more distant", "feedback": "how much comes round again", "width": "how wide the memory is: 0 is mono", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the memory alone"}},
  loop: {"at": "each", "how": "Plays a saved clip, or a sample loaded from disk with the load icon (WAV, AIFF, FLAC, OGG or MP3, up to a minute, kept as 48 kHz stereo), on a loop. Start and Length choose the part that loops; its last Xfade is crossfaded into its beginning, so the join does not click. Pitch reads it faster or slower, as tape would. It is read on a thread of its own, so it may be silent for a moment when first chosen.", "p": {"clip": "the sample or saved clip it loops; the icon loads a sample from disk", "start": "where the looped part begins, as a share of the whole", "length": "how long the looped part is, as a share of the whole", "xfade": "how long the join is crossfaded", "pitch": "reads it faster or slower, in semitones, as tape would", "follow": "how far the model's loudness sets its level", "level": "its level", "mix": "0 the model alone, 0.5 both at full, 1 the loop alone"}},
  phaser: {"at": "phaser", "how": "A chain of 4, 8 or 12 allpass filters, all at one frequency, which an LFO sweeps up to two octaves either side of Centre. Each filter shifts the phase and leaves the level alone. Added to the dry sound, the shifted copy cancels it where the chain's phase is an odd multiple of 180°: 2, 4 or 6 notches, which move with the sweep. Feedback sends the chain's output back to its input and raises peaks between the notches. The right side's LFO runs Spread degrees behind the left.", "p": {"rate": "how fast the sweep goes, 0.02 to 5 Hz", "depth": "how far the sweep goes: at 1, two octaves either side of Centre", "centre": "the middle of the sweep, 100 to 4000 Hz", "feedback": "how much of the chain's output goes back to its input, 0 to 0.9: higher gives sharper peaks", "stages": "4, 8 or 12 filters: 2, 4 or 6 notches", "spread": "how far the right side's sweep runs behind the left, 0 to 180°", "mix": "the swept copy against the dry sound; at 1 they are equal, for the deepest notches"}},
  flanger: {"at": "flanger", "how": "The sound delayed by 0.3 to 20 ms, the delay swept by an LFO, and added to the dry sound. The copy cancels the dry sound at every frequency where it arrives half a cycle late, so the notches sit at odd multiples of 1 / (2 × delay), evenly spaced, and move as the delay changes. Feedback sends the delayed sound back into the line and raises peaks between the notches; negative feedback puts the peaks where the notches were. The right side's LFO runs Spread degrees behind the left.", "p": {"rate": "how fast the sweep goes, 0.02 to 5 Hz", "depth": "how far above Delay the sweep goes, 0 to 10 ms", "delay": "the shortest delay, where the sweep starts, 0.3 to 10 ms", "feedback": "how much of the delayed sound goes back into the line, -0.95 to 0.95", "spread": "how far the right side's sweep runs behind the left, 0 to 180°", "mix": "the delayed copy against the dry sound; at 1 they are equal, for the deepest notches"}},
  tremolo: {"at": "tremolo", "how": "The level swung by an LFO. At its top the sound passes at unity; at its bottom it is turned down by Depth, to silence at 1. Square switches between the two with 5 ms edges, so it does not click. The right side runs Phase degrees behind the left; at 180° the sides take turns.", "p": {"rate": "how many times a second the level swings, 0.1 to 20 Hz", "depth": "how far the level falls: 0 none, 0.5 to half, 1 to silence", "shape": "Sine, Triangle or Square", "phase": "how far the right side runs behind the left, 0 to 180°"}},
  compressor: {"at": "compressor", "how": "A feed-forward compressor, the same gain on both sides. It reads the louder side's peak in dB. Above the Threshold the level rises by 1 dB for every Ratio dB in, and the Knee bends the curve over that many dB around the threshold. The gain falls over the Attack time and recovers over the Release time. The display shows the gain reduction on a needle (Meter), or the curve from the knobs with a dot where the input's peak is now (Graph); IN and OUT meter the sound either side. Auto gain adds back what the curve takes from a full-scale peak, so that it comes out at 0 dBFS (0 dB) or 12 dB under (-12), and Makeup adds to that. Distortion shapes what passes 0 dBFS (Soft, Hard or Clip), and Limit is a peak limiter after it, at the Limiter threshold: nothing passes it, and its light goes red while it acts. Input and Output set the level going in and coming out. Detect reads peaks or RMS, and Auto release adapts the release to the material.", "p": {"thresh": "the level above which it acts, -50 to 0 dBFS", "ratio": "how many dB in for each dB out above the threshold; 20:1 acts as a limiter", "attack": "how fast the gain falls when the level rises", "release": "how fast the gain comes back when the level falls", "knee": "how many dB the curve takes to bend at the threshold; 0 is a sharp corner", "makeup": "gain after the compressor, up to 24 dB", "mix": "the compressed sound against the dry: below 1 it is parallel compression", "autogain": "Off, or a full-scale peak brought back to 0 dBFS or to -12 dBFS", "limit": "a peak limiter after it all, at the Limiter threshold", "limthresh": "the limiter's ceiling, -10 to 0 dBFS", "input": "gain before the compressor, -30 to +30 dB; the IN meter reads after it", "output": "gain after it all, -30 to +30 dB", "dist": "what passes 0 dBFS before the limiter: Off, Soft (rounded as it nears 0 dB), Hard (a short knee to a flat top) or Clip (cut flat)", "autorel": "the release adapts: a fifth of Release after a short peak, the full Release once the reduction has held", "detect": "Peak reads each sample's peak; RMS the level over the last 10 ms, gentler on a steady sound"}},
  resonator: {"at": "resonator", "how": "Up to four comb filters, delay lines fed back into themselves, each one period of a note long, so it rings at that note and its harmonics. The root sets the lowest note as a MIDI number (60 is middle C), and the Chord adds the notes above it. A low-pass in each loop makes the high harmonics die sooner, and an allpass sets the fraction of a sample that keeps each note in tune. The input is summed to mono; the notes are spread across the stereo field.", "p": {"root": "the lowest note, as a MIDI number from 24 (C1, 33 Hz) to 84 (C6, 1047 Hz)", "chord": "Uni (the root alone), 5th, Oct (octave), Maj (major), Min (minor) or Sus4, above the root", "decay": "how long each note takes to fall 60 dB, 0.1 to 10 s", "bright": "how long the high harmonics last: at 0 they die 100 times as fast as the note, at 1 as slowly", "mix": "the ringing against the dry sound"}},
  freqshift: {"at": "freqshift", "how": "Two chains of allpass filters make two copies of the sound 90 degrees apart. Multiplied by a sine and a cosine at the Shift frequency and combined, they give the sound moved up or down by that many hertz, with the mirror image cancelled. Every partial moves by the same amount, so harmonics stop lining up and the sound turns metallic; a shift of a few hertz mixed with the dry sound sweeps like a phaser.", "p": {"shift": "how many hertz every partial moves, -1000 to +1000", "spread": "moves the right side's shift the other way: at 1 the right goes down as far as the left goes up", "feedback": "sends the shifted sound back in through a 5 ms delay, so it is shifted again on each pass", "mix": "the shifted sound against the dry"}},
  pitch: {"at": "pitch", "how": "Pitch reads the sound back from a delay line through two heads. Each head sweeps its delay at the rate that gives the shift, then jumps back to the start of the window; the two heads are half a window apart and crossfade, so a head is silent when it jumps. Feedback sends the shifted sound back into the line, so each repeat is shifted again. The shifted sound is at least 5 ms late; the dry sound is not delayed.", "p": {"shift": "the shift in semitones, from two octaves down to two octaves up", "fine": "a further shift of up to 50 cents either way", "window": "how far each head sweeps, 20 to 200 ms: long windows suit low notes, short ones fast attacks", "feedback": "how much of the shifted sound goes back into the line, up to 0.9", "mix": "0 is the dry sound only, 1 the shifted sound only"}},
  shimmer: {"at": "shimmer", "how": "Shimmer is a reverb of eight delay lines, 44 to 100 ms long, mixed into each other on every pass. Two of the lines are read through a pitch shifter, so on each pass part of the tail moves by the interval and the tail climbs (or falls) as it decays. Every path round the loop has a gain below 1, so the tail always dies away.", "p": {"decay": "the time the tail takes to fall by 60 dB, 0.5 to 20 s", "shimmer": "how much of the two shifted lines is the shifted read: 0 is a plain reverb", "interval": "the shift on each pass, in semitones", "damp": "the high-frequency loss in each line: 0 keeps the top, 1 rolls off above 1.5 kHz", "mix": "0 is the dry sound only, 1 the reverb only"}},
  freeze: {"at": "freeze", "how": "Freeze measures the sound's spectrum every 21 ms over 85 ms windows. When you switch it on it keeps the average of the last few windows and plays that spectrum without end, with new random phases every 21 ms. It fades in and out over 100 ms. When it is off the sound passes unchanged. Its phases are drawn at random, so a held pure tone wanders in level by up to about 4 dB over a fifth of a second; noise-like sound holds within 0.5 dB.", "p": {"freeze": "on holds the sound; off lets it go", "blur": "how many windows, 21 ms apart, are averaged into the hold: 1 is a single 85 ms window, 32 covers 0.73 s", "drift": "slow random rises and falls of 24 frequency bands in the hold, up to about 10 dB, at the same total level", "mix": "the hold's share of the output while it is on"}},
  trim: { at: "trim", how: "No sound of its own: it sets the level and the stereo field before the next effect. In order: In picks Stereo, the left side (L) or the right side (R) on both sides, or swaps them (Swap); Ø L and Ø R flip each side's phase; Width scales the side against the mid (0% is mono, 100% as it came, 400% four times as wide), and Mono sets it to 0% to check how the sound holds up in mono; Bass mono takes the side out below Bass below, so the low end is the same on both sides, and Hear bass plays only what is below that frequency; DC takes out a constant offset; then Gain, Balance and Mute. Every switch moves over 10 ms, so none of them clicks.",
    p: { gain: "the level after everything else, −36 to +24 dB", balance: "turns the far side down; the near side stays at unity", width: "the side against the mid: 0% mono, 100% unchanged, up to 400%", chans: "Stereo; L or R on both sides; or Swap", phl: "flips the left side's phase", phr: "flips the right side's phase", mono: "width 0%: hear the sound in mono", bass: "takes the side out below Bass below, a 24 dB-an-octave high-pass on the side", bassf: "where Bass mono and Hear bass split the sound, 50 to 500 Hz", solo: "only the mid below Bass below, to hear what Bass mono keeps", dc: "a 5 Hz high-pass that takes out a constant offset", mute: "silence, faded over 10 ms" } },
  reverb: { at: "each", how: "A feedback delay network after Signalsmith's “Let's write a reverb”. The sound is pre-delayed, smeared by four allpass diffusers, then fed into eight delay lines, about 35 to 80 ms long, whose outputs are mixed by a Householder matrix and fed back, each through a low-pass. Each line falls 60 dB over the Decay time. Left and right are taken from alternate lines, so the tail is wide.",
    p: { size: "how long the tail takes to fall 60 dB", damp: "how dark the tail grows: the low-pass in each line, from 20 kHz at 0 to 1.5 kHz at 1", predelay: "a gap before the tail begins", mix: "the tail against the dry sound" } },
  plate: { at: "each", how: "Dattorro's 1997 plate tank: two halves, each a modulated allpass, a delay, damping and another allpass, each feeding the other, read out at several taps. Its allpasses are modulated and read with cubic interpolation, so the tail does not ring. Colour sets the era: 2020s is clean; 1980s is a darker tank with noisier modulation; 1970s runs the tank at half rate behind a 10 kHz band limit.",
    p: { colour: "2020s, 1980s or 1970s, as above", decay: "how long the tail lasts", size: "the tank's lengths and taps, scaled: a smaller or larger plate", damp: "how dark the tail grows", predelay: "a gap before the tail begins", mod: "how far the modulated allpasses wander", mix: "the tail against the dry sound" } },
  hall: { at: "each", how: "The reverb's network with longer lines, each line's delay wandering along its own smooth random path: a new target every so often, joined by a raised-cosine curve, drawn from the sample position, so it is the same at any block size. It has the plate's three colours.",
    p: { colour: "2020s, 1980s or 1970s: clean, darker with noisier movement, or at half rate behind a 10 kHz band limit", size: "how long the tail takes to fall 60 dB", damp: "how dark the tail grows", predelay: "a gap before the tail begins", mod: "how far each line's delay wanders", mix: "the tail against the dry sound" } },
  delay: { at: "each", how: "A delay line with a low-pass in its feedback loop, so each repeat is darker than the one before. With Ping-pong the input enters on the left and the repeats cross from side to side.",
    p: { time: "the time between repeats", feedback: "how much of each repeat comes round again", damp: "the low-pass in the loop, from 20 kHz at 0 to 1.5 kHz at 1", pingpong: "repeats thrown from side to side", mix: "the repeats against the dry sound; at full Mix the dry sound is at half" } },
  chorus: { at: "each", how: "Two copies of the sound delayed by about 12 ms, the delay swept by a sine, the right a quarter cycle behind the left, so the copies drift against the dry sound and widen it.",
    p: { rate: "how fast the delay swings", depth: "how far the delay swings", mix: "the copies against the dry sound" } },
  drive: { at: "each", how: "tanh saturation, gain-matched so that Drive changes the colour more than the level, then a one-pole low-pass. A small meter shows how hard the curve is driven, with a CLIP mark.",
    p: { amount: "how hard the sound is pushed into the curve", tone: "the low-pass after it", mix: "the driven sound against the dry" } },
  tape: { at: "tape", how: "A tape machine's colour. Saturation through a slightly lopsided tanh (the tilt adds even harmonics), gain-matched at −26 dBFS, about the model's usual level, so Drive changes the colour more than the level and louder passages are compressed, as on tape. Wow and flutter come from a delay line whose length wobbles. The tape speed sets a head bump in the lows and a roll-off in the highs; hiss is read from a fixed table by sample position. A meter shows how hard the tape is driven.",
    p: { drive: "how hard the tape is driven, 1 to 16 times into the curve", wow: "slow pitch wobble, two slow sines at unrelated rates (about ±2% at 1)", flutter: "faster wobble near 7 Hz (about ±1.3% at 1)", noise: "tape hiss, from −84 to −50 dBFS", mix: "the tape against the dry sound, delayed to match so they do not comb", speed: "3.75, 7.5, 15 or 30 inches a second: the slower, the larger and lower the head bump and the earlier the treble falls" } },
  eq: { at: "each", how: "Three RBJ biquads: a low shelf at 200 Hz, a bell at the frequency you set, and a high shelf at 5 kHz. It draws its response curve.",
    p: { low: "the shelf below 200 Hz, cut or boost", mid: "the bell, cut or boost", freq: "the bell's centre", high: "the shelf above 5 kHz, cut or boost" } },
  peq: { at: "peq", how: "Eight bands, each switched on with its numbered button and given a type below the display: a low or high cut at 48 dB an octave (eight-pole Butterworth) or 12 dB (one pole pair, with the band's Q as its resonance), a low or high shelf, a bell, or a notch. Drag a band's point across the display for its frequency and up or down for its gain; the wheel over a point sets its Q, and a double click turns the band on or off. The selected band's Freq, Gain and Q are the knobs on the left. Scale multiplies every band's gain (100% as set, 0% flat, 200% doubled), and Gain sets the output. Behind the curve is the spectrum of what the EQ puts out, measured as it plays, so you can see where the mix is thin, such as missing highs, and correct it.", "p": { scale: "every band's gain together: 100% as set, 0% flat, 200% doubled", gain: "the output level, -24 to +12 dB" } },
  eq8: { at: "eq8", how: "The earlier EQ 8, no longer on the add menu and kept so clips and sessions made with it play as they did. A Butterworth low cut, six bells at fixed centres (60 Hz, 150 Hz, 400 Hz, 1 kHz, 2.5 kHz and 6 kHz, each about 1.2 octaves wide) and a Butterworth high cut. It draws its response curve.",
    p: { lowcut: "everything below this falls away", b60: "the bell at 60 Hz", b150: "the bell at 150 Hz", b400: "the bell at 400 Hz", b1k: "the bell at 1 kHz", b2k5: "the bell at 2.5 kHz", b6k: "the bell at 6 kHz", highcut: "everything above this falls away", slope: "how steep the cuts are, 12 or 24 dB an octave" } },
  filter: { at: "each", how: "One RBJ biquad, low-pass, high-pass or band-pass. It draws its response curve.",
    p: { mode: "low-pass, high-pass or band-pass", cutoff: "where it acts", res: "how sharp the peak at the cutoff is (Q)" } },
  crush: { at: "each", how: "A bit crusher. Each sample is held for a number of samples, counted from the start of the sound, which lowers the sample rate and folds high frequencies back down, then rounded to fewer bits.",
    p: { bits: "how many bits each sample keeps", hold: "how many samples each one is held for", mix: "the crushed sound against the dry" } },
  abliterated: { at: "abliterated", how: "Heavy distortion written for this instrument. Steer sets where it bites: a resonant boost of 12 dB before the clipping, after a low cut at 90 Hz that keeps the lows tight. Crunch drives two tanh stages, each tilted to one side and the second the other way, with a high-pass at 140 Hz between them. Edge blends in a sine wavefolder. Complicate adds an octave up, then a ring modulator. Tone is a two-pole low-pass standing in for a speaker cabinet. A make-up gain follows the input's power against the output's over 300 ms, so the controls change the character more than the level.",
    p: { crunch: "how hard the two stages are driven, from about 2× to 300× (+50 dB) in all", edge: "the wavefolder, folding the clipped wave back on itself up to seven times: it rings like metal", steer: "where the distortion bites: the boost before it", complicate: "over its first half an octave up (the wave rectified), over its second a ring modulator at 1.5 times Steer, whose sum and difference tones clang", tone: "the cabinet low-pass", level: "a trim after the make-up gain", mix: "the distortion against the dry sound: parallel distortion" } },
  pan: { at: "pan", how: "An equal-power balance: at the centre both sides pass at unity, at either end one side is silent and the other 3 dB up, so the sound keeps its loudness as it moves. Auto rate and depth swing it on a sine whose phase carries on from block to block. A mono sound passes as it is. Bands splits the sound into low, mid and high at the two crossovers (fourth-order Linkwitz-Riley, which add back flat) and places each band on its own, so the bass can stay in the centre while the highs move; Pan then moves all three together, and Spread offsets each band's swing so they circle round each other.",
    p: { pos: "where the sound sits, left (−1) to right (+1); in Bands, it moves all three bands", rate: "how fast the auto-pan swings", depth: "how far it swings", mode: "Simple, one balance for the whole sound; or Bands, low, mid and high placed apart", lo: "where the low band sits (Bands)", mid: "where the mid band sits (Bands)", hi: "where the high band sits (Bands)", x1: "where low turns to mid (Bands)", x2: "where mid turns to high (Bands)", spread: "how far apart the bands' auto-pan swings are, up to a third of a cycle each (Bands)" } },
  declick: { at: "each", how: "The Output section's De-click as an effect, so it can sit where you want it, before a reverb for example. It finds the few-sample bursts a unit pushed hard can make the model write and redraws each as a line between the good samples either side, 1.3 ms late. It counts the bursts it has redrawn.",
    p: { sens: "how readily it acts: at 0 a burst must stand 12 times above the local level, at 0.5 six times (as Output's), at 1 three times", longest: "the longest burst it redraws" } },
};
function fxRange(q) {
  if (q.scale && q.scale.startsWith("choice:")) return q.scale.slice(7).split(",").join(", ");
  if (q.scale === "toggle") return "off or on";
  return `${numX(q.min)} to ${numX(q.max)}${q.unit ? " " + esc(q.unit) : ""}`;
}
function fxHelp(type, opener) {
  const T = PFX.types[type] || PINS.types[type], H = FX_HELP[type] || {}, box = $("#unithelp"), body = box.querySelector(".uhbody");
  if (!T) return;
  const src = !PFX.types[type] && !!PINS.types[type];                // a source in the Sources row, not an effect
  box.querySelector(".uht").innerHTML = `<b>${esc(T.label)}</b><span>${src ? "a source" : "an effect"}</span>`;
  const dflt = (q) => (q.scale && q.scale.startsWith("choice:") ? q.scale.slice(7).split(",")[Math.round(q.default)] : q.scale === "toggle" ? (q.default ? "on" : "off") : `${numX(q.default)}${q.unit ? " " + esc(q.unit) : ""}`);
  const rows = T.params.map((q) => `<tr><td><b>${esc(q.label)}</b> <code>${esc(q.key)}</code></td><td>${fxRange(q)}<br><span class="uh-dim">default ${dflt(q)}</span></td><td>${esc(H.p?.[q.key] || "")}</td></tr>`).join("");
  body.innerHTML = `<p class="uh-what">${esc((FX_WHAT[type] || "").replace(/^./, (c) => c.toUpperCase()))}.</p>
    ${H.how ? `<h4>How it works</h4><p class="uh-help">${esc(H.how)}</p>` : ""}
    <h4>Parameters</h4>
    <table class="uh-params"><thead><tr><th>Parameter</th><th>Range</th><th>What it does</th></tr></thead><tbody>${rows}</tbody></table>
    ${src ? `<p class="uh-help">Every source here is written for this instrument in numpy and scipy and gives the same output whatever block size ${OUTNAME} asks for, so a saved clip renders as it was heard. Its light switches it on or off with a crossfade, its name drags it to another place in the row, and its knobs take modulation.</p>` : `<p class="uh-help">Every effect here is written for this instrument in numpy and scipy, and gives the same output whatever block size ${OUTNAME} asks for, so a saved clip renders as it was heard. Switching it on or off crossfades it; the light on its card bypasses it, and its name drags it to another place. The ▾ menu by its name lists its presets and your own (Save preset… keeps the card's settings, × deletes one) and removes it; a card clicked is selected, and Delete or Backspace removes it too. Each knob takes modulation.</p>`}
    <p class="uh-links"><a href="${SITE}${src ? "sources" : "effects"}.html#${H.at || "each"}" target="_blank" rel="noopener">More on the ${src ? "Sources" : "Effects"} page ↗</a></p>`;
  box.hidden = false;
  box._opener = opener;
  box.querySelector(".uhclose").focus();
  if (helpFig) { try { helpFig.destroy(); } catch (e) { /* gone */ } helpFig = null; }
}
function closeHelp() {
  const box = $("#unithelp");
  if (box.hidden) return;
  box.hidden = true;
  if (helpFig) { try { helpFig.destroy(); } catch (e) { /* gone */ } helpFig = null; }
  if (box._opener && box._opener.isConnected) box._opener.focus();
}
// Spectrograms of what is heard (spectro.py): the engine's and the tracks' columns arrive with each
// status, a column every 20 ms, 150 log bands from 40 Hz to 20 kHz on the website's scale and in its
// colours. Each lane keeps the last 600 columns (12 s) in an offscreen canvas, and is drawn about
// 300 ms behind the newest column, moving smoothly between the polls.
const SPC = { scope: "wave", lanes: {} };
try { SPC.scope = localStorage.getItem("aa-scope") || "wave"; } catch (e) { /* private window */ }
const SPC_K = 600, SPC_LAG = 15;
const SPC_LUT = (() => {
  const stops = [[0, [7, 9, 12]], [0.3, [32, 30, 92]], [0.55, [123, 47, 190]], [0.78, [227, 164, 60]], [1, [255, 248, 228]]], lut = new Uint8ClampedArray(256 * 3);
  for (let v = 0; v < 256; v++) {
    const t = v / 255; let i = 1; while (i < stops.length - 1 && t > stops[i][0]) i++;
    const a = stops[i - 1], b = stops[i], k = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0])));
    for (let c = 0; c < 3; c++) lut[v * 3 + c] = a[1][c] + k * (b[1][c] - a[1][c]);
  }
  return lut;
})();
function specLane(kind) {
  if (!SPC.lanes[kind]) {
    const off = document.createElement("canvas"); off.width = SPC_K; off.height = 150;
    const g = off.getContext("2d"); g.fillStyle = "#07090c"; g.fillRect(0, 0, SPC_K, 150);
    SPC.lanes[kind] = { off, g, end: 0, t: 0, hop: 20, rows: 150, playing: false };
  }
  return SPC.lanes[kind];
}
function adoptSpec(kind, sp, playing) {
  const L = specLane(kind);
  L.playing = !!playing;
  if (!sp) return;
  if (sp.rows !== L.rows) { L.rows = sp.rows; L.off.height = sp.rows; }
  if (sp.end < L.end) { L.g.fillStyle = "#07090c"; L.g.fillRect(0, 0, SPC_K, L.rows); L.end = 0; }   // a new play
  const fresh = Math.min(sp.n, sp.end - L.end);
  if (fresh > 0) {
    const bin = atob(sp.data), rows = sp.rows, first = sp.n - fresh;
    L.g.drawImage(L.off, -fresh, 0);
    const img = L.g.createImageData(fresh, rows);
    for (let c = 0; c < fresh; c++) for (let r = 0; r < rows; r++) {
      const v = bin.charCodeAt((first + c) * rows + r), o = ((rows - 1 - r) * fresh + c) * 4;
      img.data[o] = SPC_LUT[v * 3]; img.data[o + 1] = SPC_LUT[v * 3 + 1]; img.data[o + 2] = SPC_LUT[v * 3 + 2]; img.data[o + 3] = 255;
    }
    L.g.putImageData(img, SPC_K - fresh, 0);
    L.end = sp.end; L.t = performance.now(); L.hop = sp.hop_ms || 20;
  }
}
function drawSpec(kind, cv, cols) {
  const L = SPC.lanes[kind], g = cv.getContext("2d"), W = cv.width, H = cv.height;
  g.fillStyle = "#07090c"; g.fillRect(0, 0, W, H);
  if (!L || !L.end) return false;
  const behind = L.playing ? Math.max(0, SPC_LAG - (performance.now() - L.t) / L.hop) : 0;   // how far the drawn edge trails the newest column
  const sx = SPC_K - behind - cols;
  g.imageSmoothingEnabled = true;
  g.drawImage(L.off, sx, 0, cols, L.rows, 0, 0, W, H);
  return true;
}
function paintScopeMode() {
  document.querySelectorAll(".scopemode button[data-sm]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.sm === SPC.scope));
  document.querySelectorAll(".chmode button").forEach((b) => b.setAttribute("aria-pressed", (b.dataset.ch === "stereo") === scopeLR));
  const ch = document.querySelector(".chmode"); if (ch) ch.hidden = SPC.scope === "spec";
}
document.querySelectorAll(".chmode button").forEach((b) => b.addEventListener("click", () => setScopeLR(b.dataset.ch === "stereo")));
document.querySelectorAll(".scopemode button[data-sm]").forEach((b) => b.addEventListener("click", () => {
  SPC.scope = b.dataset.sm; paintScopeMode();
  try { localStorage.setItem("aa-scope", SPC.scope); } catch (e) { /* private window */ }
  if (SPC.scope === "wave") drawScope(S.status?.scope, S.status?.scope_lr);
}));
paintScopeMode();
(function specLoop() {
  if (!document.hidden) {
    if (view === "make" && SPC.scope === "spec") drawSpec("model", $("#scope"), 150);
    if (view === "listen") {
      [["model", "#lane-model"], ["desk", "#lane-desk"]].forEach(([k, id]) => {
        const lane = $(id), cv = lane.querySelector("canvas"), L = SPC.lanes[k];
        const had = drawSpec(k, cv, 500);
        lane.classList.toggle("live", !!(L && L.playing));
        lane.querySelector(".lanestate").textContent = L && L.playing ? (k === "model" ? `playing ${S.status?.preset || ""} · seed ${S.status?.seed ?? ""}` : "playing") : had ? "stopped" : "not playing";
      });
    }
  }
  requestAnimationFrame(specLoop);
})();

// The scope: a meter on the model path (scope.py). It reads the stream at its layer, after the
// Steer and the units there, once a frame, and changes nothing. The engine keeps the last 5 s; each
// poll brings the newest frames' traces, played out here at one per 40 ms.
const SC = { layers: [], mode: {}, queue: {}, glow: {}, lastFrame: {}, meters: {}, next: 0 };
const SC_COL = { brightness: "#f3a33b", pulse: "#b28cff" };
const sendScopes = throttle(async () => {
  try { const r = await api("/api/scopes", { layers: SC.layers }); SC.layers = r.scopes; } catch (e) { fail(e); }
}, 150);
function addScope() {
  const used = new Set(SC.layers), L = [6, 9, 3, 12, 1, 2, 4, 5, 7, 8, 10, 11].find((x) => !used.has(x));
  SC.layers.push(L); SC.mode[L] = SC.mode[L] || "trace";
  drawStrips(); sendScopes();
}
function scopeEl(L, k) {
  const mode = SC.mode[L] || (SC.mode[L] = "trace");
  const st = h(`<div class="strip scopestrip"><div class="sh"><span class="st" title="Reads the model's stream at its layer, after the Steer and the units there, once a frame; changes nothing and is not saved with sounds">Scope<span class="meterbadge">meter</span></span><button class="spre" title="This scope's menu" aria-label="Scope menu" aria-haspopup="menu">▾</button></div>
    <div class="scopebar"><label class="sl"><span>Layer</span><select class="sel">${Array.from({ length: 12 }, (_, j) => `<option ${j + 1 === L ? "selected" : ""}>${j + 1}</option>`).join("")}</select></label>
    <div class="seg">${[["trace", "Trace", "the stream along its principal directions, the largest first; 0 is the ordinary stream, ±1 a typical swing"], ["bands", "Bands", "how far the stream swings in bands of its principal directions; the line is its ordinary level"], ["time", "Time", "the last 5 s: size against typical (white), the reading along each direction on the Steer's push scale (colours), and how far the stream turns each frame (green)"]].map(([m, l, t]) => `<button data-m="${m}" aria-pressed="${m === mode}" title="${t}">${l}</button>`).join("")}</div></div>
    <canvas class="scopecv" width="464" height="256"></canvas><div class="scoperead"></div></div>`);
  const sm = st.querySelector(".spre");
  sm.addEventListener("click", () => menu(sm, [{ head: "Scope" }, { label: "Remove", danger: true, run: () => { SC.layers.splice(k, 1); drawStrips(); sendScopes(); } }], "cardmenu"));
  st.querySelector("select").addEventListener("change", (e) => {
    const v = +e.target.value;
    if (SC.layers.includes(v)) { info(`a scope already reads layer ${v}`, "bad", 3000); e.target.value = L; return; }
    SC.layers[k] = v; SC.mode[v] = mode; drawStrips(); sendScopes();
  });
  st.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => { SC.mode[L] = b.dataset.m; drawStrips(); }));
  st.dataset.layer = L;
  selectable(st, `scope:${L}`, () => { const j = SC.layers.indexOf(L); if (j >= 0) { SC.layers.splice(j, 1); drawStrips(); sendScopes(); } });
  return st;
}
function adoptMeters(meters) {
  SC.meters = meters || {};
  for (const [L, m] of Object.entries(SC.meters)) {
    const q = (SC.queue[L] = SC.queue[L] || []), last = SC.lastFrame[L] ?? -1;
    if (m.frame < last) SC.lastFrame[L] = -1;                 // a new play
    m.frames.forEach((f, i) => { if (f > (SC.lastFrame[L] ?? -1)) q.push(m.traces[i]); });
    SC.lastFrame[L] = m.frame;
    if (q.length > 12) q.splice(0, q.length - 12);            // behind: drop the oldest
  }
}
function drawScopes(now) {
  const els = document.querySelectorAll("#stripdesk .scopestrip");
  if (!els.length) return;
  const step = now >= SC.next;
  if (step) SC.next = now + 40;
  els.forEach((el) => {
    const L = el.dataset.layer, cv = el.querySelector("canvas"), g = cv.getContext("2d"), W = 232, H = 128, m = SC.meters[L];
    g.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0);
    const mode = SC.mode[L] || "trace", glow = (SC.glow[L] = SC.glow[L] || []);
    if (step && SC.queue[L]?.length) { glow.push(SC.queue[L].shift()); if (glow.length > 9) glow.shift(); }
    g.fillStyle = "#07090c"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "rgba(63,182,217,.13)"; g.lineWidth = 1;
    for (let x = 0; x <= W; x += W / 8) { g.beginPath(); g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, H); g.stroke(); }
    for (let y = 0; y <= H; y += H / 4) { g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); g.stroke(); }
    g.font = "9px ui-monospace, Menlo, monospace"; g.fillStyle = "#5d6472";
    const read = el.querySelector(".scoperead");
    if (!m) {
      g.strokeStyle = "rgba(63,182,217,.5)"; g.beginPath(); g.moveTo(0, H / 2); g.lineTo(W, H / 2); g.stroke();
      g.fillText(S.playing ? "waiting for the first frames" : "reads while the model plays", 6, 12);
      read.textContent = `layer ${L}`;
      return;
    }
    if (mode === "trace") {
      glow.forEach((tr, i) => {
        const a = (i + 1) / glow.length, newest = i === glow.length - 1;
        g.beginPath();
        tr.forEach((z, j) => { const x = (j / (tr.length - 1)) * W, y = H / 2 - (z / 6) * (H / 2 - 4); j ? g.lineTo(x, y) : g.moveTo(x, y); });
        g.strokeStyle = newest ? "#8fe6ff" : `rgba(63,182,217,${(a * 0.45).toFixed(2)})`;
        g.lineWidth = newest ? 1.4 : 1; g.shadowColor = "#3fb6d9"; g.shadowBlur = newest ? 8 : 0; g.stroke(); g.shadowBlur = 0;
      });
      g.fillText("largest directions →", 6, H - 5);
    } else if (mode === "bands") {
      const b = m.bands, n = b.length, bw = W / n, top = 3, yOf = (v) => H - 4 - Math.min(1, Math.log1p(v) / Math.log1p(top)) * (H - 14);
      SC.peak = SC.peak || {}; const pk = (SC.peak[L] = SC.peak[L] || []);
      b.forEach((v, i) => {
        pk[i] = Math.max(v, (pk[i] || 0) * 0.985);
        const y = yOf(v), grad = g.createLinearGradient(0, H, 0, y);
        grad.addColorStop(0, "#1f6f8a"); grad.addColorStop(1, v > 1.5 ? "#f3a33b" : "#3fb6d9");
        g.fillStyle = grad; g.fillRect(i * bw + 1, y, bw - 2, H - 4 - y);
        g.fillStyle = "#e9eaee"; g.fillRect(i * bw + 1, yOf(pk[i]) - 1, bw - 2, 1.5);
      });
      g.strokeStyle = "rgba(233,234,238,.55)"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(0, yOf(1)); g.lineTo(W, yOf(1)); g.stroke(); g.setLineDash([]);
      g.fillStyle = "#5d6472"; g.fillText("ordinary", W - 46, yOf(1) - 3);
    } else {
      const n = m.size.length, X = (i) => (i / Math.max(1, 124)) * W + (W - (n - 1) / 124 * W);
      const line = (arr, f, col, w = 1.2) => { g.beginPath(); arr.forEach((v, i) => { const y = f(v); i ? g.lineTo(X(i), y) : g.moveTo(X(i), y); }); g.strokeStyle = col; g.lineWidth = w; g.stroke(); };
      const mid = H * 0.42, span = H * 0.36;
      g.strokeStyle = "rgba(233,234,238,.25)"; g.beginPath(); g.moveTo(0, mid); g.lineTo(W, mid); g.stroke();
      line(m.size, (v) => mid - (v - 1) * span * 2, "rgba(233,234,238,.8)");
      Object.entries(m.along).forEach(([k, arr]) => line(arr, (v) => mid - (v / 0.8) * span, SC_COL[k] || "#9fb4d9", 1.5));
      line(m.motion, (v) => H - 3 - Math.min(1, v / 0.2) * (H * 0.18), "#4ccf6a", 1);
      g.fillStyle = "#5d6472"; g.fillText("5 s", 4, H - 5); g.fillText("now", W - 22, H - 5);
    }
    const al = Object.entries(m.along).map(([k, a]) => `<span style="color:${SC_COL[k] || "#9fb4d9"}">${esc(k)} ${a[a.length - 1] >= 0 ? "+" : "−"}${Math.abs(a[a.length - 1]).toFixed(2)}</span>`).join(" ");
    read.innerHTML = `layer ${L} · size ${m.size[m.size.length - 1].toFixed(2)}×<br>${al}`;
  });
}
(function scopeLoop(now) { drawScopes(now || 0); requestAnimationFrame(scopeLoop); })();

let unitsFor = null;
setInterval(() => { if (S.engine && S.engine !== unitsFor && S.dirs.length) { unitsFor = S.engine; loadUnits(); } }, 500);

// ------------------------------------------------------------- modulation: the tiles, the editor, the macros
function drawTiles() {
  const box = $("#modstrip");
  if (!box.children.length) {
    for (const id in SRC) {
      const s = SRC[id];
      const el = h(`<button class="mt" data-s="${id}" style="--c:${s.color}" title="${esc(s.label)}: drag onto a knob to link it, or click to assign it to knobs; double-click to edit it"><b>${esc(s.label)}</b><span></span><canvas width="240" height="84"></canvas></button>`);
      el.addEventListener("click", () => { if (el.dragged) { el.dragged = false; return; } if (MOD.on) assign(id); else info("Modulation is written for Magenta RT 2.", "bad"); });
      el.addEventListener("dblclick", () => { MOD.tab = tabOf(s.kind); drawEditor(); });
      dragSource(el, id); hintOn(el);
      box.appendChild(el);
    }
  }
  for (const el of box.children) {
    const id = el.dataset.s, n = MOD.spec.routes.filter((r) => r.src === id).length;
    el.classList.toggle("sel", MOD.assign === id); el.classList.toggle("used", n > 0); el.classList.toggle("off", !MOD.on);
    // the macros' tiles and ENV 2 and 3 show only once they move something or are being assigned
    if (SRC[id].kind === "macro") el.hidden = !n && MOD.assign !== id;
    if (id === "env2" || id === "env3") el.hidden = !n && MOD.assign !== id;
    el.querySelector("span").textContent = n ? `→ ${n}` : "";
  }
}
// Drag and drop: a source's tile dragged over the page carries a small badge of its shape; dropped
// on a knob that modulation can move, it links the source to it (START_SEND, or the link's own) and
// selects the source, so dragging the knob then sets how far it moves it.
function glyph(id) {
  const k = SRC[id].kind, p = MOD.spec.sources[id] || {}, N = 32, W = 30, H = 14;
  let f;
  if (k === "lfo") f = (x) => lfoV({ ...p, phase: 0 }, x / (p.rate_hz || 1)) * 0.5 + 0.5;
  else if (k === "rand") f = (x) => randV({ ...p, smooth: Math.min(p.smooth ?? 0.5, 0.6) }, x * 4 / (p.rate_hz || 1)) * 0.5 + 0.5;
  else if (k === "env") { const L = (p.attack_s || 0) + (p.decay_s || 0) + 4 + (p.release_s || 0); f = (x) => envV(p, x * L, L); }
  else if (k === "steps") { const n = Math.round(p.length || 8); f = (x) => stepsV({ ...p, glide: 0, rate_hz: 1, amount: 1 }, Math.min(x, 0.999) * n) * 0.5 + 0.5; }   // one cycle
  else if (k === "drift") f = (x) => driftV(p, x * 4 / (p.rate_hz || 0.05)) * 0.5 + 0.5;
  else if (k === "chaos") f = (x) => chaosV(p, x * 4 / (p.rate_hz || 0.2)) * 0.5 + 0.5;
  else if (k === "follow") f = (x) => Math.max(0, Math.sin(x * 9) * Math.exp(-x * 1.5));
  else return `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true"><circle cx="15" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6"/><line x1="15" y1="7" x2="15" y2="2.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  const pts = Array.from({ length: N + 1 }, (_, i) => `${((i / N) * W).toFixed(1)},${(H - 1 - f(i / N) * (H - 2)).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
function dragSource(el, id) {
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null, over = null;
    const knobAt = (x, y) => document.elementFromPoint(x, y)?.closest(".knob[data-mod]") || null;
    const move = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        if (!MOD.on) { info("Modulation is written for Magenta RT 2.", "bad"); end(); return; }
        ghost = h(`<div class="modghost" style="--c:${SRC[id].color}">${glyph(id)}<b>${esc(SRC[id].label)}</b></div>`);
        document.body.appendChild(ghost);
        document.body.classList.add("moddrag");
        document.body.style.setProperty("--dragc", SRC[id].color);
      }
      ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 10}px)`;
      const k = knobAt(ev.clientX, ev.clientY);
      if (k !== over) { over?.classList.remove("drophover"); over = k; over?.classList.add("drophover"); }
    };
    const end = () => {
      el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", end);
      ghost?.remove(); document.body.classList.remove("moddrag"); over?.classList.remove("drophover");
    };
    const up = (ev) => {
      const k = ghost ? knobAt(ev.clientX, ev.clientY) : null;
      if (ghost) { el.dragged = true; setTimeout(() => { el.dragged = false; }, 60); }     // the click that ends a drag is not a click
      end();
      if (!k) return;
      const tgt = k.dataset.mod, d = routeDepth(id, tgt) || START_SEND;
      setRoute(id, tgt, d);
      if (MOD.assign !== id) assign(id);
      MODKNOBS.forEach((x) => x.paintMod());
      info(`${SRC[id].label} → ${tgtOf(tgt)?.label || tgt}: depth ${d.toFixed(2)}. Drag the knob to change it; double-click it to remove the link.`, "ok", 6000);
    };
    el.setPointerCapture(e.pointerId);
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", end);
  });
}
function traceTiles() {
  const t = modTime();
  for (const el of $("#modstrip").children) {
    const id = el.dataset.s, c = el.querySelector("canvas"), g = c.getContext("2d"), w = c.width, hh = c.height, col = CSSCOL[SRC[id].kind];
    g.clearRect(0, 0, w, hh);
    if (!MOD.spec.sources[id]) continue;
    const bip = SRC[id].bipolar, win = SRC[id].kind === "env" ? 30 : SRC[id].kind === "drift" ? 40 : 8, N = 120;
    const y = (v) => (bip ? hh / 2 - v * hh * 0.4 : hh * 0.9 - v * hh * 0.8);
    g.fillStyle = col + "22"; g.strokeStyle = col; g.lineWidth = 3;
    g.beginPath();
    for (let i = 0; i <= N; i++) {
      const tt = SRC[id].kind === "env" ? (MOD.playing ? t - win + (i / N) * win : (i / N) * win) : t - win + (i / N) * win;
      const v = srcV(id, tt);
      i ? g.lineTo((i / N) * w, y(v)) : g.moveTo(0, y(v));
    }
    g.stroke();
    g.lineTo(w, bip ? hh / 2 : hh * 0.9); g.lineTo(0, bip ? hh / 2 : hh * 0.9); g.closePath(); g.fill();
  }
}
const SHAPE_ICON = { sine: "M1 6 C4 -2 7 -2 10 6 S16 14 19 6", triangle: "M1 10 L6 2 L14 10 L19 2", square: "M1 10 V2 H10 V10 H19 V2", saw: "M1 10 L10 2 V10 L19 2", ramp: "M1 2 L10 10 V2 L19 10" };
const PARAM = {
  lfo: [["rate_hz", "Rate", 0.01, 4, { log: true, step: 0.01, fmt: (v) => (v < 0.1 ? v.toFixed(3) : v.toFixed(2)) + " Hz" }], ["amount", "Amount", 0, 1, { step: 0.01, fmt: (v) => `${Math.round(v * 100)}%`, tip: "the LFO's amplitude: scales every knob it moves" }], ["phase", "Phase", 0, 1, { step: 0.01 }], ["symmetry", "Symmetry", 0.05, 0.95, { step: 0.01 }], ["smooth", "Smooth", 0, 1, { step: 0.01 }]],
  env: [["attack_s", "Attack", 0, 60, { step: 0.1, fmt: (v) => `${v.toFixed(1)} s` }], ["decay_s", "Decay", 0, 60, { step: 0.1, fmt: (v) => `${v.toFixed(1)} s` }], ["sustain", "Sustain", 0, 1, { step: 0.01 }], ["hold_s", "Hold", 0, 60, { step: 0.1, fmt: (v) => `${v.toFixed(1)} s`, tip: "with Loop on: how long the envelope holds at Sustain before its release" }], ["release_s", "Release", 0, 60, { step: 0.1, fmt: (v) => `${v.toFixed(1)} s`, tip: "with Loop on: the fall from Sustain to zero before the envelope starts again" }]],
  rand: [["rate_hz", "Rate", 0.01, 4, { log: true, step: 0.01, fmt: (v) => (v < 0.1 ? v.toFixed(3) : v.toFixed(2)) + " Hz" }], ["amount", "Amount", 0, 1, { step: 0.01, fmt: (v) => `${Math.round(v * 100)}%`, tip: "the source's amplitude: scales every knob it moves" }], ["smooth", "Smooth", 0, 1, { step: 0.01 }], ["seed", "Seed", 0, 999, { int: true }]],
};
const HZ = (v) => (v < 0.1 ? v.toFixed(3) : v.toFixed(2)) + " Hz", PCT = (v) => `${Math.round(v * 100)}%`, SECS = (v) => (v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);
Object.assign(PARAM, {
  steps: [["rate_hz", "Rate", 0.1, 16, { log: true, step: 0.01, fmt: (v) => `${v.toFixed(2)}/s`, tip: "steps a second" }], ["length", "Length", 2, 16, { int: true, tip: "how many steps before it repeats" }],
    ["glide", "Glide", 0, 1, { step: 0.01, tip: "the share of each step spent easing into the next" }], ["amount", "Amount", 0, 1, { step: 0.01, fmt: PCT, tip: "scales every knob it moves" }]],
  follow: [["attack_s", "Attack", 0.01, 2, { log: true, step: 0.001, fmt: SECS, tip: "how fast it rises with the sound" }], ["release_s", "Release", 0.04, 5, { log: true, step: 0.001, fmt: SECS, tip: "how fast it falls back" }],
    ["floor_db", "Floor", -70, -10, { step: 1, fmt: (v) => `${v.toFixed(0)} dB`, tip: "the level it reads as 0; 30 dB above it reads as 1" }], ["amount", "Amount", 0, 1, { step: 0.01, fmt: PCT, tip: "scales every knob it moves" }]],
  drift: [["rate_hz", "Rate", 0.005, 1, { log: true, step: 0.001, fmt: HZ, tip: "how fast it wanders" }], ["rough", "Roughness", 0, 1, { step: 0.01, tip: "how much faster detail rides on the wander" }],
    ["amount", "Amount", 0, 1, { step: 0.01, fmt: PCT, tip: "scales every knob it moves" }], ["seed", "Seed", 0, 999, { int: true, tip: "another path" }]],
  chaos: [["rate_hz", "Rate", 0.01, 4, { log: true, step: 0.01, fmt: HZ, tip: "how fast it runs along the attractor" }], ["amount", "Amount", 0, 1, { step: 0.01, fmt: PCT, tip: "scales every knob it moves" }],
    ["seed", "Seed", 0, 999, { int: true, tip: "another starting point: another path" }]],
});
const DEFK = { rand: { rate_hz: 2 }, steps: { rate_hz: 2, length: 8, glide: 0, amount: 1 }, follow: { attack_s: 0.05, release_s: 0.5, floor_db: -45, amount: 1 },
  drift: { rate_hz: 0.05, rough: 0.4, amount: 1, seed: 1 }, chaos: { rate_hz: 0.2, amount: 1, seed: 1 } };      // where a kind's default differs from DEF
const DEF = { rate_hz: 0.1, amount: 1, phase: 0, symmetry: 0.5, smooth: 0, attack_s: 4, decay_s: 4, sustain: 0.6, release_s: 4, hold_s: 4, loop: 0, seed: 1 };
function setSrc(id, k, v) { MOD.spec.sources[id][k] = v; sendMod(); }
let editorKnobs = [];
function drawEditor() {
  document.querySelectorAll("#modtabs button").forEach((b) => b.setAttribute("aria-selected", b.dataset.k === MOD.tab));
  const ed = $("#editor");
  ed.innerHTML = ""; editorKnobs = [];
  if (MOD.tab === "macro") { ed.appendChild(h(`<div class="macros-ed" id="macros"></div>`)); drawMacros(); return; }
  const ids = Object.keys(SRC).filter((id) => tabOf(SRC[id].kind) === MOD.tab);
  for (const id of ids) {
    const s = SRC[id], p = MOD.spec.sources[id];
    if (!p) continue;
    const col = h(`<div class="ecol" style="--c:${s.color}"><h4 class="egrab" title="Drag onto a knob to link ${esc(s.label)}, or click to assign it">${esc(s.label)}</h4></div>`);
    {                                                            // the name is a handle, so a source whose tile is hidden can still be linked
      const hd = col.querySelector("h4");
      hd.addEventListener("click", () => { if (hd.dragged) { hd.dragged = false; return; } if (MOD.on) assign(id); });
      dragSource(hd, id); hintOn(hd);
    }
    if (s.kind === "lfo") {
      const sh = h(`<div class="shapes"></div>`);
      for (const k in SHAPE_ICON) {
        const b = h(`<button title="${k}" aria-pressed="${p.shape === k}"><svg viewBox="0 0 20 12" fill="none" stroke="currentColor" stroke-width="1.6"><path d="${SHAPE_ICON[k]}"/></svg></button>`);
        b.addEventListener("click", () => { setSrc(id, "shape", k); drawEditor(); });
        sh.appendChild(b);
      }
      col.appendChild(sh);
    }
    if (s.kind === "env") {
      const sh = h(`<div class="shapes"></div>`);
      const b = h(`<button class="loopbtn" aria-pressed="${!!p.loop}" title="Loop: hold at Sustain for Hold, fall over Release, and start again">Loop</button>`);
      b.addEventListener("click", () => { setSrc(id, "loop", p.loop ? 0 : 1); drawEditor(); });
      sh.appendChild(b); col.appendChild(sh);
    }
    if (s.kind === "follow") {
      const sh = h(`<div class="shapes"></div>`);
      const b = h(`<button class="loopbtn" aria-pressed="${!!+p.invert}" title="Invert: quiet reads high and loud reads low, so the sound getting louder moves a knob down">Invert</button>`);
      b.addEventListener("click", () => { setSrc(id, "invert", +p.invert ? 0 : 1); drawEditor(); });
      sh.appendChild(b); col.appendChild(sh);
    }
    if (s.kind === "chaos") {
      const sh = h(`<div class="shapes"></div>`);
      for (const [k, name] of [["lorenz", "Lorenz"], ["rossler", "Rössler"]]) {
        const b = h(`<button class="loopbtn" aria-pressed="${p.system === k}" title="${name}'s attractor">${name}</button>`);
        b.addEventListener("click", () => { setSrc(id, "system", k); drawEditor(); });
        sh.appendChild(b);
      }
      col.appendChild(sh);
    }
    const g = h(`<canvas class="graph" width="600" height="92" data-g="${id}"></canvas>`);
    col.appendChild(g);
    if (s.kind === "steps") {
      g.classList.add("stepsed"); g.title = "Press and drag to draw the steps; up is positive";
      const at = (e) => { const r = g.getBoundingClientRect(), n = Math.round(p.length);
        const i = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n))), v = Math.max(-1, Math.min(1, 1 - 2 * (e.clientY - r.top) / r.height));
        p[`s${i}`] = Math.round(v * 20) / 20; drawGraphs(); };
      g.addEventListener("pointerdown", (e) => { g.setPointerCapture(e.pointerId); at(e);
        const mv = (ev) => at(ev), up = () => { g.removeEventListener("pointermove", mv); g.removeEventListener("pointerup", up); MOD.touched = Date.now(); sendMod(); drawTiles(); };
        g.addEventListener("pointermove", mv); g.addEventListener("pointerup", up); });
    }
    const kr = h(`<div class="krow"></div>`);
    for (const [k, label, min, max, o] of PARAM[s.kind]) {
      const kn = knob({ label, min, max, reset: (id === "rand2" && k === "rate_hz" ? 0.25 : undefined) ?? DEFK[s.kind]?.[k] ?? DEF[k], get: () => +MOD.spec.sources[id][k], put: (v) => { setSrc(id, k, v); drawGraphs(); }, ...o });
      kr.appendChild(kn); editorKnobs.push(kn);
      if (s.kind === "env" && (k === "hold_s" || k === "release_s")) dimKnob(kn, !p.loop);
    }
    col.appendChild(kr);
    col.appendChild(routesEl(id));
    ed.appendChild(col);
  }
  if (MOD.tab === "env") ed.appendChild(h(`<div class="ecol"><p class="pnote">Each envelope runs from ▶ and holds at its sustain while it plays. ENV 2 and ENV 3 show above once they move something: drag one by its name here. With Loop on, it holds for Hold, falls to zero over Release, and starts again.</p></div>`));
  drawGraphs();
}
function routesEl(id) {
  const box = h(`<div class="routes"></div>`);
  const rs = MOD.spec.routes.filter((r) => r.src === id);
  if (!rs.length) box.appendChild(h(`<div class="noroutes">Not linked. Drag ${esc(SRC[id].label)} onto a knob.</div>`));
  for (const r of rs) {
    const row = h(`<div class="route"><span title="${esc(r.tgt)}">→ ${esc(tgtOf(r.tgt)?.label || r.tgt)}</span><input type="range" min="-1" max="1" step="0.01" value="${r.depth}" aria-label="depth"><i>${r.depth.toFixed(2)}</i><button title="Remove this route">✕</button></div>`);
    const inp = row.querySelector("input");
    inp.addEventListener("input", () => { r.depth = +inp.value; row.querySelector("i").textContent = r.depth.toFixed(2); MOD.touched = Date.now(); MODKNOBS.forEach((k) => k.paintMod()); });
    inp.addEventListener("change", () => setRoute(id, r.tgt, +inp.value));
    row.querySelector("button").addEventListener("click", () => { setRoute(id, r.tgt, 0); drawEditor(); MODKNOBS.forEach((k) => k.paintMod()); });
    box.appendChild(row);
  }
  return box;
}
function drawGraphs() {
  document.querySelectorAll("#editor canvas.graph").forEach((c) => {
    const dpr = window.devicePixelRatio || 1, cw = Math.round(c.clientWidth * dpr), ch = Math.round(c.clientHeight * dpr);
    if (cw > 0 && ch > 0 && (c.width !== cw || c.height !== ch)) { c.width = cw; c.height = ch; }   // drawn at the size shown, so text is not stretched
    const id = c.dataset.g, s = SRC[id], g = c.getContext("2d"), w = c.width, hh = c.height, col = CSSCOL[s.kind];
    const FONT = `${Math.round(10 * dpr)}px ui-monospace, Menlo, monospace`;
    g.lineJoin = "round";
    g.clearRect(0, 0, w, hh);
    g.strokeStyle = "#23272f"; g.lineWidth = 1; g.beginPath(); g.moveTo(0, hh / 2); g.lineTo(w, hh / 2); g.stroke();
    const p = MOD.spec.sources[id];
    const cyc = p.attack_s + p.decay_s + (p.hold_s ?? 4) + p.release_s;
    if (s.kind === "steps") {
      const n = Math.round(p.length), bw = w / 16;
      for (let i = 0; i < 16; i++) { const v = +p[`s${i}`], y0 = hh / 2, y1 = hh / 2 - v * hh * 0.42;
        g.fillStyle = i < n ? col : "#2a2e37"; g.fillRect(i * bw + 3, Math.min(y0, y1), bw - 6, Math.max(2, Math.abs(y1 - y0))); }
      g.fillStyle = "#5a606d"; g.font = FONT; g.textAlign = "right"; g.fillText(`${n} steps · ${(n / p.rate_hz).toFixed(1)} s`, w - 6, hh - 4); g.textAlign = "left";
      return;
    }
    if (s.kind === "follow") {
      const H = MOD.folHist, t1 = H.length ? H[H.length - 1][0] : 0;
      g.strokeStyle = col; g.lineWidth = 2 * dpr; g.beginPath();
      H.filter((q) => q[0] >= t1 - 20).forEach((q, i) => { const x = w - ((t1 - q[0]) / 20) * w, y = hh * 0.92 - q[1] * hh * 0.84; i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke(); g.fillStyle = "#5a606d"; g.font = FONT; g.fillText(H.length ? "the last 20 s" : "reads the sound while it plays", 6 * dpr, 13 * dpr);
      return;
    }
    const span = s.kind === "lfo" ? 1 / p.rate_hz : s.kind === "rand" ? 8 / p.rate_hz / 2 : s.kind === "drift" || s.kind === "chaos" ? Math.min(240, 4 / p.rate_hz)
      : p.loop ? Math.max(4, 2 * cyc) : Math.max(8, p.attack_s + p.decay_s + 4);
    const len = null, N = 400;
    const y = (v) => (s.bipolar ? hh / 2 - v * hh * 0.42 : hh * 0.92 - v * hh * 0.84);
    g.strokeStyle = col; g.lineWidth = 2 * dpr; g.beginPath();
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * span, v = s.kind === "lfo" ? lfoV({ ...p, phase: p.phase }, t) : s.kind === "rand" ? randV(p, t) : s.kind === "drift" ? driftV(p, t)
        : s.kind === "chaos" ? chaosV(p, t) : envV(p, t, len);
      i ? g.lineTo((i / N) * w, y(v)) : g.moveTo(0, y(v));
    }
    g.stroke();
    g.fillStyle = "#5a606d"; g.font = FONT;
    g.fillText(s.kind === "lfo" ? "one cycle" : s.kind === "env" ? `${span.toFixed(0)} s` : `${span.toFixed(1)} s`, 6 * dpr, 13 * dpr);
  });
}
document.querySelectorAll("#modtabs button").forEach((b) => b.addEventListener("click", () => { MOD.tab = b.dataset.k; drawEditor(); }));
let macroEls = [];
function drawMacros() {
  const box = $("#macros");
  macroEls = [];
  if (!box) return;
  box.innerHTML = "";
  for (const id of ["m1", "m2", "m3", "m4"]) {
    const p = MOD.spec.sources[id];
    if (!p) continue;
    const el = h(`<div class="macro"></div>`);
    const grab = h(`<button class="mgrab" type="button" style="--c:${SRC[id].color}" title="Drag onto a knob to link ${SRC[id].label}, or click to assign it">${esc(SRC[id].label)}</button>`);
    grab.addEventListener("click", () => { if (grab.dragged) { grab.dragged = false; return; } if (MOD.on) assign(id); });
    dragSource(grab, id); hintOn(grab);
    el.appendChild(grab);
    const kn = knob({ label: "", min: 0, max: 1, step: 0.01, reset: 0, get: () => +MOD.spec.sources[id].value, put: (v) => setSrc(id, "value", v), fmt: (v) => v.toFixed(2), tip: `${SRC[id].label}: one knob moving every control routed from it` });
    el.appendChild(kn); macroEls.push(kn);
    const nm = h(`<input value="${esc(p.name || SRC[id].label)}" aria-label="${SRC[id].label} name" maxlength="24">`);
    nm.addEventListener("change", () => { setSrc(id, "name", nm.value); });
    el.appendChild(nm);
    const n = MOD.spec.routes.filter((r) => r.src === id).length;
    el.appendChild(h(`<div class="mcount">${n ? `moves ${n} control${n > 1 ? "s" : ""}` : "not routed"}</div>`));
    el.appendChild(routesEl(id));
    box.appendChild(el);
  }
}
let modKey = "";
function adoptMod(spec) {
  if (!spec || holding || Date.now() - MOD.touched < 800) return;
  const k = JSON.stringify(spec);
  if (k === modKey) return;
  const shape = JSON.stringify([Object.keys(spec.sources), spec.routes.map((r) => [r.src, r.tgt])]);
  const was = JSON.stringify([Object.keys(MOD.spec.sources), MOD.spec.routes.map((r) => [r.src, r.tgt])]);
  MOD.spec = JSON.parse(k); modKey = k;
  if (shape !== was || !$("#editor").children.length) { drawEditor(); drawMacros(); }
  else { editorKnobs.forEach((x) => x.paint()); macroEls.forEach((x) => x.paint()); drawGraphs(); }
  drawTiles(); MODKNOBS.forEach((x) => x.paint());
}
function animate() {
  if (view === "make" && !document.hidden) {
    traceTiles();
    MODKNOBS.forEach((k) => { if (k.isConnected) k.paintMod(); });
    if (MOD.spec.routes.some((r) => r.tgt.startsWith("dose:"))) drawXY();
  }
  setTimeout(() => requestAnimationFrame(animate), 40);
}

// the panels' switches: Steer and Model layers off bypass them, keeping their settings
const SW = { steer: true, layers: true, touched: 0 };
function paintSwitches() {
  for (const [id, on, pn] of [["#pw-steer", SW.steer, "#steercard"], ["#pw-layers", SW.layers, "#pn-bend"], ["#pw-fx", S.master?.fx_on !== false, "#pn-fx"], ["#pw-ins", S.master?.ins_on !== false, "#pn-ins"]]) {
    $(id).classList.toggle("on", on); $(id).setAttribute("aria-pressed", on); $(pn).classList.toggle("bypassed", !on);
  }
  $("#steercard").title = SW.steer ? "" : "Steer is off: every push plays at 0. Its light turns it back on, with the pushes as you left them.";
}
function foldSteer(f) {
  $("#steercard").classList.toggle("folded", f);
  $("#steerfold").textContent = f ? "›" : "‹"; $("#steerfold").setAttribute("aria-expanded", String(!f));
  $("#steerfold").title = f ? "Unfold Steer" : "Fold Steer to a narrow strip; it keeps playing";
  try { localStorage.setItem("aa-steer-fold", f ? "1" : ""); } catch (e) { /* storage blocked */ }
}
$("#steerfold").addEventListener("click", () => foldSteer(!$("#steercard").classList.contains("folded")));
flowLink($("#steercard"), "steer");
try { if (localStorage.getItem("aa-steer-fold")) foldSteer(true); } catch (e) { /* storage blocked */ }
$("#pw-steer").addEventListener("click", async () => {
  SW.steer = !SW.steer; SW.touched = Date.now(); paintSwitches();
  try { await api("/api/control", { steer_on: SW.steer }); info(SW.steer ? "Steer on" : "Steer off: every push plays at 0", "", 2000); } catch (e) { fail(e); }
});
$("#pw-fx").addEventListener("click", () => {
  const on = S.master.fx_on === false;
  S.master.fx_on = on; paintSwitches(); sendMaster({ fx_on: on });
  info(on ? "Effects on" : "Effects off: the model's sound passes by the chain, which keeps its effects", "", 2000);
});
$("#pw-ins").addEventListener("click", () => {
  const on = S.master.ins_on === false;
  S.master.ins_on = on; paintSwitches(); sendMaster({ ins_on: on });
  info(on ? `${ROWLABEL} on` : `${ROWLABEL} off: only the model plays; the cards keep their settings`, "", 2000);
});
$("#inslabel").textContent = ROWLABEL;
// the folded Sources strip's meter: what the row adds, -60 to -6 dBFS RMS up its height, falling back slowly
// The sound card: say which output a take plays on, and if the card stops asking for sound mid-take (the output changed
// or was unplugged), say so and offer Reconnect, which opens it again on the output the system has now.
// In plugin mode the output is the plugin: a stall means the host has stopped reading, and there is no Reconnect.
const AUD = { was: false, busy: false };
function paintAudio(s) {
  const a = s.audio, box = $("#audiowarn");
  if (PLUGIN) {
    const stalled = !!(s.playing && a?.stalled);
    if (box.hidden === !stalled) return;
    box.hidden = !stalled;
    if (stalled) box.querySelector(".aw-t").textContent = "The plugin has stopped reading the sound. Check that the Abliterator track in Live is on and its device is active.";
    return;
  }
  if (s.playing && !AUD.was && a?.device) info(`Playing on ${a.device}${a.changed ? ": the output has changed since the last ▶" : ""}`, "", 4000);
  AUD.was = !!s.playing;
  const stalled = !!(s.playing && a?.stalled);
  if (box.hidden === !stalled) return;
  box.hidden = !stalled;
  if (stalled) box.querySelector(".aw-t").textContent = `The sound has stopped reaching ${a.device || "the sound card"}: the output may have changed or been unplugged. Plug it back in, or choose an output in System Settings, Sound, then reconnect.`;
}
$("#audiowarn .aw-go").addEventListener("click", async () => {
  if (AUD.busy) return;
  AUD.busy = true; info("Reconnecting to the sound card…", "", 3000);
  try {
    const r = await api("/api/audio/reconnect", {});
    $("#audiowarn").hidden = true;
    info(r.playing ? `Reconnected: playing on ${r.device}` : "Not playing: press ▶ to play on the current output", "", 4000);
  } catch (e) { fail(e); }
  AUD.busy = false;
});
// Sources and Effects each fold to a narrow strip with a meter of what the row changes (-60 to -6 dBFS RMS, falling back slowly)
const ROWM = { ins: 0, fx: 0 };
function paintInsMeter(s) {
  for (const [k, el] of [["ins", "#insmeter"], ["fx", "#fxmeter"]]) {
    const lv = s.playing && s.stages && s.stages[`${k}_level`] != null ? s.stages[`${k}_level`] : -120;
    ROWM[k] = Math.max(Math.max(0, Math.min(1, (lv + 60) / 54)), ROWM[k] * 0.8);
    const n = Math.round(ROWM[k] * 10);
    document.querySelectorAll(`${el} i`).forEach((c, j) => c.classList.toggle("on", j < n));
  }
}
const FOLDS = { ins: ["#pn-ins", "#insfold", "aa-ins-fold", () => ROWLABEL, "they keep playing"], fx: ["#pn-fx", "#fxfold", "aa-fx-fold", () => "Effects", "they keep working"] };
function foldRow(k, f) {
  const [pn, btn, store, label, note] = FOLDS[k];
  $(pn).classList.toggle("folded", f);
  const b = $(btn); b.textContent = f ? "›" : "‹"; b.setAttribute("aria-expanded", String(!f));
  b.title = f ? `Unfold ${label()}` : `Fold ${label()} to a narrow strip; ${note}`;
  try { localStorage.setItem(store, f ? "1" : ""); } catch (e) { /* storage blocked */ }
}
const foldIns = (f) => foldRow("ins", f);
for (const k of Object.keys(FOLDS)) {
  $(FOLDS[k][1]).addEventListener("click", () => foldRow(k, !$(FOLDS[k][0]).classList.contains("folded")));
  try { if (localStorage.getItem(FOLDS[k][2])) foldRow(k, true); } catch (e) { /* storage blocked */ }
}
$("#pw-layers").addEventListener("click", async () => {
  SW.layers = !SW.layers; SW.touched = Date.now(); paintSwitches();
  try { const r = await api("/api/chain", { lines: U.chain.filter((c) => c.on).map(lineOf), on: SW.layers }); showChainErrors(r.report || []); info(SW.layers ? "Model layers on" : "Model layers off: the model plays without vector bending", "", 2000); } catch (e) { fail(e); }
});

// the host's changes to the plugin's parameters, taken into the page's state at the next poll whatever was touched
// last, so the next thing sent carries them; a knob being dragged is not repainted, and the pad not while dragged
// a program change from the plugin: the server has chosen the preset (its prompt, sampling and directions), so the menu
// shows it and the seed is its first, as choosing it here does, with nothing sent back
function takeProgram(g) {
  if (PROG.n === g.n) return;
  const first = PROG.n === null;
  PROG.n = g.n;
  if (first || !S.presets.some((p) => p.id === g.preset)) return;
  $("#preset").value = g.preset; pickPreset(false);
  info(`program ${g.program}: ${S.preset.name}`, "", 2000);
}
function takeHost(p) {
  if (HOST.n === null || p.n < HOST.n) { HOST.n = p.n; return; }      // the first status (adopted whole below), or a new engine
  if (p.n === HOST.n) return;
  const was = HOST.n, v = p.values, fresh = (id) => (p.host_at?.[id] || 0) > was && v[id] != null;
  HOST.n = p.n;
  let mod = false;
  ["m1", "m2", "m3", "m4"].forEach((m, i) => { if (fresh(`macro${i + 1}`) && MOD.spec.sources[m]) { MOD.spec.sources[m].value = v[`macro${i + 1}`]; mod = true; } });
  if (mod) { macroEls.forEach((k) => k.paint()); MODKNOBS.forEach((k) => k.paint()); drawTiles(); }
  const [xn, yn] = p.axes || [], d = {};
  if (xn && fresh("steer_x")) d[xn] = v.steer_x;
  if (yn && fresh("steer_y")) d[yn] = v.steer_y;
  if (Object.keys(d).length && !dragging) { Object.assign(S.doses, d); drawXY(); paintDoses(); }
  if (fresh("strength")) S.sampling.guidance = v.strength;
  if (fresh("temperature")) S.sampling.temperature = v.temperature;
  if (fresh("strength") || fresh("temperature")) engKnobs.forEach((k) => k.paint?.());
  if (fresh("volume")) { S.master.volume = v.volume; outKnobs.forEach((k) => k.paint?.()); hdrVol?.paint(); }
}

// polling the engine
const ms = (v) => (v === null || v === undefined ? "–" : `${Math.round(v)} ms`);
let dirsKnown = 0;
async function poll() {
  let s;
  try { s = await api("/api/status"); }
  catch (e) {
    $("#modelchip").innerHTML = `<span class="busy">the server is not answering</span>`;
    setTimeout(poll, S.playing ? 120 : 250);
    return;
  }
  // each part runs on its own: a fault in one is reported (pageError) and the others still run
  const part = (name, fn) => { try { fn(); } catch (e) { console.error(name, e); pageError(`${name}: ${e.message}`); } };
  part("engine", () => {
      S.status = s; S.statusAt = performance.now();
      if (s.engines) {
        drawEngine(s);
        refreshSettings(s);
      }
      const sl = s.model?.steer_layer;
      if (sl != null && (sl !== S.steerLayer || $("#steercard .sat").textContent !== "")) {
        const moved = sl !== S.steerLayer;
        S.steerLayer = sl;
        $("#steercard .sat").textContent = "";
        $("#steercard .st").title = `Steer adds a direction to the model's stream at layer ${sl}, scaled by the stream's size and the push: h + |h| · push · d. Its Layer knob moves it.`;
        if (moved && !holding) buildDoses();
      }
      if (s.engine !== S.engine) {
        S.engine = s.engine; dirsKnown = -1;
        $("#mg-only").hidden = s.engine !== "musicgen";
        engKnobs.forEach((k) => (k.hidden = s.engine !== "mrt2")); sampPair.hidden = s.engine !== "mrt2";
        speedPair.hidden = s.engine !== "mrt2";
      }
      MOD.on = s.engine === "mrt2" && s.state === "ready";
      S.playing = !!s.playing;
      MOD.playing = !!s.playing;
      if (s.playing) { MOD.t0 = s.seconds; MOD.tAt = performance.now(); }
      if (s.playing && s.mod_values && s.mod_values.follow != null) {      // the Follower's values come from the engine
        MOD.folHist.push([s.seconds, s.mod_values.follow]);
        while (MOD.folHist.length && MOD.folHist[0][0] < s.seconds - 60) MOD.folHist.shift();
      } else if (!s.playing && MOD.folHist.length) MOD.folHist = [];
      if (s.mod) adoptMod(s.mod);
      if (Date.now() - SW.touched > 800 && "steer_on" in s) { SW.steer = s.steer_on !== false; SW.layers = s.layers_on !== false; paintSwitches(); }
  });
  part("knobs", () => {
      if (s.params) takeHost(s.params);
      takeProgram(s.program || { n: 0 });
      if (s.doses && !dragging && !pendingDoses && !holding && Date.now() - dosesTouched > 400) {
        const changed = Object.keys(s.doses).some((k) => (S.doses[k] || 0) !== s.doses[k]);
        if (changed) { Object.assign(S.doses, s.doses); drawXY(); paintDoses(); }
      }
      if (s.sampling && Date.now() - samplingTouched > 400) { S.sampling = { ...s.sampling }; if (!holding) engKnobs.forEach((k) => k.paint?.()); }
      paintKey();
      if (s.master && Date.now() - masterTouched > 400) { S.master = { ...s.master }; if (!holding) { for (const k of [...outKnobs, hdrVol, ...widenKnobs, ...outToggles, ...dynKnobs, ...dynToggles, speedKnob]) k.paint?.(); } }
      paintVolWarn();
  });
  part("effects", () => {
      if (s.master?.fx) { if (!Object.keys(PFX.types).length && !PFX.loading) { PFX.loading = true; loadFx(); } else { adoptFx(s.master.fx); adoptFx(s.master.ins || [], PINS); } }
  });
  part("patches", paintPatch);
  part("readout", () => {
      if (!holding) leadKnob.paint();
      {
        const b = S.status.lead_boost || 0, set = (S.status.lead || 2) * S.frameMs;
        leadKnob.classList.toggle("boosted", b > 0);
        leadKnob.querySelector(".kv").title = b ? `${set} ms set, +${b * S.frameMs} ms added by the engine after a step ran long` : "";
      }
      if (s.frame_ms) S.frameMs = s.frame_ms;
      const name = s.model?.model_id || (s.engines || []).find((e) => e.id === s.engine)?.label || "";
      $("#modelchip").innerHTML = s.error ? `<span class="busy">${esc(s.error)}</span>` : s.freezing ? `<span class="busy">freezing ${s.freezing[0]} / ${s.freezing[1]} frames</span>` : (s.playing || s.state === "ready") ? "" : `<span class="busy">${/^Please wait/.test(s.state) ? "" : esc(name) + ": "}${esc(s.state)}</span>${progressBar(s.progress)}`;
      if (s.model) $("#modelinfo").textContent = `${s.model.dtype} · ${s.model.sample_rate / 1000} kHz ${s.model.channels === 2 ? "stereo" : "mono"}`;
      const L = s.latency || { measured_ms: [] };
      // the line under the waveform says one or two words; the figures are in its tip and in Settings
      const ro = $("#readout");
      if (s.playing) {
        const dropped = s.underruns > (S.lastUnderruns ?? s.underruns);
        S.lastUnderruns = s.underruns;
        if (dropped) S.dropAt = Date.now();
        const recent = Date.now() - (S.dropAt || 0) < 3000;
        ro.innerHTML = recent ? `<span class="bad">Dropouts</span>` : "Playing";
        ro.title = `A step takes ${s.step_ms_p50?.toFixed(1) ?? "–"} ms (${s.step_ms_p95?.toFixed(1) ?? "–"} at worst) of its ${S.frameMs}; ${s.underruns ?? 0} dropout${s.underruns === 1 ? "" : "s"} in ${s.seconds?.toFixed(0) ?? "–"} s; a move heard after ${L.measured_ms.length ? L.measured_ms.map(Math.round).join(", ") + " ms" : "–"}`;
        engMeter.set(s.level || 0, s.level_lr, s.peak_lr); hdrMeter.set(s.level || 0, s.level_lr, s.peak_lr);
      } else {
        S.lastUnderruns = undefined;
        const st = String(s.state || "");
        if (s.error) { ro.innerHTML = `<span class="bad">Error</span>`; ro.title = s.error; engMeter.set(0); hdrMeter.set(0); }
        else ro.textContent = st === "ready" ? "Ready" : /^loading/.test(st) ? "Loading" : /^measuring/.test(st) ? "Measuring" : /^(embedding|making)/.test(st) ? "Preparing" : st === "stopped" ? "Stopped" : st;
        if (!s.error) ro.title = st === "ready" ? `A move is heard about ${ms(L.declared_first_ms)} after it is made` : st;
        engMeter.set(0); hdrMeter.set(0);
      }
  });
  part("scope and meters", () => {
      if (SPC.scope !== "spec") { newScope(s.scope, s.scope_lr); if (!s.playing) drawScope(s.scope, s.scope_lr); }
      drawField(s.field);
      OM.set(s);
      drawDoseHist(s); ST.set(s); DYN.set(s); paintFxLeds(s); paintInsMeter(s); paintSpeedModes(); paintAudio(s);
  });
  part("unit displays", () => paintActivity(s));
  part("Signal path", () => { drawFlow(s); lvStatus(s); });
  part("Listen and status line", () => {
      if (s.meters) adoptMeters(s.meters);
      adoptSpec("model", s.spec, s.playing);
      if (Date.now() > infoUntil) { $("#infotext").textContent = MOD.assign ? assignText() : ""; $("#infotext").className = ""; }
      $("#infostatus").textContent = s.playing ? `model: ${s.seconds.toFixed(0)} s, ${s.underruns} dropout${s.underruns === 1 ? "" : "s"}` : `model: ${s.state}`;
      transport();
  });
  try {
    if (s.state === "ready" && dirsKnown <= 0) { await loadPresets(); dirsKnown = S.dirs.length; listSessions(); }
  } catch (e) { pageError(`presets: ${e.message}`); }
  setTimeout(poll, S.playing ? 120 : 250);            // quicker while playing, so the waveform, meters and stereo field keep up
}

// ================================================================ THE BROWSER: saved clips
const SND = { list: [], fresh: null, playing: null };
function drawSounds() {
  const q = $("#brsearch").value.trim().toLowerCase();
  const list = SND.list.filter((s) => !q || `${s.name} ${s.preset} ${s.strips.join(" ")}`.toLowerCase().includes(q));
  $("#nsounds").textContent = SND.list.length ? SND.list.length : "";
  const box = $("#sounds");
  box.innerHTML = list.length ? "" : `<div class="br-none">${SND.list.length ? "No clip matches." : (PLUGIN ? "None yet. Clips are recorded on the Abliterator page outside Live." : "None yet. Record with ◉, or save the last seconds.")}</div>`;
  for (const s of list) {
    const strips = s.strips.length ? ` · ${s.strips.length} strip${s.strips.length > 1 ? "s" : ""}` : "";
    const el = h(`<div class="snd ${s.id === SND.fresh ? "fresh" : ""}" draggable="true" data-id="${esc(s.id)}" title="${esc(s.name)}\n${esc(s.preset || "")} · seed ${s.seed} · ${fmtDur(s.seconds)}${s.frozen ? " · frozen" : ""}${s.strips.length ? "\n" + esc(s.strips.join("\n")) : ""}\nDouble-click for its figures and exports; drag onto a track in the Session.">
      <button class="aud ${SND.playing === s.id ? "on" : ""}" title="Listen" aria-label="Listen">${SND.playing === s.id ? "■" : "▶"}</button>
      <span class="sl1"><span class="sname">${esc(s.name)}</span><span class="smeta">${fmtDur(s.seconds)} · ${s.frozen ? "❄" : "◉"} ${esc(fmtMade(s.made, true))}${strips}</span></span>
      <span class="sx"><a href="/api/sounds/${esc(s.id)}.wav" download="${esc(fileName(s.name))}.wav" title="Download the Output 1-2 version as a WAV" aria-label="Download">⤓</a><button data-a="ren" title="Rename">✎</button><button data-a="del" title="Delete (moved to the trash folder)">✕</button></span></div>`);
    el.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/x-sound", s.id); e.dataTransfer.effectAllowed = "copy"; });
    el.querySelector(".aud").addEventListener("click", () => audition(s.id));
    el.addEventListener("dblclick", (e) => { if (!e.target.closest("button, a")) openSound(s); });
    el.querySelector('[data-a="ren"]').addEventListener("click", async () => {
      const n = prompt("Name", s.name); if (n === null) return;
      try { SND.list = (await api(`/api/sounds/${s.id}`, { name: n })).sounds; drawSounds(); refreshDesk(); } catch (e) { fail(e); }
    });
    el.querySelector('[data-a="del"]').addEventListener("click", async () => {
      if (!confirm(PLUGIN ? `Delete “${s.name}”? It is moved to data/snapshots/trash/.` : `Delete “${s.name}”? It is taken off every track and moved to data/snapshots/trash/.`)) return;
      try { const r = await api(`/api/sounds/${s.id}/delete`, {}); SND.list = r.sounds; D.state = r.desk; drawSounds(); showDesk(); } catch (e) { fail(e); }
    });
    box.appendChild(el);
  }
}
// a length as minutes and seconds (0:08, 5:43), with tenths under ten seconds (0:01.5)
const fmtDur = (sec) => {
  const t = Math.max(0, +sec || 0);
  if (t < 10 && Math.abs(t - Math.round(t)) > 0.05) return `0:0${t.toFixed(1)}`;
  const n = Math.round(t);
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
};
// when a sound was made, from the library's "20261115 22:55": "15 Nov 2026, 22:55"
// short drops this year's year, for the browser's narrow rows ("28 Nov, 17:33")
const fmtMade = (m, short = false) => {
  const x = /^(\d{4})(\d{2})(\d{2}) (\d{2}:\d{2})/.exec(m || "");
  if (!x) return m || "";
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+x[2] - 1];
  return short && +x[1] === new Date().getFullYear() ? `${+x[3]} ${mon}, ${x[4]}` : `${+x[3]} ${mon} ${x[1]}, ${x[4]}`;
};
const fileName = (n) => n.replace(/[\/\\:*?"<>|]+/g, "-").trim() || "sound";
// Each clip plays through a new Audio element: on one shared element, Safari 27.2 cancelled plays started from the
// clip window (AbortError), and a new element for each play does not. The Tune grid keeps its own (#audition).
let CLIP = null;
function audition(id) {
  if (SND.playing === id && CLIP) { CLIP.pause(); SND.playing = null; drawSounds(); return; }
  if (CLIP) CLIP.pause();
  $("#audition").pause();
  const a = CLIP = new Audio(`/api/sounds/${id}.wav`);
  a.addEventListener("ended", () => { if (CLIP === a) { SND.playing = null; drawSounds(); } });
  a.play().catch(fail); SND.playing = id; drawSounds();
}
$("#brsearch").addEventListener("input", drawSounds);

// the sound window, on a double click: the sound drawn, its figures (/api/sounds/<id>/analysis) and exports
const SWIN = { src: "heard", a: null, s: null, fmts: null, fmt: "wav24", norm: "none", raf: 0 };
const fmtDb = (v, u = "dB") => (v === null || v === undefined ? "–" : Math.abs(v) < 0.05 ? `0.0 ${u}` : `${v > 0 ? "+" : ""}${(+v).toFixed(1)} ${u}`);
const fmtHz = (v) => (v === null || v === undefined ? "–" : v >= 1000 ? `${(v / 1000).toFixed(2)} kHz` : `${Math.round(v)} Hz`);
async function openSound(s, src) {
  const box = $("#sndwin"), body = box.querySelector(".sndbody");
  SWIN.s = s; SWIN.src = src || "heard";
  box.querySelector(".uht").innerHTML = `<input class="sw-nm" value="${esc(s.name)}" aria-label="Name" title="Rename: type, then Enter" spellcheck="false"><span>${esc(fmtMade(s.made))}</span>`;
  const nm = box.querySelector(".sw-nm");
  const rename = async () => {
    const n = nm.value.trim();
    if (!n || n === SWIN.s.name || nm._busy === n) { if (!n) nm.value = SWIN.s.name; return; }
    nm._busy = n;
    try {
      SND.list = (await api(`/api/sounds/${encodeURIComponent(s.id)}`, { name: n })).sounds; drawSounds(); refreshDesk();
      SWIN.s = SND.list.find((q) => q.id === s.id) || { ...SWIN.s, name: n };
      nm.value = SWIN.s.name;
      if (SWIN.a) { SWIN.a.name = SWIN.s.name; const dl = $("#sndwin .sw-dl"); if (dl) dl.download = dl.download.replace(/^.*(\.[a-z0-9]+)$/, `${fileName(SWIN.s.name)}$1`); }
    } catch (e) { fail(e); nm.value = SWIN.s.name; }
    nm._busy = null;
  };
  nm.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); rename(); nm.blur(); } else if (e.key === "Escape") { e.stopPropagation(); nm.value = SWIN.s.name; nm.blur(); } });
  nm.addEventListener("blur", rename);
  if (box.hidden) { box._opener = document.activeElement; box.hidden = false; }
  box.querySelector(".sethead .sw-ex").innerHTML = "";
  // the window at once, with what the list already knows; the drawings and figures follow
  body.innerHTML = `<div class="sw-bar"><button class="sw-play" title="Listen">${SND.playing === s.id ? "■" : "▶"}</button>
    <span class="sw-note">${fmtDur(s.seconds)} · reading the sound…</span></div>
    <canvas class="sw-wave"></canvas><canvas class="sw-spec"></canvas>`;
  body.querySelector(".sw-play").addEventListener("click", () => audition(s.id));
  try {
    if (!SWIN.fmts) SWIN.fmts = await api("/api/sounds/formats");
    SWIN.a = await api(`/api/sounds/${encodeURIComponent(s.id)}/analysis?src=${SWIN.src}`);
  } catch (e) { body.innerHTML = `<p class="sw-note">${esc(e.message)}</p>`; return; }
  drawSoundWin();
  box.querySelector(".sndclose").focus();
}
// where an export goes, asked before it runs: the app's save panel, a browser's own, or (without either) a download
// at the end. Then the export runs on the server as a job, with its progress drawn in the window's top bar.
const SAVEP = { n: 0, wait: {} };
window.__savePanel = (id, path) => { const r = SAVEP.wait[id]; delete SAVEP.wait[id]; if (r) r(path); };
function askWhere(name, ext) {
  const mh = window.webkit?.messageHandlers?.savePanel;
  if (!mh) return Promise.resolve(undefined);                    // no panel here
  const id = ++SAVEP.n;
  return new Promise((res) => { SAVEP.wait[id] = res; mh.postMessage({ id, name, ext }); });
}
async function exportClip(a) {
  const ex = $("#sndwin .sethead .sw-ex"), x = SWIN.fmts.formats.find((q) => q.key === SWIN.fmt), ext = x ? x.ext : "wav";
  const name = `${fileName(SWIN.s.name)}.${ext}`;
  let dest = await askWhere(name, ext), handle = null;
  if (dest === null) return;                                     // the panel was cancelled
  if (dest === undefined && window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: name }); } catch (e) { return; }
  }
  const prog = ex.querySelector(".sw-prog"), bar = prog.querySelector("i"), txt = prog.querySelector(".sw-prog-t"), btn = ex.querySelector(".sw-dl");
  const show = (f, t) => { bar.style.width = `${Math.round(f * 100)}%`; txt.textContent = t; };
  btn.hidden = true; prog.hidden = false; show(0, "Exporting 0%");
  try {
    let job = await api(`/api/sounds/${encodeURIComponent(a.id)}/export`, { fmt: SWIN.fmt, src: a.source, norm: SWIN.norm, dest: dest || null });
    while (job.state === "running") {
      show(job.progress, `Exporting ${Math.round(job.progress * 100)}%`);
      await new Promise((r) => setTimeout(r, 150));
      job = await api(`/api/jobs/${job.id}`);
    }
    if (job.state !== "done") throw new Error(job.error || "the export failed");
    if (!dest) {
      show(1, "Saving…");
      const blob = await (await fetch(`/api/jobs/${job.id}/file`)).blob();
      if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); }
      else { const u = URL.createObjectURL(blob), l = Object.assign(document.createElement("a"), { href: u, download: name }); l.click(); setTimeout(() => URL.revokeObjectURL(u), 60000); }
    }
    show(1, `Saved ${job.file}`);
    info(`exported “${job.file}”${dest ? ` to ${dest.replace(/\/[^/]*$/, "")}` : ""}`, "ok");
    if (dest && window.webkit?.messageHandlers?.reveal) {
      txt.innerHTML = `Saved ${esc(job.file)} <button class="sw-reveal" title="Show in Finder">Show</button>`;
      txt.querySelector(".sw-reveal").addEventListener("click", () => window.webkit.messageHandlers.reveal.postMessage(dest));
    }
    setTimeout(() => { if (prog.isConnected) { prog.hidden = true; btn.hidden = false; } }, 6000);
  } catch (e) { fail(e); prog.hidden = true; btn.hidden = false; }
}
function closeSound() {
  const box = $("#sndwin");
  if (box.hidden) return;
  box.hidden = true; cancelAnimationFrame(SWIN.raf);
  const id = SWIN.s?.id;                                // closing the window stops its clip
  if (CLIP && SND.playing && SND.playing === id) { CLIP.pause(); SND.playing = null; drawSounds(); }
  if (box._opener && box._opener.isConnected) box._opener.focus();
}
function drawSoundWin() {
  const a = SWIN.a, body = $("#sndwin .sndbody"), L = a.level, st = a.stereo, sp = a.spectrum, r = a.recipe, f = a.file;
  const dl = (rows) => `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
  const pair = (arr, u) => arr.map((v) => fmtDb(v, u)).join(" · ");
  body.innerHTML = `
    <div class="sw-bar">
      <button class="sw-play" title="Listen">${SND.playing === a.id ? "■" : "▶"}</button>
      ${a.has_heard ? `<button data-src="heard" aria-pressed="${a.source === "heard"}" title="Output 1-2: after the effects, the output section and Speed, as it was played, with the Volume fades kept and its loudest Volume setting at full level">Output 1-2</button><button data-src="model" aria-pressed="${a.source === "model"}" title="Pre-Effect: the model's own audio, before the effects, the output section and Speed">Pre-Effect</button>` : ""}
      <span class="sw-note">${fmtDur(f.seconds)} · ${f.sample_rate / 1000} kHz · ${f.channels === 2 ? "stereo" : `${f.channels} ch`} · ${esc(f.format)} · ${(f.bytes / 1048576).toFixed(1)} MB</span>
    </div>
    <canvas class="sw-wave" title="Click to listen from there"></canvas>
    <canvas class="sw-spec" title="Click to listen from there"></canvas>
    <div class="sw-cap"><span>0:00</span><span>left over right, drawn to the peak; spectrogram 30 Hz to 20 kHz, log scale, top 90 dB</span><span>${fmtDur(f.seconds)}</span></div>
    <div class="sw-grid">
      <h4>Level and loudness</h4>
      ${dl([["Peak, L · R", pair(L.peak_dbfs_ch, "dBFS")], ["True peak", fmtDb(L.true_peak_dbtp, "dBTP")], ["RMS, L · R", pair(L.rms_dbfs_ch, "dBFS")], ["Crest factor", fmtDb(L.crest_db)]])}
      ${dl([["Integrated", fmtDb(L.integrated_lufs, "LUFS")], ["Short-term max", fmtDb(L.short_term_max_lufs, "LUFS")], ["Momentary max", fmtDb(L.momentary_max_lufs, "LUFS")], ["Loudness range", L.lra_lu === null ? "–" : `${L.lra_lu.toFixed(1)} LU`]])}
      ${dl([["Clipped samples", L.clipped_samples], ["Silent 40 ms frames", `${(L.silent_share * 100).toFixed(1)}%`], ["DC offset, L · R", L.dc_offset.map((v) => v.toExponential(1)).join(" · ")]])}
      <h4>Stereo and spectrum</h4>
      ${st.correlation === undefined ? dl([["Channels", f.channels]]) : dl([["Correlation", st.correlation === null ? "–" : st.correlation.toFixed(2)], ["Side against mid", fmtDb(st.side_mid_db)], ["Balance, L against R", fmtDb(st.balance_db)], ["Summed to mono", fmtDb(st.mono_sum_db)]])}
      ${dl([["Centroid", fmtHz(sp.centroid_hz)], ["85% roll-off", fmtHz(sp.rolloff85_hz)], ["Flatness", sp.flatness.toFixed(3)], ["Flux", sp.flux.toFixed(2)]])}
      <div><canvas class="sw-ltas"></canvas><div class="sw-cap"><span>40 Hz</span><span>long-term spectrum</span><span>20 kHz</span></div></div>
      <h4>How it was made</h4>
      ${dl([["Preset", esc(r.preset || "–")], ["Prompt", esc(r.prompt || "–")], ["Seed", r.seed ?? "–"], ["Model", esc(r.model || r.engine || "–")]])}
      ${dl([["Speed", r.speed && +r.speed !== 1 ? `${(+r.speed).toFixed(2)}× ${esc(r.speed_mode || "")}` : "1×"], ["Model frames", r.frames ? `${r.frames[0]} to ${r.frames[1]}, ${fmtDur(r.model_seconds)}` : "–"], ["Moves", r.moves], ["Made with", r.made_with ? `Abliterator ${esc(r.made_with)}` : "–"]])}
      ${r.strips.length ? `<div style="grid-column: 1 / -1"><dl><dt>Model layers</dt><dd>${r.strips.length}</dd></dl><ul class="sw-strips">${r.strips.map((x) => `<li>${esc(x.length > 160 ? `${x.slice(0, 160)}…` : x)}</li>`).join("")}</ul></div>` : ""}
    </div>`;
  const ex = $("#sndwin .sethead .sw-ex");                // the export, in the top bar beside ✕
  ex.innerHTML = `<select class="sw-fmt" aria-label="Format">${SWIN.fmts.formats.map((x) => `<option value="${x.key}"${x.key === SWIN.fmt ? " selected" : ""}>${esc(x.label)}</option>`).join("")}</select>
    <select class="sw-norm" aria-label="Level" title="Loudness targets are integrated LUFS (ITU-R BS.1770-4), kept under −1 dBTP">${SWIN.fmts.norms.map((x) => `<option value="${x.key}"${x.key === SWIN.norm ? " selected" : ""}>${esc(x.label)}</option>`).join("")}</select>
    <button class="sw-dl" title="Asks where to save, then exports the ${a.source === "heard" ? "Output 1-2" : "Pre-Effect"} version; 16-bit and MP3 are dithered">⤓ Export</button>
    <span class="sw-prog" hidden><span class="sw-bar-o"><i></i></span><span class="sw-prog-t"></span></span>`;
  const upd = () => { SWIN.fmt = ex.querySelector(".sw-fmt").value; SWIN.norm = ex.querySelector(".sw-norm").value; };
  ex.querySelector(".sw-dl").addEventListener("click", () => exportClip(a));
  ex.querySelector(".sw-fmt").addEventListener("change", upd);
  ex.querySelector(".sw-norm").addEventListener("change", upd);
  upd();
  body.querySelectorAll("[data-src]").forEach((b) => b.addEventListener("click", () => openSound(SWIN.s, b.dataset.src)));
  body.querySelector(".sw-play").addEventListener("click", () => audition(a.id));
  const seek = (e) => {
    const cv = e.currentTarget, t = ((e.clientX - cv.getBoundingClientRect().left) / cv.clientWidth) * f.seconds;
    if (SND.playing !== a.id) audition(a.id);
    const au = CLIP;
    const go = () => { au.currentTime = Math.max(0, Math.min(f.seconds, t)); };
    if (au.readyState >= 1) go(); else au.addEventListener("loadedmetadata", go, { once: true });
  };
  body.querySelector(".sw-wave").addEventListener("click", seek);
  body.querySelector(".sw-spec").addEventListener("click", seek);
  drawLtas(body.querySelector(".sw-ltas"), sp.ltas);
  cancelAnimationFrame(SWIN.raf);
  let last = "";
  const tick = () => {                                  // redrawn only when the playhead moves or the window is resized
    if ($("#sndwin").hidden) return;
    const wv = body.querySelector(".sw-wave"), t = SND.playing === a.id && CLIP ? CLIP.currentTime : null;
    const key = `${t}|${wv.clientWidth}`;
    if (key !== last) {
      last = key;
      drawWave(wv, a.envelope, t, f.seconds);
      drawSwSpec(body.querySelector(".sw-spec"), a.spectrogram, t, f.seconds);
      body.querySelector(".sw-play").textContent = SND.playing === a.id ? "■" : "▶";
    }
    SWIN.raf = requestAnimationFrame(tick);
  };
  tick();
}
function fitCanvas(cv) {
  const d = window.devicePixelRatio || 1, w = Math.round(cv.clientWidth * d), h = Math.round(cv.clientHeight * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  return cv.getContext("2d");
}
function playhead(g, cv, t, secs) {
  if (t === null) return;
  const x = (t / secs) * cv.width;
  g.fillStyle = "#f3a33b"; g.fillRect(Math.round(x), 0, Math.max(1, Math.round(window.devicePixelRatio || 1)), cv.height);
}
function drawWave(cv, env, t, secs) {
  const g = fitCanvas(cv);
  if (!env._off || env._off.width !== cv.width || env._off.height !== cv.height) {     // drawn once at this size
    const off = document.createElement("canvas"); off.width = cv.width; off.height = cv.height;
    paintWave(off, env); env._off = off;
  }
  g.clearRect(0, 0, cv.width, cv.height); g.drawImage(env._off, 0, 0);
  playhead(g, cv, t, secs);
}
function paintWave(cv, env) {
  const g = cv.getContext("2d"), w = cv.width, hh = cv.height, nc = env.max.length, lane = hh / nc;
  const pk = Math.max(1e-6, ...env.max.flat(), ...env.min.flat().map((v) => -v));   // drawn to the sound's own peak
  g.clearRect(0, 0, w, hh);
  for (let c = 0; c < nc; c++) {
    const hi = env.max[c], lo = env.min[c], n = hi.length, mid = lane * c + lane / 2, k = ((lane / 2) * 0.92) / pk;
    g.strokeStyle = "#1c2028"; g.beginPath(); g.moveTo(0, mid); g.lineTo(w, mid); g.stroke();
    g.fillStyle = c ? "#3fb6d9" : "#5ec8e8";
    for (let x = 0; x < w; x++) {
      const i = Math.min(n - 1, Math.floor((x / w) * n)), y1 = mid - hi[i] * k, y2 = mid - lo[i] * k;
      g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
  }
}
function drawSwSpec(cv, sp, t, secs) {
  const g = fitCanvas(cv);
  if (!sp._img || sp._img.width !== sp.cols) {
    const off = document.createElement("canvas"); off.width = sp.cols; off.height = sp.rows;
    const og = off.getContext("2d"), img = og.createImageData(sp.cols, sp.rows);
    for (let c = 0; c < sp.cols; c++) for (let r = 0; r < sp.rows; r++) {
      const v = sp.data[c][r], o = ((sp.rows - 1 - r) * sp.cols + c) * 4;
      img.data[o] = SPC_LUT[v * 3]; img.data[o + 1] = SPC_LUT[v * 3 + 1]; img.data[o + 2] = SPC_LUT[v * 3 + 2]; img.data[o + 3] = 255;
    }
    og.putImageData(img, 0, 0); sp._img = off;
  }
  g.imageSmoothingEnabled = false;
  g.drawImage(sp._img, 0, 0, cv.width, cv.height);
  playhead(g, cv, t, secs);
}
function drawLtas(cv, ltas) {
  const g = fitCanvas(cv), w = cv.width, hh = cv.height, top = Math.max(...ltas), n = ltas.length, bw = w / n;
  g.clearRect(0, 0, w, hh);
  ltas.forEach((v, i) => {
    const y = Math.max(0, Math.min(1, (v - (top - 60)) / 60)) * (hh - 2);
    g.fillStyle = "#c9a227"; g.fillRect(i * bw + 1, hh - y, Math.max(1, bw - 2), y);
  });
}
$("#sndwin .sndclose").addEventListener("click", closeSound);
$("#sndwin").addEventListener("click", (e) => { if (e.target.id === "sndwin") closeSound(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSound(); });
async function pollSounds() {
  try {
    const r = await api("/api/sounds");
    const key = JSON.stringify(r.sounds.map((s) => [s.id, s.name]));
    if (key !== SND.key) { SND.key = key; SND.list = r.sounds; drawSounds(); }
  } catch (e) { /* the status poll reports a dead server */ }
  setTimeout(pollSounds, 2000);
}
async function listSessions() {
  if (PLUGIN) return;
  try {
    const j = await api("/api/sessions");
    $("#sessions").innerHTML = j.sessions.slice(0, 12).map((n) => `<div class="br-item"><a href="/api/sessions/${esc(n)}.wav" download title="The model's output">${esc(n)}</a><a class="minor" href="/api/sessions/${esc(n)}.post.wav" download title="After the master">post</a></div>`).join("") || `<div class="br-none">None yet. Stop saves the session.</div>`;
  } catch (e) { /* not yet */ }
}
async function listExports() {
  if (PLUGIN) return;
  try {
    const j = await api("/api/exports");
    $("#exports").innerHTML = j.exports.slice(0, 16).map((n) => `<div class="br-item"><a href="/api/exports/${esc(n)}.wav" download>${esc(n)}</a><a class="minor" href="/api/exports/${esc(n)}.json" download>recipe</a></div>`).join("") || `<div class="br-none">None yet.</div>`;
  } catch (e) { /* not yet */ }
}

// ================================================================ SESSION
const FX = [["highpass_hz", "HP", (v) => `${Math.round(v)}`, 1], ["lowpass_hz", "LP", (v) => `${(v / 1000).toFixed(1)}k`, 100],
  ["delay_ms", "Delay", (v) => `${Math.round(v)}`, 1], ["delay_feedback", "Fdbk", (v) => v.toFixed(2), 0.01], ["delay_mix", "D mix", (v) => v.toFixed(2), 0.01],
  ["reverb_size", "Size", (v) => v.toFixed(2), 0.01], ["reverb_mix", "R mix", (v) => v.toFixed(2), 0.01], ["gain_db", "Gain", (v) => `${v.toFixed(1)}`, 0.5]];
const flushMix = throttle(() => api("/api/desk/mix", { mix_volume: D.state.mix_volume }).catch(fail), 40);
const D = { state: null, sessKey: null, mixBuilt: false, ctl: [], meters: [], touched: {} };
// a track fader's travel, as a console's: 0 dB about a quarter of the way down, more room around it
const LEVEL_TAPER = [[0, -60], [0.1, -50], [0.2, -40], [0.31, -30], [0.43, -20], [0.57, -10], [0.67, -5], [0.77, 0], [0.87, 5], [0.96, 10], [1, 12]];
const LEVEL_TICKS = [[10, "10"], [5, "5"], [0, "0"], [-5, "5"], [-10, "10"], [-20, "20"], [-30, "30"], [-40, "40"], [-50, "50"], [-60, "∞"]];
async function deskCall(path, body = {}) { try { D.state = await api(path, body); showDesk(); } catch (e) { fail(e); } }
// A track's moves go through throttle (40 ms). The answer is not adopted, since it may be older than
// what is on the page: the poll brings the desk's state once the track rests.
const trackPending = {}, trackFlush = {};
function sendTrack(i, body) {
  const t = D.state.tracks[i];
  if (body.fx) Object.assign(t.fx, body.fx); else Object.assign(t, body);
  D.touched[i] = Date.now();
  const pend = trackPending[i] || (trackPending[i] = {});
  if (body.fx) pend.fx = { ...(pend.fx || {}), ...body.fx };
  Object.assign(pend, { ...body, fx: pend.fx });
  if (!pend.fx) delete pend.fx;
  (trackFlush[i] || (trackFlush[i] = throttle(() => {
    const b = trackPending[i]; trackPending[i] = {};
    api(`/api/desk/track/${i}`, b).then(() => { D.touched[i] = Date.now(); }).catch(fail);
  }, 40)))();
}

function drawSession() {
  const st = D.state, grid = $("#sess");
  grid.innerHTML = "";
  for (const t of st.tracks) {
    const col = h(`<div class="scol" data-t="${t.i}"><div class="shd"><span title="${esc(t.name)}">${esc(t.name)}</span><i class="lp" title="${t.loop ? "Clips loop: click to play them once" : "Clips play once: click to loop them"}">${t.loop ? "↻ loop" : "→ once"}</i></div></div>`);
    col.querySelector(".lp").addEventListener("click", async () => { await api(`/api/desk/track/${t.i}`, { loop: !t.loop }).then((r) => { D.state = r; showDesk(); }).catch(fail); });
    t.clips.forEach((c, k) => {
      const on = t.live && t.current === k;
      const el = h(`<button class="clip ${t.current === k ? "cur" : ""} ${on ? "live" : ""}" title="${esc(c.label)}: ${on ? "click to stop" : "click to start"}"><b>${esc(c.label)}</b><span>${c.seconds ?? ""} s</span><span class="cx" title="Take off this track">✕</span><i class="pg"></i></button>`);
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("cx")) { deskCall(`/api/desk/track/${t.i}`, { remove_clip: k }); return; }
        deskCall(on ? `/api/desk/track/${t.i}/stop` : `/api/desk/track/${t.i}/trigger`, on ? {} : { clip: k });
      });
      col.appendChild(el);
    });
    const add = h(`<button class="slot" title="Put a saved clip on this track">+</button>`);
    add.addEventListener("click", () => menu(add, SND.list.length ? [{ head: `Onto ${t.name}` }, ...SND.list.slice(0, 40).map((s) => ({ label: s.name, sub: `${fmtDur(s.seconds)} · ${s.frozen ? "frozen" : "saved while playing"}`, run: () => putSound(t.i, s.id) }))]
      : [{ head: "No clips yet" }, { label: "Make some first", sub: "In ☰ Synth, record with ◉", disabled: true }]));
    col.appendChild(add);
    const stop = h(`<button class="slot stop" title="Stop this track">■</button>`);
    stop.disabled = !t.live;
    stop.addEventListener("click", () => deskCall(`/api/desk/track/${t.i}/stop`));
    col.appendChild(stop);
    col.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("text/x-sound")) { e.preventDefault(); col.classList.add("over"); } });
    col.addEventListener("dragleave", () => col.classList.remove("over"));
    col.addEventListener("drop", (e) => { e.preventDefault(); col.classList.remove("over"); const id = e.dataTransfer.getData("text/x-sound"); if (id) putSound(t.i, id); });
    grid.appendChild(col);
  }
}
async function putSound(ti, sid) { deskCall(`/api/desk/track/${ti}/add`, { sound: sid }); }
function progress() {
  for (const t of D.state.tracks) {
    if (!t.live || t.current === null) continue;
    const el = document.querySelectorAll(`.scol[data-t="${t.i}"] .clip`)[t.current];
    if (el) el.style.setProperty("--p", `${(100 * t.pos_s) / Math.max(0.01, t.len_s)}%`);
  }
}

let mixMeter = null;
function buildMix() {
  const st = D.state, desk = $("#mixdesk");
  desk.innerHTML = ""; D.ctl = []; D.meters = [];
  for (const t of st.tracks) {
    const T = () => D.state.tracks[t.i];
    const el = h(`<div class="strip"><div class="sh"><span class="sn">${t.i + 1}</span><input class="tname" aria-label="track name"></div></div>`);
    const nm = el.querySelector(".tname");
    nm.value = t.name;
    nm.addEventListener("change", () => sendTrack(t.i, { name: nm.value }));
    D.ctl.push({ paint: () => { if (document.activeElement !== nm) nm.value = T().name; } });
    const pan = knob({ label: "Pan", min: -1, max: 1, step: 0.01, reset: 0, get: () => T().fx.pan, put: (v) => sendTrack(t.i, { fx: { pan: v } }), fmt: (v) => (Math.abs(v) < 0.005 ? "C" : `${v < 0 ? "L" : "R"}${Math.round(Math.abs(v) * 100)}`) });
    el.appendChild(pan); D.ctl.push(pan);
    const row = h(`<div class="tgrow"></div>`);
    for (const [k, lab, cls] of [["mute", "M", "m"], ["solo", "S", "s"]]) {
      const b = toggle(lab, () => T()[k], (v) => sendTrack(t.i, { [k]: v }), cls);
      b.title = k === "mute" ? "Mute" : "Solo"; row.appendChild(b); D.ctl.push(b);
    }
    const x = h(`<button class="tg" title="Export this track or its clip, before or after its effects">⤓</button>`);
    x.addEventListener("click", () => menu(x, [{ head: `Export ${T().name}` },
      ...[["clip_pre", "Clip, before Sources and effects", "the sound as the model made it"], ["clip_post", "Clip, after effects", `with a ${3} s tail`], ["track_pre", "Track, before Sources and effects", "looped to the mix length"], ["track_post", "Track, after effects", "looped, with level and pan"]]
        .map(([w, l, s]) => ({ label: l, sub: s, disabled: T().current === null, run: () => doExport({ what: w, track: t.i }) }))]));
    row.appendChild(x);
    el.appendChild(row);
    const fx = h(`<details class="hostfx"><summary>Effects <i></i></summary><div class="krow"></div></details>`);
    for (const [k, lab, fmt, step] of FX) {
      const [lo, hi] = st.fx_ranges[k];
      const kn = knob({ label: lab, min: lo, max: hi, step, reset: st.fx_defaults[k], get: () => T().fx[k], put: (v) => sendTrack(t.i, { fx: { [k]: v } }), fmt });
      fx.querySelector(".krow").appendChild(kn); D.ctl.push(kn);
    }
    D.ctl.push({ paint: () => { const f = T().fx, on = f.delay_mix > 0 || f.reverb_mix > 0 || f.highpass_hz > 20.5 || f.lowpass_hz < 19999 || f.gain_db !== 0; fx.querySelector("summary i").textContent = on ? "●" : ""; } });
    el.appendChild(fx);
    const lv = fader({ label: "Level", min: -60, max: 12, step: 0.5, reset: 0, taper: LEVEL_TAPER, ticks: LEVEL_TICKS, meter: () => T().peak,
      get: () => T().level_db, put: (v) => sendTrack(t.i, { level_db: v }), fmt: (v) => (v <= -60 ? "−∞ dB" : `${v.toFixed(1)} dB`) });
    el.appendChild(lv); D.ctl.push(lv); D.meters.push(lv);
    desk.appendChild(el);
  }
  const mx = h(`<div class="strip"><div class="sh"><span class="st">Mix</span></div><div class="badge">bus</div></div>`);
  const lim = toggle("Limiter", () => D.state.limit, (v) => { D.state.limit = v; api("/api/desk/mix", { limit: v }).catch(fail); });
  lim.title = "Limiter on the mix: the output section's peak limiter (since 0.7.6), at -0.3 dBFS, the same gain on both sides, holding for 80 ms and letting go over 250 ms; below the ceiling the mix passes untouched, so a track with a strong bass does not squash the others";
  const vol = fader({ label: "Mix", min: 0, max: 1.5, step: 0.01, reset: 0.8, meter: () => D.state.peak,
    ticks: [[1.5, "1.5"], [1.25, ""], [1, "1"], [0.75, ""], [0.5, ".5"], [0.25, ""], [0, "0"]], get: () => D.state.mix_volume, put: (v) => { D.state.mix_volume = v; D.touched.mix = Date.now(); flushMix(); }, fmt: (v) => v.toFixed(2) });
  const xm = h(`<button class="tg" title="Export the mix: every track that would be heard, through the bus">⤓ Mix</button>`);
  xm.addEventListener("click", () => doExport({ what: "mix" }));
  mx.appendChild(lim); mx.appendChild(xm); mx.appendChild(vol);
  D.ctl.push(lim, vol); D.meters.push(vol);
  desk.appendChild(mx);
  mixMeter = meter("MIX");
  desk.appendChild(mixMeter);
  D.mixBuilt = true;
}
function showDesk() {
  const st = D.state;
  if (!st || PLUGIN) return;
  if (!D.mixBuilt) buildMix();
  const key = JSON.stringify(st.tracks.map((t) => [t.name, t.clips, t.current, t.live, t.loop]));
  if (key !== D.sessKey) { D.sessKey = key; drawSession(); }
  progress();
  if (!holding) D.ctl.forEach((c) => c.paint());
  D.meters.forEach((m) => m.meter());
  mixMeter?.set(st.level || 0, st.level_lr);
  transport();
  const live = st.tracks.filter((t) => t.live).length;
  if (view === "session" || live) $("#infostatus").textContent = `tracks: ${live} playing` + (st.latency_ms ? ` · ${st.latency_ms} ms out` : "");
}
async function refreshDesk() { if (PLUGIN) return; try { D.state = await api("/api/desk"); showDesk(); } catch (e) { /* reported by the status poll */ } }
async function pollDesk() {
  try {
    const st = await api("/api/desk");
    adoptSpec("desk", st.spec, (st.tracks || []).some((t) => t.live));
    const recent = Object.entries(D.touched).some(([, t]) => Date.now() - t < 400);
    if (!recent) D.state = st; else if (D.state) { D.state.level = st.level; D.state.level_lr = st.level_lr; D.state.peak = st.peak; D.state.tracks.forEach((t, i) => Object.assign(t, { live: st.tracks[i].live, peak: st.tracks[i].peak, pos_s: st.tracks[i].pos_s, len_s: st.tracks[i].len_s, clips: st.tracks[i].clips, current: st.tracks[i].current })); }
    showDesk();
  } catch (e) { /* reported by the status poll */ }
  setTimeout(pollDesk, D.state?.playing ? 200 : 700);
}
$("#dplay").addEventListener("click", () => deskCall("/api/desk/play"));
$("#dstop").addEventListener("click", () => deskCall("/api/desk/stop"));
async function doExport(body) {
  try {
    const r = await api("/api/desk/export", body);
    info(`exported ${r.export} (${fmtDur(r.seconds)}, peak ${r.peak.toFixed(2)})`, "ok");
    listExports();
  } catch (e) { fail(e); }
}

// ================================================================ TUNE: the listening grid
const T = { grid: null, ctl: null };
const unitTitle = (id) => U.units.find((u) => u.id === id)?.title || id;
const unitParam = (id, key) => (key === "at" ? "placement" : U.units.find((u) => u.id === id)?.params.find((q) => q.key === key)?.label || key);
const ctlLabel = (k) => k.startsWith("unit:") ? `${unitTitle(k.split(":")[1])} · ${unitParam(k.split(":")[1], k.split(":")[2])}` : (k.startsWith("dose:") ? `Steer: ${S.dirs.find((d) => d.name === k.slice(5))?.title || k.slice(5)}` : { guidance: "Strength", temperature: "Temperature", top_k: "Top-k" }[k] || k);
async function loadTune() {
  try { T.grid = await api("/api/calibration/grid"); } catch (e) { fail(e); return; }
  const ks = Object.keys(T.grid.controls);
  if (!ks.length) { $("#tunegrid").innerHTML = `<tr><td class="note">No measurements yet: run bench/sweep.py, then calibrate.</td></tr>`; return; }
  if (!T.ctl || !ks.includes(T.ctl)) T.ctl = ks[0];
  $("#tunemade").textContent = T.grid.made ? `measured ${T.grid.made}` : "";
  const mk = ks.filter((k) => !k.startsWith("unit:")), uk = ks.filter((k) => k.startsWith("unit:"));
  $("#tunetabs").innerHTML = mk.map((k) => `<button class="b small ${k === T.ctl ? "primary" : ""}" data-k="${esc(k)}">${esc(ctlLabel(k))}${T.grid.controls[k].ears ? " ✓" : ""}</button>`).join(" ")
    + (uk.length ? ` <select id="tuneunit" class="b small ${T.ctl.startsWith("unit:") ? "primary" : ""}"><option value="">Model layers…</option>${uk.map((k) => `<option value="${esc(k)}" ${k === T.ctl ? "selected" : ""}>${esc(ctlLabel(k))}${T.grid.controls[k].ears ? " ✓" : ""}</option>`).join("")}</select>` : "");
  $("#tuneunit")?.addEventListener("change", (e) => { if (e.target.value) { T.ctl = e.target.value; loadTune(); } });
  drawTune();
}
$("#tunetabs").addEventListener("click", (e) => { const k = e.target.closest("button")?.dataset.k; if (k) { T.ctl = k; loadTune(); } });
const fmtV = (v) => (Math.abs(v) < 1e-9 ? "0" : String(+v.toFixed(3)));
const showV = (k, v) => (k.endsWith(":at") && v === -1 ? "all" : fmtV(v));
function drawTune() {
  const c = T.grid.controls[T.ctl], vals = c.values, [lo, hi] = c.range;
  const presets = Object.keys(c.presets);
  const folder = T.ctl.replace(":", "-");
  let html = `<tr><th></th>${vals.map((v) => `<th class="${v === c.default ? "def" : ""}">${showV(T.ctl, v)}</th>`).join("")}</tr>`;
  for (const pid of presets) {
    const fl = T.grid.floor?.[pid];
    html += `<tr><th class="tpn" title="${fl ? `the music varies by itself: two seeds at the defaults differ by ${fl.timbre_db} dB of spectrum and ${fl.level_range_db} dB of level` : ""}">${esc(S.presets.find((x) => x.id === pid)?.name || pid)}</th>`;
    for (const m of c.presets[pid]) {
      const seed = (S.presets.find((x) => x.id === pid)?.seeds || [1])[0];
      const cls = m.broken.length ? "broken" : c.kind === "placement" || (m.value >= lo - 1e-9 && m.value <= hi + 1e-9) ? "in" : "out";
      const tip = `${ctlLabel(T.ctl)} ${fmtV(m.value)} on ${pid}\nlevel ${m.level_db >= 0 ? "+" : ""}${m.level_db} dB, spectrum moved ${m.timbre_db} dB${fl ? ` (seeds alone: ${fl.timbre_db})` : ""}\nbrightness ${Math.round(m.centroid_hz)} Hz, noisiness ${m.flatness}${m.broken.length ? "\n" + m.broken.join("; ") : ""}`;
      html += `<td><button class="tc ${cls} ${m.value === c.default ? "def" : ""}" data-src="/api/calibration/clip/${folder}/${pid}-s${seed}-${fmtV(m.value)}.flac" title="${esc(tip)}"><b>${m.level_db == null ? "–" : (m.level_db >= 0 ? "+" : "") + Math.round(m.level_db)}</b><i>${m.timbre_db == null ? "" : m.timbre_db.toFixed(0)}</i></button></td>`;
    }
    html += "</tr>";
  }
  $("#tunegrid").innerHTML = html;
  const fixed = c.kind === "placement" || !c.safe;
  ["#tunelo", "#tunehi", "#tunesave", "#tuneclear"].forEach((q) => ($(q).hidden = fixed));
  $("#tunenote").textContent = T.ctl.startsWith("unit:")
    ? `Each cell is three seconds of a preset with ${unitTitle(T.ctl.split(":")[1])} at that setting (its other settings at their defaults here). The figures are the level, and how far the spectrum moved with the level taken out, both against the same preset with no unit. Red: the measures found it broken.${c.kind === "placement" ? " The unit's card marks the placements that break with ⚠." : ""}${c.moved_default ? ` VAU's default (${fmtV(c.vau_default)}) breaks the sound here; the default is now ${fmtV(c.default)}.` : ""}`
    : "Each cell is three seconds of a preset with this control at that setting, and everything else at its default. Click to listen. Red: the measures found it broken. Dim: outside the knob's range now. The figures are the level, and how far the spectrum moved with the level taken out, both against the default.";
  if (fixed) { $("#tunefloor").textContent = ""; return; }
  const below = vals.filter((v) => v <= c.default && v >= c.safe[0]), above = vals.filter((v) => v >= c.default && v <= c.safe[1]);
  $("#tunelo").innerHTML = below.map((v) => `<option ${Math.abs(v - lo) < 1e-9 ? "selected" : ""}>${fmtV(v)}</option>`).join("");
  $("#tunehi").innerHTML = above.map((v) => `<option ${Math.abs(v - hi) < 1e-9 ? "selected" : ""}>${fmtV(v)}</option>`).join("");
  const fl = Object.values(T.grid.floor || {});
  $("#tunefloor").textContent = fl.length ? `Seeds alone move the spectrum about ${(fl.reduce((a, f) => a + f.timbre_db, 0) / fl.length).toFixed(1)} dB: a smaller figure is the music varying by itself.` : "";
}
$("#tunegrid").addEventListener("click", (e) => {
  const b = e.target.closest(".tc"); if (!b) return;
  const a = $("#audition");
  if (CLIP) { CLIP.pause(); if (SND.playing) { SND.playing = null; drawSounds(); } }
  document.querySelectorAll(".tc.playing").forEach((x) => x.classList.remove("playing"));
  if (a.dataset.cur === b.dataset.src && !a.paused) { a.pause(); return; }
  a.src = b.dataset.src; a.dataset.cur = b.dataset.src; a.play().catch(fail); b.classList.add("playing");
});
$("#tunesave").addEventListener("click", async () => {
  try { const r = await api("/api/calibration/ears", { control: T.ctl, lo: +$("#tunelo").value, hi: +$("#tunehi").value }); Object.assign(CAL, r); info(`${ctlLabel(T.ctl)}: the knob now keeps to ${$("#tunelo").value} to ${$("#tunehi").value}`, "ok"); buildDoses(); engKnobs.forEach((k) => k.paint()); loadTune(); }
  catch (e) { fail(e); }
});
$("#tuneclear").addEventListener("click", async () => {
  try { const r = await api("/api/calibration/ears", { control: T.ctl, clear: true }); Object.assign(CAL, r); buildDoses(); engKnobs.forEach((k) => k.paint()); loadTune(); } catch (e) { fail(e); }
});

// ------------------------------------------------------------- start
setView(view);
drawTiles(); drawEditor();
loadPresets().catch(() => {});
loadMine();
poll(); pollSounds();
if (!PLUGIN) { pollDesk(); listExports(); }
requestAnimationFrame(animate);


// ------------------------------------------------------------- settings: the model's data, and about
const SET = { tab: "model", data: null };
const kv = (rows) => `<dl>${rows.filter((r) => r[1] !== undefined && r[1] !== null && r[1] !== "").map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
function sparkline(vals) {
  if (!vals || !vals.length) return "";
  const w = 600, hh = 46, mx = Math.max(...vals), mn = Math.min(...vals);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${hh - 4 - ((v - mn) / (mx - mn || 1)) * (hh - 8)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${w} ${hh}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="#d9aa3f" stroke-width="2"/></svg>`;
}
// Settings, Storage: Sessions and Exports, cleared into a trash folder of their own (nothing erased), and the trash
// emptied for good only after a second question
const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} kB` : `${b} B`);
async function drawStorage(box) {
  box.innerHTML = `<p>Reading…</p>`;
  let d;
  try { d = await api("/api/storage"); } catch (e) { box.innerHTML = `<p>${esc(e.message)}</p>`; return; }
  if (SET.tab !== "storage") return;
  const what = { sessions: ["Sessions", "Each take you recorded from (◉ or Save last), whole: its sound and its recipe"], exports: ["Exports", "The mixes and tracks exported from Session"] };
  box.innerHTML = Object.entries(what).map(([k, [name, note]]) => `<h4>${name}</h4><p class="setnote">${note}.</p>` + kv([["Files", d[k].files], ["Size", fmtBytes(d[k].bytes)], ["In its trash", fmtBytes(d[k].trash_bytes)]])
    + `<div class="setrow"><button type="button" class="setbtn" data-clear="${k}" ${d[k].files ? "" : "disabled"}>Clear ${name.toLowerCase()}</button>`
    + `<button type="button" class="setbtn danger" data-empty="${k}" ${d[k].trash_bytes ? "" : "disabled"}>Empty trash</button></div>`).join("")
    + `<p class="setnote">Clear moves the files into data/sessions/trash/ or data/exports/trash/, so they can still be taken back; it does not free space. Empty trash erases that folder for good.</p>`;
  box.querySelectorAll("[data-clear]").forEach((b) => b.addEventListener("click", async () => {
    const k = b.dataset.clear, [name] = what[k];
    if (!confirm(`Clear ${name.toLowerCase()}? ${d[k].files} files (${fmtBytes(d[k].bytes)}) go into data/${k}/trash/, where they can still be taken back.`)) return;
    try { const r = await api("/api/storage/clear", { what: k }); info(`${name}: ${r.moved} files moved to ${r.to || "trash"}`, "", 4000); } catch (e) { fail(e); }
    drawStorage(box);
  }));
  box.querySelectorAll("[data-empty]").forEach((b) => b.addEventListener("click", async () => {
    const k = b.dataset.empty, [name] = what[k];
    if (!confirm(`Empty the ${name.toLowerCase()} trash? This erases ${fmtBytes(d[k].trash_bytes)} for good: it cannot be undone.`)) return;
    try { const r = await api("/api/storage/empty", { what: k }); info(`${name} trash emptied: ${fmtBytes(r.freed)} freed`, "", 4000); } catch (e) { fail(e); }
    drawStorage(box);
  }));
}
function drawSettings() {
  if (PLUGIN && SET.tab === "storage") SET.tab = "model";   // no Storage tab in plugin mode
  document.querySelectorAll("#setpanel .settabs button").forEach((b) => b.setAttribute("aria-selected", b.dataset.t === SET.tab));
  const box = $("#setbody"), d = SET.data;
  if (SET.tab === "display") {
    box.innerHTML = `<h4>Theme</h4><div class="setseg" role="group" aria-label="Theme">${THEMES.map((t) => `<button type="button" data-th="${t}" aria-pressed="${t === theme}">${t === "system" ? "System" : t === "light" ? "Light" : "Dark"}</button>`).join("")}</div>
      <p class="setnote">Dark until you pick another. System follows this computer's light or dark setting. The choice is kept in this browser.</p>
      <h4>Rack colours</h4><div class="setseg" role="group" aria-label="Rack colours">${RACKS.map(([k, l]) => `<button type="button" data-rk="${k}" aria-pressed="${k === rack}">${l}</button>`).join("")}</div>
      <p class="setnote">The panels behind the model rows, the Sources and the Effects, tinted so the rows are told apart: Mixed is the model rows blue, the Sources grey and the Effects red. Dark theme only. Kept in this browser.</p>`;
    box.querySelectorAll("[data-th]").forEach((b) => b.addEventListener("click", () => { theme = b.dataset.th; setTheme(theme); try { localStorage.setItem("aa-theme-picked", theme); } catch (e) { /* private window */ } drawXY(); applyRack(); drawSettings(); }));
    box.querySelectorAll("[data-rk]").forEach((b) => b.addEventListener("click", () => { rack = b.dataset.rk; try { localStorage.setItem("aa-rackcol", rack); } catch (e) { /* private window */ } applyRack(); drawSettings(); }));
    return;
  }
  if (SET.tab === "storage") { drawStorage(box); return; }
  if (!d) { box.innerHTML = `<p>Reading…</p>`; return; }
  const sw = d.software;
  if (SET.tab === "about") {
    const year = sw.year, harvard = `Berry, D. M. (${year}) ${sw.name}, version ${sw.version}. Software, ${sw.licence}.${sw.doi ? " Zenodo." : ""} Available at: ${sw.doi ? `https://doi.org/${sw.doi}` : sw.repository}`;
    const bib = `@software{berry_abliterator_${year},\n  author  = {Berry, David M.},\n  title   = {${sw.name}},\n  version = {${sw.version}},\n  year    = {${year}},\n  license = {${sw.licence}},${sw.doi ? `\n  doi     = {${sw.doi}},` : ""}\n  url     = {${sw.repository}}\n}`;
    box.innerHTML = `<div class="who"><img src="mark.svg" alt=""><div><b>${esc(sw.name)}</b>Version ${esc(sw.version)} · beta · ${esc(sw.licence)}</div></div>
      <p>Abliterator is a new instrument that enables vector bending of a music AI model that is playable live and in realtime. It steers, squashes and turns the vectors the model computes with, between its transformer layers, while it plays. A <a href="${sw.lab}" target="_blank" rel="noopener">Vector Lab</a> tool.</p>
      <h4>Author</h4>${kv([["Author", esc(sw.author)], ["Institution", esc(sw.institution)], ["ORCID", `<a href="https://orcid.org/${sw.orcid}" target="_blank" rel="noopener">${sw.orcid}</a>`], ["Licence", esc(sw.licence)], ...(sw.doi ? [["DOI", `<a href="https://doi.org/${sw.doi}" target="_blank" rel="noopener">${esc(sw.doi)}</a>`]] : []), ["Repository", `<a href="${sw.repository}" target="_blank" rel="noopener">${esc(sw.repository.replace("https://", ""))}</a>`]])}
      <h4>How to cite it</h4><div class="cite" id="cite-h">${esc(harvard)}<button data-c="cite-h">Copy</button></div><div class="cite" id="cite-b">${esc(bib.replace(/\\n/g, "\n"))}<button data-c="cite-b">Copy</button></div>
      <h4>More on the site</h4><div class="links">
        <a href="${sw.site}" target="_blank" rel="noopener"><b>Abliterator</b><span>The instrument, its sounds and how it works</span></a>
        <a href="${sw.site}#chain" target="_blank" rel="noopener"><b>Signal chain</b><span>Engine, Model layers, Speed, Sources, Effects and Output, each with a page of its own</span></a>
        <a href="${sw.site}units.html" target="_blank" rel="noopener"><b>Model layers</b><span>Where the VAU units live and act, unit by unit</span></a>
        <a href="${sw.site}abliteration.html" target="_blank" rel="noopener"><b>What is Abliteration?</b><span>The word, and what it means for sound design</span></a>
        <a href="${sw.site}faq.html" target="_blank" rel="noopener"><b>FAQ</b><span>Questions people ask about it</span></a>
        <a href="${sw.repository}" target="_blank" rel="noopener"><b>GitHub</b><span>The code, the bench scripts and the tests</span></a>
        <a href="https://vector-lab-tools.github.io/vector-abliteration-units/" target="_blank" rel="noopener"><b>VAU</b><span>The unit standard this instrument hosts</span></a></div>
      <h4>Credits</h4><p>Magenta RealTime 2 by Google DeepMind's Magenta team (weights CC-BY 4.0, code Apache-2.0). MusicGen small by Meta (weights CC-BY-NC 4.0). Terence Broad's network bending and active divergence. Paul Nasca's Paulstretch, for Smear. Signalsmith Audio's “Let's write a reverb”.</p>`;
    box.querySelectorAll(".cite button").forEach((b) => b.addEventListener("click", async () => {
      const t = $("#" + b.dataset.c).firstChild.textContent;
      try { await navigator.clipboard.writeText(t); b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1200); } catch (e) { fail(e); }
    }));
    return;
  }
  const m = d.model || {}, mi = m.model || {}, t = m.timing || {}, v = m.versions || {}, st = m.stream_stats, cal = m.calibration, mc = m.machine || {};
  // The plugin plays Magenta RT 2 only (only it writes to the plugin's ring), so it offers no choice of model.
  let h = PLUGIN ? "" : `<h4>Model in use</h4><div class="engpick" id="engpick" role="group" aria-label="The model that plays"></div>
    <p class="setnote">Magenta RT 2 small is the instrument's model: Steer and the Model layers both act on it. MusicGen small plays with Steer and no model-layer units.</p>`;
  h += `<h4>Model</h4>` + kv([["Engine", esc(mi.model_id || d.engine)], ["Package", esc(mi.package)], ["Weights", esc(mi.dtype)], ["Device", esc(mi.device)],
    ["Licence", esc(mi.licence)], ["Sample rate", mi.sample_rate && `${mi.sample_rate} Hz, ${mi.channels} channels`], ["Frame", mi.frame_ms && `${mi.frame_ms} ms (${Math.round(mi.sample_rate * mi.frame_ms / 1000)} samples)`],
    ["Transformer layers", mi.n_layers], ["Steer layer", mi.steer_layer], ["Loaded in", m.load_s && `${m.load_s} s`], ["Presets", d.presets]]);
  h += `<h4>Timing</h4>` + kv([["Buffer", t.lead_frames && `${t.lead_frames} frames (${t.lead_frames * t.frame_ms} ms)`], ["Declared latency", t.latency && `${Math.round(t.latency.declared_first_ms)} ms from a move to the sound`],
    ["Measured latency", t.latency && t.latency.measured_median_ms != null ? `${Math.round(t.latency.measured_median_ms)} ms (median of the last ${t.latency.measured_ms.length})` : "play and move a knob to measure"],
    ["Step time", t.step_ms_p50 != null ? `${t.step_ms_p50} ms median, ${t.step_ms_p95} ms at the 95th percentile, budget ${t.frame_ms} ms` : "while playing"], ["Dropouts", t.underruns], [PLUGIN ? "Output block" : "Sound card block", t.block && `${t.block} samples`]]);
  if (m.directions && m.directions.length) h += `<h4>Directions</h4><table><tr><th>Name</th><th>Pairs</th><th>Separation at layer ${mi.steer_layer}</th><th>Best layer</th><th>Made</th></tr>${m.directions.map((x) => `<tr><td>${esc(x.name)}</td><td>${x.pairs}</td><td>${x.separation_at_steer ?? "–"}</td><td>${x.best_layer ?? "–"}</td><td>${esc(x.made || "")}</td></tr>`).join("")}</table>`;
  if (st) h += `<h4>Stream statistics</h4>` + kv([["Measured", esc(st.made)], ["Reference prompts", st.prompts], ["Samples", `${st.samples} frames (${st.frames} a prompt, the first ${st.skip} skipped)`], ["Stream", `${st.layers} layers × ${st.width} numbers`]]) + `<p style="margin:6px 0 0;color:#8f95a1">The stream's typical size, layer by layer:</p>` + sparkline(st.norm_by_layer);
  if (cal) h += `<h4>Calibration</h4>` + kv([["Measured", esc(cal.made)], ["Renders", cal.renders], ["Controls", cal.controls], ["Presets", esc((cal.presets || []).join(", "))]]);
  if (m.units) h += `<h4>VAU</h4>` + kv([["Units on this engine", m.units.available], ["Places it offers", esc((m.units.capabilities || []).join(", "))], ["On the Model layers row", m.chain && m.chain.length ? esc(m.chain.join("; ")) : "none"], ["Modulation links", m.routes]]);
  h += `<h4>Runtime</h4>` + kv([["Versions", esc(Object.entries(v).map(([k, x]) => `${k} ${x}`).join(" · "))], ["Python", esc(`engine ${m.python || "?"} · server ${d.server_python}`)], ["Machine", esc(`${mc.chip || ""} · ${mc.memory_gb ? mc.memory_gb + " GB" : ""} · ${mc.platform || ""}`)]]);
  if (d.model_error) h += `<p>${esc(d.model_error)}</p>`;
  box.innerHTML = h;
  if (S.status) drawEngine(S.status);
  $("#engpick")?.addEventListener("click", (e) => { const b = e.target.closest("button[data-e]"); if (b) switchEngine(b.dataset.e); });
}
// A long first-run measurement (the stream, a direction): a bar and how far it has got, from the engine's [done, total].
function progressBar(p) {
  if (!p || !p[1]) return "";
  const pc = Math.min(100, Math.floor(100 * p[0] / p[1]));
  return `<span class="mbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pc}"><i style="width:${pc}%"></i></span><span class="mpc">${pc}%</span>`;
}
async function openSettings(tab) {
  if (tab) SET.tab = tab;
  $("#setpanel").hidden = false; drawSettings();
  SET.key = engineKey(S.status);
  try { SET.data = await api("/api/about"); } catch (e) { SET.data = null; $("#setbody").innerHTML = `<p>${esc(e.message)}</p>`; return; }
  drawSettings();
}
// the model in use and its state: when either changes while Settings is open, its data is read again
function engineKey(s) { return s ? `${s.engine}:${(s.engines || []).find((e) => e.id === s.engine)?.state || ""}` : ""; }
async function refreshSettings(s) {
  const k = engineKey(s);
  if ($("#setpanel").hidden || SET.reading || k === SET.key) return;
  SET.key = k; SET.reading = true;
  try { SET.data = await api("/api/about"); } catch (e) { /* the next status tries again */ SET.key = ""; }
  SET.reading = false;
  if (!$("#setpanel").hidden && SET.tab === "model") drawSettings();
}
$("#setbtn").addEventListener("click", () => openSettings());
$("#setclose").addEventListener("click", () => { $("#setpanel").hidden = true; });
$("#setpanel").addEventListener("click", (e) => { if (e.target.id === "setpanel") $("#setpanel").hidden = true; });
document.querySelectorAll("#setpanel .settabs button").forEach((b) => b.addEventListener("click", () => { SET.tab = b.dataset.t; drawSettings(); }));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#setpanel").hidden) $("#setpanel").hidden = true; });
$("#brand").addEventListener("click", () => openSettings("about"));
$("#brand").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openSettings("about"); } });
$("#unithelp .uhclose").addEventListener("click", closeHelp);
$("#unithelp").addEventListener("click", (e) => { if (e.target.id === "unithelp") closeHelp(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeHelp(); });

// The stereo field: each left-right sample pair as a dot, mid (L+R) up and side (L−R) across, so
// mono is a vertical line and out of phase a horizontal one; each reading fades the last, and the
// bar under it marks the correlation, −1 to +1.
const gf = $("#gonio"), gfx = gf.getContext("2d");
let gGain = 1;
function drawField(f) {
  const w = gf.width, c = w / 2, R0 = c - 3, mark = document.querySelector(".gcorr b");
  gfx.save(); gfx.beginPath(); gfx.arc(c, c, R0, 0, 2 * Math.PI); gfx.clip();
  gfx.fillStyle = "rgba(13,15,19,0.45)"; gfx.fillRect(0, 0, w, w);
  gfx.strokeStyle = "#1f232b"; gfx.lineWidth = 1.5;
  gfx.beginPath(); gfx.arc(c, c, R0 * 0.5, 0, 2 * Math.PI); gfx.moveTo(c, c - R0); gfx.lineTo(c, c + R0); gfx.moveTo(c - R0, c); gfx.lineTo(c + R0, c);
  const k = R0 * Math.SQRT1_2; gfx.moveTo(c - k, c - k); gfx.lineTo(c + k, c + k); gfx.moveTo(c + k, c - k); gfx.lineTo(c - k, c + k); gfx.stroke();
  gfx.fillStyle = "#4a5160"; gfx.font = "bold 18px ui-monospace, Menlo, monospace"; gfx.fillText("L", c - k + 2, c - k + 22); gfx.fillText("R", c + k - 14, c - k + 22);
  if (!f || !f.lr || !f.lr.length) { gfx.restore(); mark.style.display = "none"; return; }
  const pk = Math.max(1e-4, ...f.lr.map(([l, r]) => Math.max(Math.abs(l + r), Math.abs(l - r)) / Math.SQRT2));
  gGain = 0.8 * gGain + 0.2 * (0.85 / pk);                     // follows the level, so quiet music still fills it
  gfx.fillStyle = "rgba(63,182,217,0.55)";
  for (const [l, r] of f.lr) {
    const x = c + ((r - l) / Math.SQRT2) * gGain * c, y = c - ((l + r) / Math.SQRT2) * gGain * c;
    gfx.fillRect(x - 1.2, y - 1.2, 2.4, 2.4);
  }
  gfx.restore();
  if (f.corr === null || f.corr === undefined) { mark.style.display = "none"; return; }
  mark.style.display = "block"; mark.style.left = `${(f.corr + 1) * 50}%`;
  mark.parentElement.title = `Left-right correlation ${f.corr.toFixed(2)}: +1 mono, 0 wide, −1 out of phase`;
}
drawField(null);

// the output meters: left and right as bars (level) with a tick (peak), on a dB scale from −60
const OM = (() => {
  const el = $("#outm"), pos = (db) => clamp01((db + 60) / 60) * 100, dbOf = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
  el.innerHTML = `${["L", "R"].map((c) => `<div class="ob"><span>${c}</span><div class="ot"><i></i><b></b></div></div>`).join("")}
    <div class="os">${[-60, -40, -20, 0].map((d) => `<span style="left:${pos(d)}%">${d}</span>`).join("")}</div>
    <div class="ost"><div><b id="om-pk">–</b>Peak</div><div><b id="om-rms">–</b>RMS</div><div><b id="om-cor">–</b>Corr.</div></div>`;
  const bars = [...el.querySelectorAll(".ot")];
  const fmt = (db) => (isFinite(db) ? db.toFixed(1) : "–");
  return {
    set(s) {
      const on = !!s.playing, lr = (on && s.level_lr) || [0, 0], pk = (on && s.peak_lr) || [0, 0];
      bars.forEach((b, i) => {
        const d = dbOf(lr[i]), p = dbOf(pk[i]), fill = b.querySelector("i"), tick = b.querySelector("b");
        fill.style.width = `${pos(d)}%`; fill.className = d > -3 ? "r" : d > -12 ? "o" : "";
        tick.style.left = `${pos(p)}%`; tick.style.display = isFinite(p) ? "block" : "none"; tick.classList.toggle("r", p > -1); tick.classList.toggle("o", p > -6 && p <= -1);
      });
      const p = dbOf(Math.max(...pk)), r = dbOf(s.level || 0);
      $("#om-pk").textContent = on ? fmt(p) : "–"; $("#om-pk").className = on && p > -0.5 ? "bad" : "";
      $("#om-rms").textContent = on ? fmt(r) : "–";
      const c = on && s.field ? s.field.corr : null;
      $("#om-cor").textContent = c == null ? "–" : (c >= 0 ? "+" : "") + c.toFixed(2); $("#om-cor").className = c != null && c < 0 ? "bad" : "";
      if (PLUGIN) return;                               // no CPU or GPU load readouts in plugin mode
      // the larger of the 10-second 95th percentile and the slowest step of the last two seconds: a few long steps are what drop out
      const load = on && s.step_ms_p95 != null ? Math.round((Math.max(s.step_ms_p95, s.step_ms_peak || 0) / (S.frameMs || 40)) * 100) : null;
      const cpu = s.cpu_pct;
      $("#om-cpu").textContent = cpu == null ? "–" : `${Math.round(cpu)}%`; $("#om-cpu").className = cpu != null && cpu >= 80 ? "bad" : "";
      $("#om-load").textContent = load == null ? "–" : `${load}%`; $("#om-load").className = load != null && load >= 100 ? "bad" : "";
    },
  };
})();

// Steer's dose history: the effective doses (knob plus modulation) over the last ten seconds
const DH = { t: [], d: {} };
const DHCOL = ["#f3c969", "#4ac6e8", "#c38bff", "#7ddc84"];
function drawDoseHist(s) {
  const c = $("#dosehist"); if (!c) return;
  const g = c.getContext("2d"), w = c.width, hh = c.height, now = performance.now();
  const eff = s.playing && s.eff ? s.eff.doses : null;
  if (eff) { DH.t.push(now); for (const k in eff) (DH.d[k] = DH.d[k] || []).push(eff[k]); }
  while (DH.t.length && now - DH.t[0] > 10000) { DH.t.shift(); for (const k in DH.d) DH.d[k].shift(); }
  g.clearRect(0, 0, w, hh);
  const [lo, hi] = range(), y = (v) => hh / 2 - (v / Math.max(Math.abs(lo), Math.abs(hi), 1e-6)) * (hh / 2 - 6);
  g.strokeStyle = "#20242c"; g.lineWidth = 1; g.beginPath(); g.moveTo(0, hh / 2); g.lineTo(w, hh / 2); g.stroke();
  const keys = Object.keys(DH.d);
  keys.forEach((k, j) => {
    const v = DH.d[k]; if (!v.length) return;
    g.strokeStyle = DHCOL[j % DHCOL.length]; g.lineWidth = 2.5; g.beginPath();
    v.forEach((x, i) => { const px = w - ((now - DH.t[i]) / 10000) * w; i ? g.lineTo(px, y(x)) : g.moveTo(px, y(x)); });
    g.stroke();
  });
  const key = document.querySelector(".dosehist .dhk"), names = keys.map((k, j) => `<span><i style="background:${DHCOL[j % DHCOL.length]}"></i>${esc(S.dirs.find((d) => d.name === k)?.title || k)}</span>`).join("") + `<span style="margin-left:auto">10 s</span>`;
  if (key.innerHTML !== names) key.innerHTML = names;
}
// Output's automatic stages: auto level's gain (−12 to +18 dB about the middle) and the limiter's pull on the peak
const ST = (() => {
  const el = $("#stages");
  el.innerHTML = `<div class="sg"><span>Auto</span><div class="sb"><i></i></div><span class="sv">–</span></div><div class="sg"><span>Limit</span><div class="sb lim"><i></i></div><span class="sv">–</span></div>`;
  const [a, l] = el.querySelectorAll(".sg");
  return { set(s) {
    const st = s.playing ? s.stages : null, on = S.master || {};
    const ad = st && on.level ? st.auto_db : null, ld = st && on.limit ? st.limit_db : null;
    const ai = a.querySelector("i"), li = l.querySelector("i");
    if (ad == null) { ai.style.width = "0"; a.querySelector(".sv").textContent = on.level ? "–" : "off"; }
    else { const f = Math.min(50, (Math.abs(ad) / 18) * 50); ai.style.left = ad >= 0 ? "50%" : `${50 - f}%`; ai.style.width = `${f}%`; a.querySelector(".sv").textContent = `${ad >= 0 ? "+" : ""}${ad.toFixed(1)}`; }
    if (ld == null) { li.style.width = "0"; l.querySelector(".sv").textContent = on.limit ? "–" : "off"; }
    else { li.style.width = `${Math.min(100, (-ld / 6) * 100)}%`; l.querySelector(".sv").textContent = ld.toFixed(1); }
  } };
})();

// Hover tips: a control's title, shown by the page after TIP_MS on each control. The browser's own tooltips wait only
// for the first control; after one has shown, the next control's shows at once, so moving along a row of knobs popped
// a tip up at every one. Here every control waits the full delay, and the tip goes on leaving, a click, a key or a scroll.
const TIP_MS = 900;
const TIP = { el: null, timer: 0, x: 0, y: 0, box: null };
function tipHide() {
  clearTimeout(TIP.timer); TIP.timer = 0;
  if (TIP.box) TIP.box.hidden = true;
}
function tipShow() {
  const el = TIP.el;
  if (!el || !el.isConnected || !el.dataset.tip) return;
  if (!TIP.box) { TIP.box = document.createElement("div"); TIP.box.className = "tipbox"; TIP.box.setAttribute("role", "tooltip"); document.body.appendChild(TIP.box); }
  const b = TIP.box;
  b.textContent = el.dataset.tip; b.hidden = false;
  const w = b.offsetWidth, hgt = b.offsetHeight;
  let x = TIP.x + 12, y = TIP.y + 18;
  if (x + w > innerWidth - 6) x = Math.max(6, innerWidth - 6 - w);
  if (y + hgt > innerHeight - 6) y = Math.max(6, TIP.y - 10 - hgt);
  b.style.left = `${x}px`; b.style.top = `${y}px`;
}
document.addEventListener("pointerover", (e) => {
  const el = e.target.closest?.("[title], [data-tip]") || null;
  if (el === TIP.el) return;
  tipHide(); TIP.el = el;
  if (!el) return;
  if (el.hasAttribute("title")) {                      // taken over from the browser; a title set again later is taken again
    const t = el.getAttribute("title");
    el.removeAttribute("title");
    if (t) el.dataset.tip = t; else delete el.dataset.tip;
    if (t && !el.hasAttribute("aria-label") && !el.textContent.trim()) el.setAttribute("aria-label", t);
  }
  if (el.dataset.tip) TIP.timer = setTimeout(tipShow, TIP_MS);
}, true);
document.addEventListener("pointermove", (e) => { TIP.x = e.clientX; TIP.y = e.clientY; }, { capture: true, passive: true });
document.addEventListener("pointerout", (e) => { if (!e.relatedTarget) { tipHide(); TIP.el = null; } }, true);
for (const ev of ["pointerdown", "keydown", "wheel"]) document.addEventListener(ev, tipHide, { capture: true, passive: true });
addEventListener("scroll", tipHide, { capture: true, passive: true });
// A title set again on the control under the pointer (some readouts reset theirs at every poll) is taken over at once,
// so the browser's own tooltip does not come back; an open tip shows the new text.
new MutationObserver((ms) => {
  for (const m of ms) {
    const el = m.target;
    if (el !== TIP.el || !el.hasAttribute("title")) continue;
    const t = el.getAttribute("title");
    el.removeAttribute("title");
    if (t) el.dataset.tip = t; else delete el.dataset.tip;
    if (TIP.box && !TIP.box.hidden) { if (t) TIP.box.textContent = t; else tipHide(); }
  }
}).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["title"] });
