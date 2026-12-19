// Abliterator: the site's one script. The theme switch, the sections' fade-in, the glitches,
// the lightbox, the player with its scope and spectrum, and the explanatory figures, drawn in
// inline SVG and canvas with no library. The sounds and the knob's data are this machine's own
// renders (media.js, made by bench/site_media.py).
// Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
(function () {
  "use strict";
  var root = document.documentElement;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var M = window.MEDIA || { brightness: { steps: [], curve: [[0, -1], [1, 1]] }, lookback: { steps: [] }, sounds: [] };

  function css(name) { return getComputedStyle(root).getPropertyValue(name).trim(); }

  // the hero's recording stays on its first frame for visitors who ask for less motion
  if (reduced) [].forEach.call(document.querySelectorAll(".hero-shot video"), function (v) { v.removeAttribute("autoplay"); v.pause(); });

  /* ---------- theme ---------- */
  function currentTheme() {
    var a = root.getAttribute("data-theme");
    if (a) return a;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.querySelectorAll(".theme-toggle").forEach(function (b) {
    b.addEventListener("click", function () {
      var next = currentTheme() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("abl-theme", next); } catch (e) {}
    });
  });

  /* ---------- reveal, with a glitch on each heading as it arrives ---------- */
  function burst(el) {
    if (reduced || !el) return;
    el.classList.remove("glitch-burst"); void el.offsetWidth; el.classList.add("glitch-burst");
    setTimeout(function () { el.classList.remove("glitch-burst"); }, 500);
  }
  var reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    var rio = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("in"); burst(e.target.querySelector("h2")); rio.unobserve(e.target); } });
    }, { rootMargin: "0px 0px -8% 0px" });
    reveals.forEach(function (el) { rio.observe(el); });
  } else reveals.forEach(function (el) { el.classList.add("in"); });

  /* ---------- the site menu: drop-downs, and the Menu button below 900 px ---------- */
  var siteNav = document.getElementById("site-nav"), navToggle = document.querySelector(".nav-toggle");
  var groups = [].slice.call(document.querySelectorAll(".nav-group"));
  function closeGroups(except) { groups.forEach(function (g) { if (g !== except) { g.classList.remove("open"); g.querySelector(".nav-dd").setAttribute("aria-expanded", "false"); } }); }
  groups.forEach(function (g) {
    var b = g.querySelector(".nav-dd"), t = null;
    var hovered = 0;                                   // a click just after the pointer opened it keeps it open
    b.addEventListener("click", function () { var o = !g.classList.contains("open") || Date.now() - hovered < 600; closeGroups(g); g.classList.toggle("open", o); b.setAttribute("aria-expanded", String(o)); });
    if (window.matchMedia("(hover: hover)").matches) {
      g.addEventListener("mouseenter", function () { if (window.innerWidth <= 900) return; clearTimeout(t); if (!g.classList.contains("open")) hovered = Date.now(); closeGroups(g); g.classList.add("open"); b.setAttribute("aria-expanded", "true"); });
      g.addEventListener("mouseleave", function () { if (window.innerWidth <= 900) return; t = setTimeout(function () { g.classList.remove("open"); b.setAttribute("aria-expanded", "false"); }, 180); });
    }
  });
  document.addEventListener("click", function (e) { if (!e.target.closest(".nav-group")) closeGroups(null); });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    var g = document.querySelector(".nav-group.open"); closeGroups(null); if (g) g.querySelector(".nav-dd").focus();
    if (siteNav && siteNav.classList.contains("open")) { siteNav.classList.remove("open"); navToggle.setAttribute("aria-expanded", "false"); navToggle.textContent = "Menu"; navToggle.focus(); }
  });
  if (navToggle && siteNav) {
    navToggle.addEventListener("click", function () { var o = !siteNav.classList.contains("open"); siteNav.classList.toggle("open", o); navToggle.setAttribute("aria-expanded", String(o)); navToggle.textContent = o ? "Close" : "Menu"; });
    siteNav.addEventListener("click", function (e) { if (e.target.closest("a") && siteNav.classList.contains("open")) { siteNav.classList.remove("open"); navToggle.setAttribute("aria-expanded", "false"); navToggle.textContent = "Menu"; } });
  }
  /* the About page's Cite buttons copy a citation */
  [].slice.call(document.querySelectorAll("[data-cite]")).forEach(function (b) {
    b.addEventListener("click", function () {
      var c = b.getAttribute("data-cite"), was = b.textContent;
      var done = function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = was; }, 1600); };
      if (navigator.clipboard) navigator.clipboard.writeText(c).then(done, function () { window.prompt("The citation", c); });
      else window.prompt("The citation", c);
    });
  });

  var navLinks = [].slice.call(document.querySelectorAll(".site-nav a[href^='#'], .onpage a[href^='#']"));
  if (navLinks.length && "IntersectionObserver" in window) {
    var nio = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) navLinks.forEach(function (a) { a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id); }); });
    }, { rootMargin: "-40% 0px -55% 0px" });
    navLinks.forEach(function (a) { var s = document.querySelector(a.getAttribute("href")); if (s) nio.observe(s); });
  }
  var title = document.getElementById("title");
  if (title && !reduced) setInterval(function () { burst(title); }, 14000);
  if (title) title.addEventListener("mouseenter", function () { burst(title); });

  /* ---------- the lightbox ---------- */
  var lb = document.getElementById("lightbox"), lbImg = lb && lb.querySelector("img"), lbCap = lb && lb.querySelector(".cap");
  var shots = [].slice.call(document.querySelectorAll("a.shot")), lbIndex = -1, lastFocus = null;
  shots.forEach(function (a, i) {
    var img = a.querySelector("img");
    if (img) a.style.setProperty("--src", "url(\"" + img.getAttribute("src") + "\")");
    a.addEventListener("click", function (e) { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); openLb(i); });
  });
  function openLb(i) {
    if (!lb) return;
    lbIndex = (i + shots.length) % shots.length;
    var a = shots[lbIndex], img = a.querySelector("img");
    lastFocus = lastFocus || document.activeElement;
    lb.classList.remove("open"); void lb.offsetWidth;
    lbImg.src = a.getAttribute("href"); lbImg.alt = img ? img.alt : "";
    lbCap.textContent = a.getAttribute("data-cap") || (img ? img.alt : "");
    lb.hidden = false; lb.classList.add("open"); document.body.style.overflow = "hidden";
    lb.querySelector("button").focus();
  }
  function closeLb() {
    if (!lb || lb.hidden) return;
    lb.classList.remove("open"); lb.hidden = true; document.body.style.overflow = "";
    if (lastFocus && lastFocus.focus) lastFocus.focus(); lastFocus = null;
  }
  if (lb) {
    lb.addEventListener("click", function (e) { if (e.target !== lbImg) closeLb(); });
    document.addEventListener("keydown", function (e) {
      if (lb.hidden) return;
      if (e.key === "Escape") closeLb();
      else if (e.key === "ArrowRight") openLb(lbIndex + 1);
      else if (e.key === "ArrowLeft") openLb(lbIndex - 1);
      else if (e.key === "Tab") { e.preventDefault(); lb.querySelector("button").focus(); }
    });
  }

  /* ---------- helpers ---------- */
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function T(x, y, s, cls, extra) { return '<text x="' + x + '" y="' + y + '" class="' + (cls || "f-ink") + '"' + (extra || "") + ">" + esc(s) + "</text>"; }
  function R(x, y, w, h, cls, extra) { return '<rect x="' + x + '" y="' + y + '" width="' + Math.max(0, w) + '" height="' + Math.max(0, h) + '" class="' + cls + '"' + (extra || "") + "/>"; }
  function L(x1, y1, x2, y2, cls, extra) { return '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" class="' + cls + '"' + (extra || "") + "/>"; }
  function C(x, y, r, cls, extra) { return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" class="' + cls + '"' + (extra || "") + "/>"; }
  function P(d, cls, extra) { return '<path d="' + d + '" class="' + cls + '" fill="none"' + (extra || "") + "/>"; }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function ease(k) { k = clamp(k, 0, 1); return k * k * (3 - 2 * k); }
  function fmtS(v, d) { return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d); }
  function hz(f) { if (f < 1000) return Math.round(f) + " Hz"; var k = (f / 1000).toFixed(f >= 10000 ? 0 : 2); if (k.indexOf(".") >= 0) k = k.replace(/0+$/, "").replace(/\.$/, ""); return k + " kHz"; }
  function arcPath(cx, cy, r, a0, a1) {
    var x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0), x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
    return "M" + x0.toFixed(1) + " " + y0.toFixed(1) + " A" + r + " " + r + " 0 " + (a1 - a0 > Math.PI ? 1 : 0) + " 1 " + x1.toFixed(1) + " " + y1.toFixed(1);
  }
  // the calibrated travel: [[travel, value], ...], piecewise linear both ways
  var CURVE = (M.brightness && M.brightness.curve) || [[0, -1], [1, 1]];
  function along(t) {
    t = clamp(t, 0, 1);
    for (var i = 1; i < CURVE.length; i++) if (t <= CURVE[i][0]) { var a = CURVE[i - 1], b = CURVE[i], k = (t - a[0]) / ((b[0] - a[0]) || 1); return a[1] + k * (b[1] - a[1]); }
    return CURVE[CURVE.length - 1][1];
  }
  function travelOf(v) {
    for (var i = 1; i < CURVE.length; i++) if (v <= CURVE[i][1]) { var a = CURVE[i - 1], b = CURVE[i], k = (v - a[1]) / ((b[1] - a[1]) || 1); return clamp(a[0] + k * (b[0] - a[0]), 0, 1); }
    return 1;
  }

  /* ---------- the player: one audio element, a scope and a spectrum ---------- */
  var player = document.getElementById("player"), actx = null, analyser = null, tbuf = null, fbuf = null;
  var current = { src: null, label: "", owner: null };
  var listeners = [];
  // The audio element plays the clip itself: nothing is routed through Web Audio, which in some
  // browsers (Safari) stays silent or ignores a pause until its context wakes. Only the home page's
  // scope listens, to a copy of the element's output (captureStream), where the browser offers one;
  // elsewhere it shows the clip's spectrogram from the site's build with a playhead.
  var tapNode = null, tapTrack = null;
  function ensureCtx() {
    if (!player || !document.getElementById("live-spec")) return;
    var cap = player.captureStream || player.mozCaptureStream;
    if (!cap) return;
    try {
      if (!actx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        actx = new AC();
        analyser = actx.createAnalyser(); analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0.72;
        var mute = actx.createGain(); mute.gain.value = 0; analyser.connect(mute); mute.connect(actx.destination);
        tbuf = new Float32Array(analyser.fftSize); fbuf = new Float32Array(analyser.frequencyBinCount);
      }
      var tracks = cap.call(player).getAudioTracks();
      if (tracks.length && tracks[0] !== tapTrack) {
        if (tapNode) try { tapNode.disconnect(); } catch (e) {}
        tapTrack = tracks[0];
        tapNode = actx.createMediaStreamSource(new MediaStream([tapTrack]));
        tapNode.connect(analyser);
      }
    } catch (e) { analyser = null; }
  }
  function notify() { listeners.forEach(function (f) { f(); }); var np = document.getElementById("now-playing"); if (np) np.textContent = playing() ? current.label : current.src && player && player.currentTime > 0 && !player.ended ? "paused · " + current.label : "nothing playing"; }
  function playing() { return player && !player.paused && !player.ended; }
  // A click on the clip that is playing, or still loading (the MP3 is fetched on the first click,
  // and its button shows … meanwhile), stops it. Esc stops whatever is playing.
  // loading: asked to play, not paused, and not yet enough data to play on (HAVE_FUTURE_DATA)
  function isLoading() { return !!player && !player.paused && !player.error && player.readyState < 3; }
  function wake() {
    if (actx && actx.state !== "running") { try { var r = actx.resume(); if (r && r.catch) r.catch(function () {}); } catch (e) {} }
  }
  function start() {
    var p = player.play();
    if (p && p.then) p.then(function () { wake(); }, function (e) {
      if (e && e.name === "AbortError") return;           // replaced by a newer click
      notify();
      var np = document.getElementById("now-playing"); if (np) np.textContent = "could not play: " + (e && e.message ? e.message : "the browser refused");
    });
  }
  function stop() {
    if (!player) return;
    player.pause();
    try { player.currentTime = 0; } catch (e) {}
    notify();
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && playing() && !(document.getElementById("lightbox") && !document.getElementById("lightbox").hidden)) stop();
  });
  function play(src, label, owner, loop, pausable) {
    if (!player) return;
    wake();
    var same = current.src === src && current.owner === owner;
    if (same && playing()) { if (pausable) { player.pause(); notify(); } else stop(); return; }
    if (same && pausable && player.currentTime > 0 && !player.ended) { start(); notify(); return; }   // carry on from the pause
    current = { src: src, label: label, owner: owner };
    player.loop = !!loop;
    if (player.getAttribute("src") !== src) { player.preload = "auto"; player.src = src; }
    else { try { player.currentTime = 0; } catch (e) {} }
    start();
    notify();
  }
  function swapTo(src, label, owner) {           // the knob: change clip, keep playing
    if (!player) return;
    var at = playing() && player.duration ? player.currentTime : 0;
    current = { src: src, label: label, owner: owner };
    player.loop = true; player.src = src;
    player.addEventListener("loadedmetadata", function once() { player.removeEventListener("loadedmetadata", once); try { player.currentTime = at % (player.duration || 3); } catch (e) {} }, { once: true });
    wake(); start();
    notify();
  }
  if (player) {
    ["play", "pause", "ended"].forEach(function (ev) { player.addEventListener(ev, notify); });
    ["playing", "waiting", "canplay", "error"].forEach(function (ev) { player.addEventListener(ev, function () { if (ev === "playing") { ensureCtx(); wake(); } notify(); }); });
    player.addEventListener("error", function () { var np = document.getElementById("now-playing"); if (np) np.textContent = "could not load the clip"; });
  }

  // The home page's film plays muted. Its Sound button starts it again with sound and stops any clip; a second press,
  // a clip started, Esc, or the film scrolled out of view mutes it.
  var film = document.querySelector(".hero-shot video"), fsnd = document.getElementById("filmsound");
  if (film && fsnd) {
    var hush = function () { if (film.muted) return; film.muted = true; if (reduced) film.pause(); };
    fsnd.hidden = false;
    fsnd.addEventListener("click", function () {
      if (!film.muted) { hush(); return; }
      if (playing()) stop();
      film.muted = false;
      try { film.currentTime = 0; } catch (e) {}
      var p = film.play(); if (p && p.catch) p.catch(hush);
    });
    film.addEventListener("volumechange", function () {
      fsnd.setAttribute("aria-pressed", String(!film.muted));
      fsnd.querySelector("span").textContent = film.muted ? "Sound" : "Sound on";
      fsnd.title = film.muted ? "Play the film from the beginning with its sound" : "Mute the film";
    });
    listeners.push(function () { if (playing()) hush(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") hush(); });
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { es.forEach(function (e) { if (!e.isIntersecting) hush(); }); }).observe(film);
  }

  /* ---------- canvases ---------- */
  function fitCanvas(cv) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2), w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    var g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); return { g: g, w: w, h: h };
  }
  function visibleObs(el, onChange) {
    if (!("IntersectionObserver" in window)) { onChange(true); return; }
    new IntersectionObserver(function (es) { es.forEach(function (e) { onChange(e.isIntersecting); }); }, { rootMargin: "80px" }).observe(el);
  }

  // the hero: a phosphor scope of a slowly morphing tone, the dry trace splitting into the wet one,
  // over the bars of a spectrum
  var hero = document.getElementById("hero-scope"), heroVis = true;
  if (hero) visibleObs(hero, function (v) { heroVis = v; });
  function partials(t) {                         // a drone's partials, their levels drifting
    var ps = [];
    for (var k = 1; k <= 9; k++) ps.push([k, (1 / k) * (0.55 + 0.45 * Math.sin(t / (2300 + 410 * k) + k * 1.7))]);
    return ps;
  }
  function drawHero(t) {
    if (!hero || !heroVis) return;
    var c = fitCanvas(hero), g = c.g, W = c.w, H = c.h, acc = css("--accent"), blue = css("--blue"), dim = css("--fig-dim");
    g.clearRect(0, 0, W, H);
    var B = Math.min(H, 560);                     // the scope keeps to the band behind the name; the canvas covers the whole hero
    var ps = partials(t), mid = B * 0.42, amp = Math.min(120, B * 0.24), part = W * 0.55, n = Math.min(900, Math.round(W / 1.6));
    // spectrum bars along the hero's foot, below the recording
    var nb = 64, bw = W / nb;
    g.globalAlpha = 0.16; g.fillStyle = acc;
    for (var b = 0; b < nb; b++) {
      var f = b / nb, lvl = 0;
      ps.forEach(function (p) { lvl += p[1] * Math.exp(-Math.pow((f - Math.log(p[0]) / Math.log(30)) * 9, 2)); });
      lvl += 0.04 + 0.03 * Math.sin(t / 300 + b);
      var hgt = Math.min(B * 0.25, lvl * B * 0.24);
      g.fillRect(b * bw + 1, H - hgt, bw - 2, hgt);
    }
    g.globalAlpha = 1;
    function trace(wet, colour, width, alpha) {
      g.beginPath();
      for (var i = 0; i <= n; i++) {
        var x = i / n * W, ph = x / 95 - t / 650, y = 0;
        ps.forEach(function (p) { y += p[1] * Math.sin(ph * p[0] + p[0] * 0.7); });
        if (wet) {
          var k = Math.max(0, (x - part) / (W - part));
          y += k * (0.5 * Math.sin(ph * 2.5 + t / 420) * Math.sin(ph * 0.31 - t / 900) + 0.35 * Math.sin(ph * 11.3 - t / 260) * k);
          y = Math.tanh(y * (1 + 1.4 * k));
        }
        var yy = mid - y * amp * 0.7;
        if (i) g.lineTo(x, yy); else g.moveTo(x, yy);
      }
      g.strokeStyle = colour; g.lineWidth = width; g.globalAlpha = alpha; g.stroke(); g.globalAlpha = 1;
    }
    trace(false, blue, 6, 0.08); trace(false, blue, 1.2, 0.55);
    trace(true, acc, 7, 0.1); trace(true, acc, 1.6, 0.9);
    // graticule
    g.strokeStyle = dim; g.globalAlpha = 0.18; g.lineWidth = 1;
    for (var gx = 0; gx < W; gx += 80) { g.beginPath(); g.moveTo(gx + 0.5, mid - amp); g.lineTo(gx + 0.5, mid + amp); g.stroke(); }
    g.beginPath(); g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5); g.stroke(); g.globalAlpha = 1;
  }

  // the live scope and spectrum over the sounds
  var specCv = document.getElementById("live-spec"), deckVis = false, peaksHold = [];
  if (specCv) visibleObs(specCv, function (v) { deckVis = v; });
  // where the browser gives no copy of the sound (Safari), the deck shows the playing clip's
  // waveform and its spectrogram from the site's build, with a playhead
  var cannedImg = {};
  // a column of a clip's pre-made spectrogram, at the playhead, as dB per row (each pixel's colour read back through the
  // picture's own colour scale): Safari's bars, where the page cannot tap the sound it plays
  var cannedPix = {}, SP_TOP_DB = -22, SP_RANGE_DB = 72;
  var CANNED_OFFSET_DB = -17;   // the picture's levels (a 2,048-point window) sit about 17 dB over the browser analyser's (4,096,
                                // smoothed), measured on the same clip and moment in Chrome; this brings Safari's bars level with them
  function cannedColumn(rec) {
    var im = cannedImg[rec.img];
    if (!im) { im = cannedImg[rec.img] = new Image(); im.src = rec.img; }
    if (!im.complete || !im.naturalWidth) return null;
    var px = cannedPix[rec.img];
    if (!px) {
      var c = document.createElement("canvas"); c.width = im.naturalWidth; c.height = im.naturalHeight;
      var cg = c.getContext("2d"); cg.drawImage(im, 0, 0);
      try { px = cannedPix[rec.img] = { d: cg.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height }; } catch (e) { return null; }
    }
    var x = Math.min(px.w - 1, Math.max(0, Math.floor((player.duration ? player.currentTime / player.duration : 0) * px.w))), lv = new Float32Array(px.h);
    if (!GRAM_LUT) GRAM_LUT = gramLut();
    for (var y = 0; y < px.h; y++) {                                  // each pixel's nearest colour on the picture's scale, back to
      var o = (y * px.w + x) * 4, best = 0, bd = 1e9;                 // dB: -94 to -22 dB over the scale (bench/site_media.py SP_*)
      for (var v = 0; v < 256; v++) {
        var dr = px.d[o] - GRAM_LUT[v * 3], dg = px.d[o + 1] - GRAM_LUT[v * 3 + 1], db = px.d[o + 2] - GRAM_LUT[v * 3 + 2], dd = dr * dr + dg * dg + db * db;
        if (dd < bd) { bd = dd; best = v; }
      }
      lv[y] = SP_TOP_DB - SP_RANGE_DB + best / 255 * SP_RANGE_DB + CANNED_OFFSET_DB;
    }
    return { lv: lv, h: px.h };
  }
  function drawCannedDeck() {
    var prog = player.duration ? player.currentTime / player.duration : 0;
    var s2 = fitCanvas(specCv), h2 = s2.g, SW = s2.w, SH = s2.h, rec = window.SPECS && window.SPECS[current.src];
    h2.fillStyle = "#07090c"; h2.fillRect(0, 0, SW, SH);
    if (rec) {
      var im = cannedImg[rec.img];
      if (!im) { im = cannedImg[rec.img] = new Image(); im.src = rec.img; }
      if (im.complete && im.naturalWidth) { h2.imageSmoothingEnabled = true; h2.drawImage(im, 0, 0, SW, SH); }
      h2.fillStyle = "#fff"; h2.fillRect(prog * SW, 0, 1.5, SH);
    }
  }
  // the panel shows the spectrum as bars, or, after a click, as a spectrogram scrolling from right to left in the
  // site's colours (40 Hz at the foot to 20 kHz at the top); the choice is kept in this browser
  var deckView = "bars", gram = null, GRAM_LUT = null;
  try { if (localStorage.getItem("abl-deck-view") === "gram") deckView = "gram"; } catch (e) { /* private window */ }
  function gramLut() {
    var st = [[0, [7, 9, 12]], [0.3, [32, 30, 92]], [0.55, [123, 47, 190]], [0.78, [227, 164, 60]], [1, [255, 248, 228]]], lut = new Uint8ClampedArray(256 * 3);
    for (var v = 0; v < 256; v++) {
      var x = v / 255, i = 1; while (i < st.length - 1 && x > st[i][0]) i++;
      var a = st[i - 1], b = st[i], k = clamp((x - a[0]) / (b[0] - a[0]), 0, 1);
      for (var c = 0; c < 3; c++) lut[v * 3 + c] = a[1][c] + k * (b[1][c] - a[1][c]);
    }
    return lut;
  }
  function drawGram(on) {
    var s = fitCanvas(specCv), h = s.g, SW = s.w, SH = s.h, dim = css("--fig-dim");
    if (!GRAM_LUT) GRAM_LUT = gramLut();
    if (!gram || gram.width !== SW || gram.height !== SH) {
      gram = document.createElement("canvas"); gram.width = SW; gram.height = SH;
      var g0 = gram.getContext("2d"); g0.fillStyle = "#07090c"; g0.fillRect(0, 0, SW, SH);
    }
    var gg = gram.getContext("2d");
    if (on) {
      analyser.getFloatFrequencyData(fbuf);
      var col = Math.max(1, Math.round(SW / 600)), sr = actx ? actx.sampleRate : 48000, bins = analyser.frequencyBinCount;
      gg.drawImage(gram, -col, 0);
      var img = gg.createImageData(col, SH);
      for (var y = 0; y < SH; y++) {
        var f0 = 40 * Math.pow(500, 1 - (y + 1) / SH), f1 = 40 * Math.pow(500, 1 - y / SH);
        var k0 = Math.floor(f0 / (sr / 2) * bins), k1 = Math.max(k0 + 1, Math.ceil(f1 / (sr / 2) * bins)), m = -200;
        for (var k = k0; k < k1 && k < bins; k++) m = Math.max(m, fbuf[k]);
        var v = Math.round(clamp((m + 100) / 80, 0, 1) * 255);
        for (var x = 0; x < col; x++) { var o = (y * col + x) * 4; img.data[o] = GRAM_LUT[v * 3]; img.data[o + 1] = GRAM_LUT[v * 3 + 1]; img.data[o + 2] = GRAM_LUT[v * 3 + 2]; img.data[o + 3] = 255; }
      }
      gg.putImageData(img, SW - col, 0);
    }
    h.drawImage(gram, 0, 0);
    h.fillStyle = dim; h.font = "9px " + css("--mono");
    [100, 1000, 10000].forEach(function (f) { var yy = (1 - Math.log(f / 40) / Math.log(500)) * SH; h.fillRect(0, yy, 10, 1); h.fillText(hz(f), 13, yy + 3); });
  }
  function deckLabel() {
    var r = document.querySelector("#scope-deck .raw");
    if (r) r.textContent = (deckView === "gram" ? "spectrogram" : "spectrum") + ", 40 Hz to 20 kHz · click for " + (deckView === "gram" ? "bars" : "spectrogram");
  }
  if (specCv) {
    specCv.style.cursor = "pointer";
    specCv.title = "Click to switch between the spectrum's bars and a spectrogram";
    specCv.addEventListener("click", function () {
      deckView = deckView === "gram" ? "bars" : "gram";
      try { localStorage.setItem("abl-deck-view", deckView); } catch (e) { /* private window */ }
      deckLabel(); drawDeck(performance.now());
    });
    deckLabel();
  }
  function drawDeck(t) {
    if (!specCv || !deckVis) return;
    var rec = !analyser && playing() && window.SPECS && window.SPECS[current.src];
    if (rec && deckView === "gram") { drawCannedDeck(); return; }      // Safari: the clip's own spectrogram, with a playhead
    var canned = rec ? cannedColumn(rec) : null;                       // Safari's bars: read from that picture at the playhead;
    // a clip with no picture (one added after the site's build) falls through to the resting bars, not a blank panel
    var acc = css("--accent"), dim = css("--fig-dim"), on = (analyser && playing()) || !!canned;
    if (deckView === "gram") { drawGram(on); return; }
    // the spectrum, 40 Hz to 20 kHz on a log axis
    var s = fitCanvas(specCv), h = s.g, SW = s.w, SH = s.h, nb = 72, bw = SW / nb;
    h.clearRect(0, 0, SW, SH);
    var sr = actx ? actx.sampleRate : 48000, bins = analyser ? analyser.frequencyBinCount : 0;
    if (on && !canned) analyser.getFloatFrequencyData(fbuf);
    for (var b = 0; b < nb; b++) {
      var f0 = 40 * Math.pow(500, b / nb), f1 = 40 * Math.pow(500, (b + 1) / nb), v = -110;
      if (canned) {                                                     // the picture's rows run 20 kHz (top) to 40 Hz (foot)
        var r0 = Math.floor((1 - Math.log(f1 / 40) / Math.log(500)) * canned.h), r1 = Math.max(r0 + 1, Math.ceil((1 - Math.log(f0 / 40) / Math.log(500)) * canned.h)), mb = 0;
        mb = -200;
        for (var r = Math.max(0, r0); r < Math.min(canned.h, r1); r++) mb = Math.max(mb, canned.lv[r]);
        v = mb;
      } else if (on) {
        var k0 = Math.floor(f0 / (sr / 2) * bins), k1 = Math.max(k0 + 1, Math.ceil(f1 / (sr / 2) * bins)), m = -200;
        for (var k = k0; k < k1 && k < bins; k++) m = Math.max(m, fbuf[k]);
        v = m;
      }
      var lv = clamp((v + 100) / 80, 0, 1);
      if (!on) lv = reduced ? 0.02 : 0.02 + 0.015 * (1 + Math.sin(b * 0.7 + t / 400));
      peaksHold[b] = Math.max(lv, (peaksHold[b] || 0) - 0.008);
      var bh = lv * (SH - 8);
      var grad = h.createLinearGradient(0, SH, 0, SH - bh);
      grad.addColorStop(0, css("--blue")); grad.addColorStop(1, acc);
      h.fillStyle = grad; h.globalAlpha = on ? 0.9 : 0.35; h.fillRect(b * bw + 1, SH - bh, bw - 2, bh);
      h.globalAlpha = 0.9; h.fillStyle = acc; h.fillRect(b * bw + 1, SH - peaksHold[b] * (SH - 8) - 2, bw - 2, 1.5);
    }
    h.globalAlpha = 1; h.fillStyle = dim; h.font = "9px " + css("--mono");
    [100, 1000, 10000].forEach(function (f) { var x = Math.log(f / 40) / Math.log(500) * SW; h.fillText(hz(f), x + 3, 11); h.fillRect(x, 0, 1, 14); });
  }

  /* ---------- the sounds ---------- */
  var soundCards = [];
  function drawPeaks(cv, peaks, prog) {
    var c = fitCanvas(cv), g = c.g, W = c.w, H = c.h, n = peaks.length, bw = W / n, mx = 0.001;
    peaks.forEach(function (p) { mx = Math.max(mx, p); });
    g.clearRect(0, 0, W, H);
    var acc = css("--accent"), dim = css("--fig-dim");
    for (var i = 0; i < n; i++) {
      var hgt = Math.max(1, peaks[i] / mx * (H - 4));
      g.fillStyle = (i / n) < prog ? acc : dim; g.globalAlpha = (i / n) < prog ? 0.95 : 0.55;
      g.fillRect(i * bw, (H - hgt) / 2, Math.max(1, bw - 0.6), hgt);
    }
    g.globalAlpha = 1;
    if (prog > 0 && prog < 1) { g.fillStyle = acc; g.fillRect(prog * W, 0, 2, H); }      // the playhead in the play buttons' colour
  }
  var host = document.getElementById("sounds");
  if (host) M.sounds.forEach(function (s) {
    var b = document.createElement("button");
    b.type = "button"; b.className = "snd";
    var chain = (s.chain || []).filter(Boolean);
    b.innerHTML = '<span class="pb" aria-hidden="true">▶</span><span class="nm"></span><span class="meta"></span><canvas aria-hidden="true"></canvas>' +
      (chain.length ? '<span class="chainline"></span>' : "");
    b.querySelector(".nm").textContent = s.label;
    b.querySelector(".meta").textContent = (s.seconds ? s.seconds.toFixed(s.seconds % 1 ? 1 : 0) + " s · " : "") + (s.frozen ? "frozen · " : "") + (s.patch && s.preset && s.prompt ? s.preset + " · " + s.prompt : (s.prompt || s.preset || ""));
    if (chain.length) b.querySelector(".chainline").textContent = chain.join(" · ");
    b.setAttribute("aria-label", "Play " + s.label);
    host.appendChild(b);
    var card = { el: b, s: s, cv: b.querySelector("canvas") };
    soundCards.push(card);
    b.addEventListener("click", function (e) {
      if (e.target !== card.cv) { play(s.src, s.label, card, false, true); return; }
      var f = (e.clientX - card.cv.getBoundingClientRect().left) / card.cv.clientWidth;      // on the waveform: play from there
      if (current.owner !== card || !playing()) play(s.src, s.label, card, false, true);
      var go = function () { try { player.currentTime = f * (player.duration || s.seconds || 0); } catch (x) {} };
      if (player.readyState >= 1) go(); else player.addEventListener("loadedmetadata", go, { once: true });
    });
  });
  function paintCards() {
    soundCards.forEach(function (c) {
      var on = current.owner === c && playing();
      if (c.el.classList.contains("on") !== on) c.el.classList.toggle("on", on);
      var pbt = on ? (isLoading() ? "…" : "❚❚") : "▶", pbe = c.el.querySelector(".pb");
      if (pbe.textContent !== pbt) pbe.textContent = pbt;
      var prog = current.owner === c && player.duration ? player.currentTime / player.duration : 0;
      if (on || c.lastProg !== prog || !c.painted) { drawPeaks(c.cv, c.s.peaks, prog); c.lastProg = prog; c.painted = true; }
    });
    paintPieces();                                      // the tracks above are drawn with the cards
  }
  listeners.push(paintCards);
  window.addEventListener("resize", function () { soundCards.forEach(function (c) { c.painted = false; }); paintCards(); });

  /* ---------- the pieces: finished takes, from docs/pieces.json (bench/site_media.py --pieces-only) ---------- */
  var pieceCards = [], tracks = window.PIECES || [];
  function mmss(t) { t = Math.round(t || 0); return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0"); }
  var phost = document.getElementById("pieces");
  if (phost && phost.dataset.only) tracks = tracks.filter(function (p) { return p.id === phost.dataset.only; });      // a track's own page
  var SHARE = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 12.5V2.8M6.6 6 10 2.6 13.4 6M6 9H4.2v8.2h11.6V9H14"/></svg>';
  // the link of a track's own page, whose card shows its cover: the share menu on a touch screen, the clipboard elsewhere
  function share(p, b) {
    var url = new URL("drops/" + p.id + ".html", document.baseURI).href;
    if (navigator.share && window.matchMedia("(pointer: coarse)").matches) { navigator.share({ title: p.title + (p.by ? " by " + p.by : ""), url: url }).catch(function () {}); return; }
    var say = function (t) { var s = b.querySelector(".pc-said") || b.appendChild(document.createElement("span")); s.className = "pc-said"; s.setAttribute("role", "status"); s.textContent = t; clearTimeout(b.said); b.said = setTimeout(function () { s.remove(); }, 1600); };
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { say("Link copied"); }, function () { window.prompt("The track's link", url); });
    else window.prompt("The track's link", url);
  }
  if (phost) tracks.forEach(function (p) {
    if (window.SPECS && p.spec) window.SPECS[p.src] = p.spec;          // the deck's picture where the browser gives no copy
    var d = document.createElement("div");
    d.className = "piece";
    d.innerHTML = (p.cover ? '<img class="pc-cover" alt="">' : "") +
      '<div class="pc-main"><div class="pc-top"><button type="button" class="pb">▶</button><button type="button" class="ps" aria-label="Stop" title="Stop, back to the start">■</button>' +
      '<div class="pc-names"><span class="pc-by"></span><b class="pc-title"></b></div><span class="pc-date"></span></div>' +
      '<div class="pc-wave"><canvas aria-hidden="true"></canvas><span class="pc-at">0:00</span><span class="pc-len"></span></div>' +
      '<p class="pc-notes"></p></div><button type="button" class="pc-share" title="Share">' + SHARE + "</button>";
    d.querySelector(".pc-share").setAttribute("aria-label", "Share " + p.title);
    d.querySelector(".pc-share").addEventListener("click", function (e) { share(p, e.currentTarget); });
    if (p.cover) { var im = d.querySelector(".pc-cover"); im.src = p.cover; im.alt = "Cover of " + p.title + (p.by ? " by " + p.by : ""); }
    d.querySelector(".pc-title").textContent = p.title;
    d.querySelector(".pc-by").textContent = p.by || "";
    var dt = p.date ? new Date(p.date + "T12:00:00") : null;
    d.querySelector(".pc-date").textContent = dt ? dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : (p.year || "");
    d.querySelector(".pc-len").textContent = mmss(p.seconds);
    if (p.notes) d.querySelector(".pc-notes").textContent = p.notes; else d.querySelector(".pc-notes").remove();
    var label = p.title + (p.by ? " · " + p.by : "");
    d.querySelector(".pb").setAttribute("aria-label", "Play " + label);
    phost.appendChild(d);
    var card = { el: d, s: p, cv: d.querySelector("canvas") };
    pieceCards.push(card);
    d.querySelector(".pb").addEventListener("click", function () { play(p.src, label, card, false, true); });
    d.querySelector(".ps").addEventListener("click", function () { if (current.owner === card) { stop(); card.painted = false; paintPieces(); } });
    card.cv.addEventListener("click", function (e) {                   // a click on the waveform plays from there
      var f = (e.clientX - card.cv.getBoundingClientRect().left) / card.cv.clientWidth;
      if (current.owner !== card || !playing()) play(p.src, label, card, false, true);
      var go = function () { try { player.currentTime = f * (player.duration || p.seconds); } catch (x) {} };
      if (player.readyState >= 1) go(); else player.addEventListener("loadedmetadata", go, { once: true });
    });
  });
  var dn = document.getElementById("drops-n");
  if (dn) dn.textContent = tracks.length + (tracks.length === 1 ? " track" : " tracks") + ", " + mmss(tracks.reduce(function (n, p) { return n + (p.seconds || 0); }, 0));
  function paintPieces() {
    pieceCards.forEach(function (c) {
      var on = current.owner === c && playing();
      if (c.el.classList.contains("on") !== on) c.el.classList.toggle("on", on);
      var pbt = on ? (isLoading() ? "…" : "❚❚") : "▶", pbe = c.el.querySelector(".pb");
      if (pbe.textContent !== pbt) pbe.textContent = pbt;
      var prog = current.owner === c && player.duration ? player.currentTime / player.duration : 0;
      if (on || c.lastProg !== prog || !c.painted) {
        drawPeaks(c.cv, c.s.peaks, prog); c.lastProg = prog; c.painted = true;
        c.el.querySelector(".pc-at").textContent = mmss(current.owner === c ? player.currentTime : 0);
      }
    });
  }
  window.addEventListener("resize", function () { pieceCards.forEach(function (c) { c.painted = false; }); paintPieces(); });

  // Lookback's mix, step by step
  var lbHost = document.getElementById("lookback"), lbBtns = [];
  if (lbHost && M.lookback) M.lookback.steps.forEach(function (st) {
    var b = document.createElement("button");
    b.type = "button";
    var lv = clamp((st.rms_db + 75) / 50, 0.02, 1), dead = st.silence > 0.5;
    b.innerHTML = '<span class="lv"><i class="' + (dead ? "dead" : "") + '" style="height:' + (lv * 100).toFixed(0) + '%"></i></span><span>' + st.v + "</span>";
    b.title = "mix " + st.v + ": " + st.rms_db.toFixed(1) + " dBFS, " + Math.round(st.silence * 100) + "% of frames silent. Click to listen.";
    b.setAttribute("aria-label", "Lookback mix " + st.v + ", " + st.rms_db.toFixed(0).replace("-", "−") + " dBFS. Play");
    b.addEventListener("click", function () { play(st.src, "Lookback mix " + st.v + " · Warm drone · " + st.rms_db.toFixed(1) + " dBFS", b, false); });
    lbHost.appendChild(b); lbBtns.push(b);
  });
  listeners.push(function () { lbBtns.forEach(function (b) { b.classList.toggle("on", current.owner === b && playing()); }); });

  /* ---------- the SVG figures ---------- */
  var figs = [];
  var fio = "IntersectionObserver" in window ? new IntersectionObserver(function (es) {
    es.forEach(function (e) { figs.forEach(function (f) { if (f.el === e.target) f.visible = e.isIntersecting; }); });
  }, { rootMargin: "60px" }) : null;
  function addFig(id, init) {
    var el = document.getElementById(id);
    if (!el) return;
    var f = { el: el, svg: el.querySelector("svg"), visible: !fio, t0: performance.now(), draw: null };
    init(f);
    figs.push(f);
    f.redraw = function () { f.draw(reduced ? (f.still || 0) : performance.now() - f.t0); };
    f.redraw();
    if (fio) fio.observe(el);
  }
  function pressToggle(f, onToggle) {
    f.el.querySelectorAll("button[data-k]").forEach(function (b) {
      b.addEventListener("click", function () { var on = b.getAttribute("aria-pressed") !== "true"; b.setAttribute("aria-pressed", on ? "true" : "false"); onToggle(b.getAttribute("data-k"), on); f.redraw(); });
    });
  }
  function pressGroup(f, attr, onPick) {
    var bs = f.el.querySelectorAll("button[" + attr + "]");
    bs.forEach(function (b) { b.addEventListener("click", function () { bs.forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); }); onPick(b.getAttribute(attr)); f.redraw(); }); });
  }
  function sliders(f, onInput) {
    f.el.querySelectorAll("input[type=range]").forEach(function (inp) {
      var out = inp.parentNode.querySelector("output");
      inp.addEventListener("input", function () { onInput(inp.getAttribute("data-k"), parseFloat(inp.value), out); f.redraw(); });
    });
  }

  /* 1. the signal path */
  addFig("viz-path", function (f) {
    var st = { steer: true, layers: true, fx: true }, ro = f.el.querySelector(".readout");
    f.still = 1600;
    var LX0 = 150, LW = 300, NL = 12, laneY = 255;
    function lx(l) { return LX0 + (l / NL) * LW; }
    // the model's output, as drawn: partials; Steer brightens it, the layers add a lookback shimmer
    function model(ph, t) {
      var y = 0.62 * Math.sin(ph) + 0.22 * Math.sin(2 * ph + 0.4) + 0.08 * Math.sin(3 * ph);
      if (st.steer) y += 0.2 * Math.sin(5 * ph + t / 700) + 0.12 * Math.sin(8 * ph);
      if (st.layers) y = y * (0.75 + 0.25 * Math.sin(ph / 3.7 - t / 500)) + 0.15 * Math.sin(ph * 1.5 - 2.2);
      return y;
    }
    f.draw = function (t) {
      var s = "", i;
      // the prompt
      s += R(14, 40, 110, 70, "f-panel", ' rx="6" style="stroke:var(--fig-line)"');
      s += T(24, 60, "prompt", "f-dim t-xs t-up"); s += T(24, 78, "“warm drone”", "f-ink t-s"); s += T(24, 96, "seed 1", "f-dim t-s");
      s += L(124, 75, LX0 - 8, 75, "s-dim", ' stroke-dasharray="3 3"');
      // the transformer: twelve layers, the stream through them
      s += T(LX0, 24, "Magenta RT 2 · 12 transformer layers · one 40 ms frame per step", "f-dim t-xs t-up");
      for (i = 0; i < NL; i++) {
        var x0 = lx(i) + 3, w = LW / NL - 6;
        s += R(x0, 40, w, 70, "f-panel", ' rx="3" style="stroke:var(--fig-line)"');
        s += T(x0 + w / 2 - (i > 8 ? 6 : 3), 104, String(i + 1), "f-dim t-xs");
      }
      s += L(LX0, 75, LX0 + LW, 75, "s-ink", ' stroke-width="1.5" opacity="0.4"');
      var steerX = lx(6), unitX = lx(6) + 6;
      // Steer and the unit, at layer 6
      s += L(steerX, 112, steerX, 140, st.steer ? "s-acc" : "s-dim", ' stroke-width="1.5"');
      s += R(steerX - 44, 140, 60, 24, "f-bg", ' rx="4" style="stroke:' + (st.steer ? "var(--accent)" : "var(--fig-line)") + '"');
      s += C(steerX - 34, 152, 4, st.steer ? "f-acc" : "f-dim"); s += T(steerX - 26, 156, "Steer", st.steer ? "f-ink t-s" : "f-dim t-s");
      s += L(unitX, 112, unitX + 30, 178, st.layers ? "s-blue" : "s-dim", ' stroke-width="1.2"');
      s += R(unitX + 18, 172, 84, 24, "f-bg", ' rx="4" style="stroke:' + (st.layers ? "var(--blue)" : "var(--fig-line)") + '"');
      s += C(unitX + 28, 184, 4, st.layers ? "f-blue" : "f-dim"); s += T(unitX + 36, 188, "Lookback", st.layers ? "f-ink t-s" : "f-dim t-s");
      // tokens through the layers
      for (var k = 0; k < 7; k++) {
        var ph = ((t / 2200 + k / 7) % 1), x = LX0 - 6 + ph * (LW + 12), bent = x > steerX && (st.steer || st.layers);
        s += R(x - 3, 72 + (bent ? Math.sin(x / 7 + k) * 3 : 0) - 3, 6, 6, bent ? (st.steer ? "f-acc" : "f-blue") : "f-ink", ' opacity="0.9"');
      }
      // the codec, then the output section
      var CX = 488;
      s += L(LX0 + LW, 75, CX, 75, "s-dim", ' stroke-dasharray="3 3"');
      s += R(CX, 40, 70, 70, "f-panel", ' rx="6" style="stroke:var(--fig-line)"');
      s += T(CX + 10, 62, "codec", "f-ink t-s"); s += T(CX + 10, 80, "tokens →", "f-dim t-xs"); s += T(CX + 10, 92, "1,920 × 2", "f-dim t-xs");
      var boxes = [[576, 54, "level", "auto"], [638, 64, "sources", "added"], [710, 100, "effects", "4 slots"], [818, 54, "LP", "16 kHz"], [888, 58, "limiter", "· vol"]];
      boxes.forEach(function (b, j) {
        var lit = j !== 2 || st.fx;
        s += R(b[0], 40, b[1], 70, "f-panel", ' rx="6" style="stroke:' + (j === 2 && st.fx ? "var(--green)" : "var(--fig-line)") + '"');
        s += T(b[0] + 8, 62, b[2], lit ? "f-ink t-s" : "f-dim t-s"); s += T(b[0] + 8, 80, b[3], "f-dim t-xs");
        if (j === 2) ["drive", "chorus", "delay", "reverb"].forEach(function (nm, q) { s += R(b[0] + 6 + q * 22, 88, 20, 12, q > 1 && st.fx ? "f-green" : "f-dim", ' rx="2" opacity="' + (q > 1 && st.fx ? 0.55 : 0.2) + '"'); s += T(b[0] + 8 + q * 22, 97, nm.slice(0, 3), "f-bg t-xs", ' style="font-size:7px"'); });
      });
      s += L(CX + 70, 75, 576, 75, "s-dim"); s += L(630, 75, 638, 75, "s-dim"); s += L(702, 75, 710, 75, "s-dim"); s += L(810, 75, 818, 75, "s-dim"); s += L(872, 75, 888, 75, "s-dim");
      // the audio lane, from the codec to the card
      s += T(CX, laneY - 70, "the audio, as drawn", "f-dim t-xs t-up");
      var d = "", dw = "", X0 = CX, X1 = 946, n = 220;
      for (i = 0; i <= n; i++) {
        var xx = X0 + (X1 - X0) * i / n, p = xx / 9 - t / 140, y = model(p, t);
        var fxK = st.fx ? clamp((xx - 710) / 60, 0, 1) : 0;
        if (fxK > 0) y = y + fxK * (0.35 * model(p - 3.1, t) + 0.22 * model(p - 7.3, t) + 0.09 * Math.sin(p * 13 + t / 90));
        if (xx > 888) y = Math.tanh(y * 1.3);
        var yy = laneY - y * 34;
        d += (i ? "L" : "M") + xx.toFixed(1) + " " + yy.toFixed(1);
      }
      s += P(d, "s-acc", ' stroke-width="1.6" style="filter:drop-shadow(0 0 3px var(--accent))"');
      [576, 638, 710, 818, 888].forEach(function (bx) { s += L(bx, 112, bx, laneY + 44, "s-line", ' stroke-dasharray="2 4"'); });
      s += T(X1 - 30, laneY + 60, "out", "f-dim t-xs t-up");
      f.svg.innerHTML = s;
      var parts = [];
      parts.push(st.steer ? "Steer adds the brightness direction at layer 6" : "Steer off: the doses play at 0");
      parts.push(st.layers ? "Lookback at layer 6 changes what layers 7 to 12 read" : "Model layers off: the model plays without vector bending");
      parts.push(st.fx ? "Delay and Reverb are lit in slots 3 and 4" : "Effects bypassed");
      var msg = parts.join(" · ") + ".";
      if (ro.textContent !== msg) ro.textContent = msg;
    };
    pressToggle(f, function (k, on) { st[k] = on; });
  });

  /* 2. frames ahead of the card */
  addFig("viz-frames", function (f) {
    var lead = 2, ro = f.el.querySelector(".readout"), SLOW = 9, FW = 62, PX = 150, DEV = 22, move = null;
    f.still = 4000;
    function stepMs(k) { var r = Math.sin(k * 12.9898) * 43758.5453; r -= Math.floor(r); return 23.5 + 3 * r; }
    f.draw = function (now) {
      var t = now / SLOW, s = "", i;            // t in model milliseconds
      var playing = Math.floor(t / 40), inFrame = t - playing * 40;
      var written = playing + lead, prog = clamp(inFrame / stepMs(written + 1), 0, 1);
      s += T(16, 22, "the model writes ahead; the card plays one frame every 40 ms (slowed " + SLOW + "×)", "f-dim t-xs t-up");
      // the track
      s += L(10, 110, 510, 110, "s-line");
      for (var k = playing - 2; k <= written + 1; k++) {
        var x = PX + (k * 40 - t) * FW / 40;
        if (x > 510 || x + FW < 10) continue;
        var cls = "f-panel", op = 1, lab = "";
        if (k > written) { cls = "f-acc"; op = 0.25; }
        var moved = move && k >= move.k;
        s += R(x + 2, 72, FW - 4, 76, moved ? (k > written ? "f-acc" : "f-acc") : "f-panel", ' rx="4" style="stroke:' + (moved ? "var(--accent)" : "var(--fig-line)") + '" opacity="' + (k > written ? 0.35 : moved ? 0.55 : 1) + '"');
        if (k === written + 1) s += R(x + 2, 72 + 76 * (1 - prog), FW - 4, 76 * prog, "f-acc", ' rx="4" opacity="0.6"');
        // a little waveform inside each written frame
        if (k <= written) {
          var d = "";
          for (var j = 0; j <= 20; j++) { var px = x + 5 + j * (FW - 10) / 20, ph = (k * 20 + j) / 2.6; d += (j ? "L" : "M") + px.toFixed(1) + " " + (110 - (0.6 * Math.sin(ph) + 0.3 * Math.sin(ph * 2.7 + k) + (moved ? 0.35 * Math.sin(ph * 6) : 0)) * 22).toFixed(1); }
          s += P(d, moved ? "s-acc" : "s-blue", ' stroke-width="1.1" opacity="0.9"');
        }
        if (k >= playing && k <= written + 1) s += T(x + FW / 2 - 8, 164, k === written + 1 ? "next" : (k === playing ? "now" : "+" + (k - playing)), "f-dim t-xs");
      }
      // the playhead (the card) and the speaker
      s += L(PX, 60, PX, 160, "s-red", ' stroke-width="2"');
      s += T(PX - 26, 54, "the card", "f-red t-xs t-up");
      
      // step times against the budget
      var BY = 290, BH = 80;
      s += T(16, 196, "step time against the 40 ms budget (Magenta RT 2 small, Apple M5)", "f-dim t-xs t-up");
      s += L(16, BY - BH * 40 / 45, 504, BY - BH * 40 / 45, "s-red", ' stroke-dasharray="4 3"'); s += T(470, BY - BH * 40 / 45 - 4, "40 ms", "f-red t-xs");
      for (i = 0; i < 24; i++) {
        var kk = written + 1 - 23 + i, ms = stepMs(kk), hh = BH * ms / 45, cur = i === 23;
        s += R(16 + i * 20, BY - (cur ? hh * prog : hh), 14, cur ? hh * prog : hh, cur ? "f-acc" : "f-blue", ' opacity="' + (cur ? 0.9 : 0.55) + '"');
      }
      s += L(16, BY, 504, BY, "s-dim");
      f.svg.innerHTML = s;
      var msg;
      if (move) {
        if (t >= move.heard) msg = "That move was heard " + Math.round(move.heard - move.t) + " ms after it was made: " + Math.round(move.wait) + " ms waiting for the next step, then " + lead + " × 40 ms in the buffer and the card's " + DEV + " ms.";
        else msg = "Waiting: the move goes into frame +" + (move.k - playing) + ", heard when it reaches the card.";
      } else msg = "Buffer " + lead + " frames: about " + (lead * 40 + DEV) + " ms from a move to the sound, with " + (40 - 25) + " ms to spare at each step.";
      if (ro.textContent !== msg) ro.textContent = msg;
    };
    sliders(f, function (k, v, out) { lead = Math.round(v); out.textContent = lead; move = null; });
    f.el.querySelector("[data-act=move]").addEventListener("click", function () {
      // the move goes into the next step, which writes frame playing + lead + 1; that frame
      // reaches the card lead frames after the step starts, and the card adds its own delay
      var t = (performance.now() - f.t0) / SLOW, playing = Math.floor(t / 40), startNext = (playing + 1) * 40;
      move = { t: t, k: playing + lead + 1, wait: startNext - t, heard: startNext + lead * 40 + DEV };
    });
  });

  /* 3. the Brightness knob, on real renders */
  addFig("viz-knob", function (f) {
    var B = M.brightness || { steps: [] }, steps = B.steps || [], safe = B.safe || [-1, 1];
    // the lowest bands hold no FFT bin at this resolution (−180 dB): draw them as their neighbours
    steps.forEach(function (st) { st.ltas = st.ltas.map(function (v, i, a) { if (v > -100) return v; var l = i - 1, r = i + 1; while (l >= 0 && a[l] <= -100) l--; while (r < a.length && a[r] <= -100) r++; var vl = l >= 0 ? a[l] : null, vr = r < a.length ? a[r] : null; return vl == null ? (vr == null ? -120 : vr) : vr == null ? vl : (vl + vr) / 2; }); });
    var ro = f.el.querySelector(".readout"), full = false, listen = false, travel = travelOf(0), shown = null, lastNearest = null;
    var CX = 150, CY = 165, RK = 80, A0 = Math.PI * 0.75, A1 = Math.PI * 2.25;
    var lo = -110, hi = -100;
    steps.forEach(function (s) { s.ltas.forEach(function (v) { if (v > -100) { lo = Math.max(lo, Math.min(lo === -110 ? v : lo, v)); hi = Math.max(hi, v); } }); });
    lo = hi - 60;
    var def = steps.filter(function (s) { return s.v === 0; })[0] || steps[0];
    function dose() { return full ? -1 + 2 * travel : along(travel); }
    function travelFor(v) { return full ? (v + 1) / 2 : travelOf(v); }
    function nearest() { var v = dose(), best = steps[0]; steps.forEach(function (s) { if (Math.abs(s.v - v) < Math.abs(best.v - v)) best = s; }); return best; }
    function ang(tr) { return A0 + (A1 - A0) * tr; }
    var bars = [];
    f.still = 0;
    f.draw = function (t) {
      if (!steps.length) { f.svg.innerHTML = T(20, 40, "no renders", "f-dim t-s"); return; }
      var v = dose(), nb = nearest(), s = "", i;
      if (nb !== lastNearest) { lastNearest = nb; if (listen) swapTo(nb.src, "Brightness " + fmtS(nb.v, 2) + " · Warm drone · seed 1", f); }
      // the knob's arc: the travel, the measured range, the steps
      s += P(arcPath(CX, CY, RK + 14, A0, A1), "s-line", ' stroke-width="10" stroke-linecap="round"');
      if (full) {
        var a = ang(travelFor(safe[0])), b = ang(travelFor(safe[1]));
        s += P(arcPath(CX, CY, RK + 14, a, b), "s-acc", ' stroke-width="10" opacity="0.35"');
      } else s += P(arcPath(CX, CY, RK + 14, A0, A1), "s-acc", ' stroke-width="10" stroke-linecap="round" opacity="0.35"');
      steps.forEach(function (st) {
        if (!full && (st.v < safe[0] - 1e-9 || st.v > safe[1] + 1e-9)) return;
        var an = ang(travelFor(st.v)), r0 = RK + 6, r1 = RK + 24, br = st.broken && st.broken.length;
        s += L((CX + r0 * Math.cos(an)).toFixed(1), (CY + r0 * Math.sin(an)).toFixed(1), (CX + r1 * Math.cos(an)).toFixed(1), (CY + r1 * Math.sin(an)).toFixed(1), br ? "s-red" : (st === nb ? "s-acc" : "s-dim"), ' stroke-width="' + (st === nb ? 3 : 1.5) + '"');
        if ([-1, -0.2, 0, 0.15, 0.4, 1].indexOf(st.v) >= 0) { var r2 = RK + 38; s += T((CX + r2 * Math.cos(an) - 12).toFixed(1), (CY + r2 * Math.sin(an) + 4).toFixed(1), fmtS(st.v, st.v % 1 ? 2 : 0), br ? "f-red t-xs" : "f-dim t-xs"); }
      });
      s += C(CX, CY, RK - 4, "f-panel", ' style="stroke:var(--fig-line)"');
      s += C(CX, CY, RK - 22, "f-bg", ' style="stroke:var(--fig-line)"');
      var an2 = ang(travel);
      s += L(CX + (RK - 46) * Math.cos(an2), CY + (RK - 46) * Math.sin(an2), CX + (RK - 8) * Math.cos(an2), CY + (RK - 8) * Math.sin(an2), "s-acc", ' stroke-width="5" stroke-linecap="round" style="filter:drop-shadow(0 0 4px var(--accent))"');
      s += T(CX - 34, CY + 6, fmtS(v, 3), "f-ink t-l");
      s += T(CX - 33, CY + 24, "brightness", "f-dim t-xs t-up");
      s += C(CX, CY, RK + 30, "knob-hit", ' fill="transparent"');
      // the spectrum of the nearest render, eased
      var SX = 330, SW = 610, SY = 40, SH = 220, n = nb.ltas.length;
      s += T(SX, 28, "long-term spectrum of the render at " + fmtS(nb.v, 2) + " (bars) and at 0 (outline) · 40 Hz to 20 kHz", "f-dim t-xs t-up");
      for (i = 0; i < n; i++) {
        var target = clamp((nb.ltas[i] - lo) / (hi - lo), 0, 1);
        bars[i] = bars[i] == null ? target : bars[i] + (target - bars[i]) * 0.18;
        var jit = reduced ? 0 : 0.012 * Math.sin(t / 120 + i * 1.3);
        var hgt = clamp(bars[i] + jit, 0, 1) * SH, x = SX + i * SW / n;
        s += R(x + 1, SY + SH - hgt, SW / n - 2, hgt, "f-acc", ' opacity="' + (0.35 + 0.55 * bars[i]) + '"');
      }
      var od = "";
      def.ltas.forEach(function (vv, j) { var y = SY + SH - clamp((vv - lo) / (hi - lo), 0, 1) * SH, x0 = SX + j * SW / n, x1 = x0 + SW / n; od += (j ? "L" : "M") + x0.toFixed(1) + " " + y.toFixed(1) + " L" + x1.toFixed(1) + " " + y.toFixed(1); });
      s += P(od, "s-blue", ' stroke-width="1.2" opacity="0.9"');
      s += L(SX, SY + SH, SX + SW, SY + SH, "s-dim");
      function fx(fq) { return SX + SW * Math.log(fq / 40) / Math.log(500); }
      [100, 1000, 10000].forEach(function (fq) { s += L(fx(fq), SY + SH, fx(fq), SY + SH + 5, "s-dim"); s += T(fx(fq) - 12, SY + SH + 16, hz(fq), "f-dim t-xs"); });
      var cx = fx(Math.max(40, nb.centroid_hz));
      s += L(cx, SY, cx, SY + SH, "s-green", ' stroke-width="1.5" stroke-dasharray="4 3"');
      s += T(Math.min(cx + 5, SX + SW - 110), SY + 12, "centroid " + hz(nb.centroid_hz), "f-green t-xs");
      // the render's waveform
      var WY = 330, WH = 34, pk = nb.peaks, mx = 0.001;
      pk.forEach(function (p) { mx = Math.max(mx, p); });
      var prog = (listen && current.owner === f && playing() && player.duration) ? player.currentTime / player.duration : -1;
      for (i = 0; i < pk.length; i++) { var hh = pk[i] / mx * WH, xw = SX + i * SW / pk.length; s += R(xw, WY - hh / 2, Math.max(1, SW / pk.length - 1), hh, (i / pk.length) < prog ? "f-acc" : "f-dim", ' opacity="0.8"'); }
      s += T(SX, WY - WH / 2 - 8, "the render, 3 s · peak scaled · level " + nb.rms_db.toFixed(1) + " dBFS (" + fmtS(nb.rms_db - def.rms_db, 1) + " dB against 0)", "f-dim t-xs t-up");
      // travel to value, small
      var GX = 40, GY = 382, GW = 220, GH = 44;
      s += R(GX, GY - GH, GW, GH, "f-panel", ' rx="3"');
      var gd = "";
      for (i = 0; i <= 60; i++) { var tr = i / 60, vv2 = full ? -1 + 2 * tr : along(tr); gd += (i ? "L" : "M") + (GX + tr * GW).toFixed(1) + " " + (GY - GH / 2 - vv2 / 1 * GH / 2).toFixed(1); }
      s += P(gd, "s-acc", ' stroke-width="1.4"');
      s += C(GX + travel * GW, GY - GH / 2 - v * GH / 2, 3.5, "f-acc");
      s += T(GX, GY + 14, "travel →  (" + (full ? "straight, −1 to 1" : "calibrated") + ")", "f-dim t-xs");
      f.svg.innerHTML = s;
      var msg = "dose " + fmtS(v, 3) + " · nearest render " + fmtS(nb.v, 2) + ": level " + fmtS(nb.rms_db - def.rms_db, 1) + " dB against 0, centroid " + hz(nb.centroid_hz) + (nb.broken && nb.broken.length ? " · broken: " + nb.broken.join("; ") : "") + (v < safe[0] - 1e-9 || v > safe[1] + 1e-9 ? " · outside the measured range" : "");
      if (ro.textContent !== msg) ro.textContent = msg;
    };
    // turning: drag up and down, the wheel, the arrow keys
    var svg = f.svg, drag = null;
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-hidden", "false"); svg.setAttribute("role", "slider"); svg.setAttribute("aria-label", "Brightness knob");
    function setTravel(tr) { travel = clamp(tr, 0, 1); svg.setAttribute("aria-valuenow", dose().toFixed(3)); f.redraw(); }
    svg.addEventListener("pointerdown", function (e) { var r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * 960; if (x > 300) return; drag = { y: e.clientY, tr: travel }; svg.setPointerCapture(e.pointerId); e.preventDefault(); });
    svg.addEventListener("pointermove", function (e) { if (drag) setTravel(drag.tr + (drag.y - e.clientY) / 260); });
    svg.addEventListener("pointerup", function () { drag = null; });
    svg.addEventListener("wheel", function (e) { var r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * 960; if (x > 300) return; e.preventDefault(); setTravel(travel - e.deltaY / 1200); }, { passive: false });
    svg.addEventListener("keydown", function (e) {
      if (e.key === "ArrowUp" || e.key === "ArrowRight") { setTravel(travel + 0.02); e.preventDefault(); }
      if (e.key === "ArrowDown" || e.key === "ArrowLeft") { setTravel(travel - 0.02); e.preventDefault(); }
    });
    f.el.querySelector("[data-act=listen]").addEventListener("click", function (e) {
      listen = !listen; e.currentTarget.setAttribute("aria-pressed", listen ? "true" : "false");
      if (listen) { var nb = nearest(); lastNearest = nb; play(nb.src, "Brightness " + fmtS(nb.v, 2) + " · Warm drone · seed 1", f, true); }
      else if (current.owner === f) player.pause();
    });
    f.el.querySelector("[data-act=full]").addEventListener("click", function (e) {
      var v = dose(); full = !full; e.currentTarget.setAttribute("aria-pressed", full ? "true" : "false");
      travel = travelFor(clamp(v, full ? -1 : (safe[0]), full ? 1 : safe[1])); f.redraw();
    });
    listeners.push(function () { if (current.owner !== f && listen) { listen = false; f.el.querySelector("[data-act=listen]").setAttribute("aria-pressed", "false"); } });
  });

  /* 4. an LFO on the Brightness knob, moving it along its travel */
  addFig("viz-lfo", function (f) {
    var shape = "sine", depth = 0.35, base = travelOf(0), ro = f.el.querySelector(".readout"), RATE = 4200;
    f.still = 1000;
    function lfo(ph) {
      ph = ph - Math.floor(ph);
      if (shape === "tri") return ph < 0.5 ? 4 * ph - 1 : 3 - 4 * ph;
      if (shape === "square") return ph < 0.5 ? 1 : -1;
      return Math.sin(ph * 2 * Math.PI);
    }
    f.draw = function (t) {
      var s = "", i, ph = t / RATE, tr = clamp(base + depth * 0.5 * lfo(ph), 0, 1), v = along(tr);
      var CX = 110, CY = 170, RK = 66, A0 = Math.PI * 0.75, A1 = Math.PI * 2.25;
      function ang(x) { return A0 + (A1 - A0) * x; }
      s += P(arcPath(CX, CY, RK + 12, A0, A1), "s-line", ' stroke-width="8" stroke-linecap="round"');
      var r0 = clamp(base - depth * 0.5, 0, 1), r1 = clamp(base + depth * 0.5, 0, 1);
      s += P(arcPath(CX, CY, RK + 12, ang(r0), ang(r1) + 0.001), "s-green", ' stroke-width="8" stroke-linecap="round" opacity="0.55"');
      s += C(CX, CY, RK - 4, "f-panel", ' style="stroke:var(--fig-line)"');
      var a = ang(tr);
      s += L(CX + (RK - 34) * Math.cos(a), CY + (RK - 34) * Math.sin(a), CX + (RK - 6) * Math.cos(a), CY + (RK - 6) * Math.sin(a), "s-acc", ' stroke-width="4" stroke-linecap="round"');
      var ab = ang(base);
      s += C(CX + (RK + 12) * Math.cos(ab), CY + (RK + 12) * Math.sin(ab), 3, "f-ink");
      s += T(CX - 28, CY + 5, fmtS(v, 3), "f-ink t-m");
      s += T(CX - 36, CY + 112, "the ring: the route's depth", "f-dim t-xs");
      // the LFO and what it does to the dose, over two cycles
      var GX = 230, GW = 270, G1 = 60, G2 = 190, GH = 46;
      s += T(GX, 30, "LFO 1, along the travel", "f-dim t-xs t-up");
      s += T(GX, G2 - GH - 18, "the dose it plays, through the curve", "f-dim t-xs t-up");
      var d1 = "", d2 = "";
      for (i = 0; i <= 160; i++) {
        var p2 = ph - 2 + i / 80, trr = clamp(base + depth * 0.5 * lfo(p2), 0, 1), vv = along(trr), x = GX + i / 160 * GW;
        d1 += (i ? "L" : "M") + x.toFixed(1) + " " + (G1 - (trr - base) / 0.5 * GH * 0.9).toFixed(1);
        d2 += (i ? "L" : "M") + x.toFixed(1) + " " + (G2 - clamp(vv / 0.3, -1.4, 1.4) * GH * 0.7).toFixed(1);
      }
      s += L(GX, G1, GX + GW, G1, "s-line"); s += L(GX, G2, GX + GW, G2, "s-line");
      s += P(d1, "s-green", ' stroke-width="1.5"'); s += P(d2, "s-acc", ' stroke-width="1.8" style="filter:drop-shadow(0 0 3px var(--accent))"');
      s += C(GX + GW, G1 - (tr - base) / 0.5 * GH * 0.9, 3.5, "f-green"); s += C(GX + GW, G2 - clamp(v / 0.3, -1.4, 1.4) * GH * 0.7, 3.5, "f-acc");
      s += T(GX + GW - 40, G2 + GH + 4, "0 = default", "f-dim t-xs");
      f.svg.innerHTML = s;
      var msg = "travel " + tr.toFixed(2) + " → dose " + fmtS(v, 3) + " · the swing spans " + fmtS(along(r0), 2) + " to " + fmtS(along(r1), 2);
      if (ro.textContent !== msg) ro.textContent = msg;
    };
    pressGroup(f, "data-shape", function (m) { shape = m; });
    sliders(f, function (k, v, out) { depth = v; out.textContent = v.toFixed(2); });
  });

  // for the units page's own script
  // and for the chain pages' figures (chain.js): the figure frame and the SVG helpers
  window.AAFIG = { add: addFig, pressGroup: pressGroup, pressToggle: pressToggle, sliders: sliders, T: T, R: R, L: L, C: C, P: P, clamp: clamp, fmtS: fmtS, reduced: reduced };
  window.AA = { play: play, isPlaying: playing, isLoading: isLoading, stop: stop, player: player, onChange: function (f) { listeners.push(f); }, current: function () { return current; }, css: css };

  /* ---------- the frame loop ---------- */
  var lastCards = 0;
  var lastDraw = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (now - lastDraw < 32) return;                 // at most about 30 redraws a second
    lastDraw = now;
    drawHero(now);
    drawDeck(now);
    figs.forEach(function (f) { if (f.visible) f.draw(now - f.t0); });
    (window.AA_FRAME || []).forEach(function (fn) { fn(now); });
    if (playing() && now - lastCards > 50) { paintCards(); lastCards = now; }
  }
  paintCards();
  if (!reduced) requestAnimationFrame(frame);
  else { drawHero(0); setInterval(function () { drawDeck(0); figs.forEach(function (f) { if (f.visible) f.redraw(); }); if (playing()) paintCards(); }, 200); }
})();
