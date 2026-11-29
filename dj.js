// Slightly Epic Radio — DJ page (the site's home page).
//
// Decks each hold one station. "1 at a time" mode (the default) lets only one
// deck play: starting a deck stops the others. "Mix" mode lets decks play
// together and adds solo, crossfader assignment and the crossfader.
//
// All audio runs through one Web Audio graph so it can be mixed and recorded:
//
//   <audio> → MediaElementSource → deck gain (fader · mute · solo) → crossfader gain
//           → mix bus ─┬→ master gain → master meter → speakers
//                      └→ recorder tap (dj-recorder-worklet.js) → dj-record-worker.js
//
// Web Audio can only hear a stream the page is allowed to read (CORS), so every
// stream goes through the proxy Worker, which sends Access-Control-Allow-Origin.
// The recording taps the mix bus before the master volume, so the listening
// level doesn't change the recording's level.
//
// Saved in localStorage 'ser.dj': mode, master, crossfader, recording format and
// the decks (station, volume, crossfader side). Shares the embed player's
// BroadcastChannel, so only one player plays across tabs.
(function () {
  'use strict';

  var CFG = window.SER_CONFIG || {};
  var PROXY = (CFG.PROXY_BASE || '').replace(/\/+$/, '');
  var POLL_MS = CFG.META_POLL_MS || 20000;
  var MAX_DECKS = 6;                    // every deck is a stream through the Worker
  var REC_MAX_S = { mp3: 3 * 3600, wav: 30 * 60 }; // WAV is ~11 MB a minute

  var $ = function (id) { return document.getElementById(id); };
  var root = document.documentElement;
  var rack = $('rack'), addBtn = $('add-deck'), tpl = $('deck-tpl'), hint = $('hint');
  var masterIn = $('master'), masterVu = $('master-vu'), xfadeIn = $('xfade');
  var recBox = $('rec'), recBtn = $('rec-btn'), recTime = $('rec-time'), recFmt = $('rec-fmt');
  var recDl = $('rec-dl'), recNote = $('rec-note');
  var modeBtns = document.querySelectorAll('.mode button');

  // ── storage (may throw in private mode / blocked storage) ────────────────
  var store = {
    get: function (k) { try { return localStorage.getItem('ser.' + k); } catch (_) { return null; } },
    set: function (k, v) { try { localStorage.setItem('ser.' + k, v); } catch (_) {} },
  };
  function loadSaved() {
    try { var s = JSON.parse(store.get('dj')); if (s && typeof s === 'object') return s; } catch (_) {}
    return {};
  }
  var saved = loadSaved();
  var cfg = {
    mode: saved.mode === 'mix' ? 'mix' : 'single',
    master: num(saved.master, 80),
    xfade: num(saved.xfade, 50),
    recFormat: saved.recFormat === 'wav' ? 'wav' : 'mp3',
  };
  function num(v, d) { v = Number(v); return isFinite(v) ? Math.max(0, Math.min(100, v)) : d; }

  var saveTimer = null, booted = false; // nothing is saved until the decks are restored
  function save() {
    if (!booted) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      store.set('dj', JSON.stringify({
        mode: cfg.mode, master: cfg.master, xfade: cfg.xfade, recFormat: cfg.recFormat,
        decks: decks.map(function (d) { return { streamUrl: d.station && d.station.streamUrl, vol: d.vol, assign: d.assign }; }),
      }));
    }, 150);
  }

  // ── stations ─────────────────────────────────────────────────────────────
  var stations = [];
  function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
  function loadStations() {
    return fetch('stations.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (data) { stations = (data.stations || []).filter(function (s) { return s.streamUrl; }); });
  }
  function byStream(url) {
    return url ? stations.find(function (s) { return s.streamUrl === url; }) || null : null;
  }
  function findStation(key) {
    if (!key) return null;
    return stations.find(function (s) { return String(s.id) === key; })
        || stations.find(function (s) { return slug(s.title) === slug(key); })
        || null;
  }
  function nextFreeStation() {
    var used = decks.map(function (d) { return d.station; });
    return stations.find(function (s) { return used.indexOf(s) < 0; }) || stations[0];
  }
  function streamSrc(st) {
    return PROXY ? PROXY + '/stream?u=' + encodeURIComponent(st.streamUrl) : st.streamUrl;
  }

  // ── audio graph ──────────────────────────────────────────────────────────
  var ctx = null, mixBus, masterGain, masterAnalyser;
  function ensureAudio() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return ctx; }
    var AC = window.AudioContext || window.webkitAudioContext;
    try { ctx = new AC({ latencyHint: 'playback' }); } catch (_) { ctx = new AC(); }
    mixBus = ctx.createGain();
    masterGain = ctx.createGain();
    masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 1024;
    mixBus.connect(masterGain);
    masterGain.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);
    applyMaster();
    decks.forEach(function (d) { d.connect(); });
    applyGains(true);
    return ctx;
  }
  function ramp(param, v, now) {
    if (!ctx) return;
    if (now) param.value = v; else param.setTargetAtTime(v, ctx.currentTime, 0.02);
  }
  function applyMaster() { if (masterGain) ramp(masterGain.gain, cfg.master / 100); }

  // Fader, mute, solo and crossfader → every deck's two gain stages.
  function applyGains(now) {
    var mix = cfg.mode === 'mix';
    var anySolo = mix && decks.some(function (d) { return d.solo; });
    var x = cfg.xfade / 100;
    var sideA = Math.cos(x * Math.PI / 2), sideB = Math.sin(x * Math.PI / 2); // equal-power
    decks.forEach(function (d) {
      var silenced = d.muted || (anySolo && !d.solo);
      d.el.classList.toggle('silenced', silenced);
      if (!d.gain) return;
      ramp(d.gain.gain, silenced ? 0 : d.vol / 100, now);
      ramp(d.xf.gain, !mix || d.assign === 'thru' ? 1 : d.assign === 'A' ? sideA : sideB, now);
    });
  }

  // ── decks ────────────────────────────────────────────────────────────────
  var decks = [];
  var instanceId = Math.random().toString(36).slice(2);
  var channel = null;
  try { channel = new BroadcastChannel('slightly-epic-radio'); } catch (_) {}

  function Deck(init) {
    var d = this;
    init = init || {};
    d.station = byStream(init.streamUrl) || nextFreeStation();
    d.vol = num(init.vol, 80);
    d.assign = init.assign === 'A' || init.assign === 'B' ? init.assign : 'thru';
    d.muted = false; d.solo = false;
    d.wantPlaying = false; d.startedAt = 0;
    d.metaTimer = null; d.metaAbort = null; d.npFull = '';
    d.gain = d.xf = d.analyser = d.source = null;
    d.level = 0;

    d.audio = new Audio();
    d.audio.preload = 'none';
    d.audio.crossOrigin = 'anonymous'; // needed for Web Audio to hear the stream

    var el = d.el = tpl.content.firstElementChild.cloneNode(true);
    d.q = function (s) { return el.querySelector(s); };
    d.sel = d.q('.station'); d.playBtn = d.q('.play'); d.lcdTrack = d.q('.lcd-track'); d.lcdText = d.q('.lcd-text');
    d.img = d.q('.label-img'); d.fader = d.q('.deck-vol'); d.vu = d.q('.vu');
    d.muteBtn = d.q('.mute'); d.soloBtn = d.q('.solo');

    stations.forEach(function (s, i) {
      var o = document.createElement('option');
      o.value = String(i); o.textContent = s.title;
      d.sel.appendChild(o);
    });
    d.img.addEventListener('error', function () { d.img.hidden = true; });

    d.playBtn.addEventListener('click', function () { if (d.wantPlaying) d.stop(); else d.start(); });
    d.sel.addEventListener('change', function () {
      var st = stations[Number(d.sel.value)];
      if (!st) return;
      var was = d.wantPlaying;
      if (was) d.stopMeta();
      d.show(st);
      if (was) d.start();
      else d.setState('idle');
      save();
    });
    d.fader.addEventListener('input', function () { d.setVol(Number(d.fader.value)); save(); });
    d.muteBtn.addEventListener('click', function () {
      d.muted = !d.muted; d.muteBtn.setAttribute('aria-pressed', String(d.muted)); applyGains();
    });
    d.soloBtn.addEventListener('click', function () {
      d.solo = !d.solo; d.soloBtn.setAttribute('aria-pressed', String(d.solo)); applyGains();
    });
    el.querySelectorAll('.assign button').forEach(function (b) {
      b.addEventListener('click', function () { d.setAssign(b.dataset.assign); save(); });
    });
    d.q('.x').addEventListener('click', function () { removeDeck(d); });

    var a = d.audio;
    a.addEventListener('playing', function () {
      if (!d.wantPlaying) return;
      d.setState('playing');
      if (!d.metaTimer) d.startMeta();
      updateMediaSession();
    });
    a.addEventListener('waiting', function () { if (d.wantPlaying) d.setState('loading'); });
    a.addEventListener('error', function () {
      if (!d.wantPlaying || !a.getAttribute('src')) return;
      d.wantPlaying = false;
      d.stopMeta();
      d.setState('error');
      d.setText('Station offline — try another');
      afterPlaybackChange();
    });
    a.addEventListener('ended', function () { if (d.wantPlaying) d.start(); }); // stream dropped → reconnect

    d.setVol(d.vol);
    d.setAssign(d.assign);
    d.show(d.station);
    d.setState('idle');
    if (ctx) d.connect();
  }

  Deck.prototype.connect = function () {
    if (this.source || !ctx) return;
    this.source = ctx.createMediaElementSource(this.audio);
    this.gain = ctx.createGain();
    this.xf = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.source.connect(this.gain);
    this.gain.connect(this.xf);
    this.xf.connect(mixBus);
    this.xf.connect(this.analyser);
  };
  Deck.prototype.disconnect = function () {
    [this.source, this.gain, this.xf, this.analyser].forEach(function (n) { if (n) try { n.disconnect(); } catch (_) {} });
  };

  Deck.prototype.setState = function (s) {
    this.el.dataset.state = s;
    var on = s === 'playing' || s === 'loading';
    this.playBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.playBtn.setAttribute('aria-label', (on ? 'Stop ' : 'Play ') + (this.station ? this.station.title : ''));
    if (s === 'idle') this.setText(this.station ? this.station.title : '');
  };

  Deck.prototype.setText = function (text) {
    if (text === this.npFull) return;
    this.npFull = text;
    var track = this.lcdTrack, span = this.lcdText;
    track.classList.remove('scroll');
    span.textContent = text;
    requestAnimationFrame(function () {
      if (span.scrollWidth > track.clientWidth + 2) {
        span.textContent = '';
        for (var i = 0; i < 2; i++) { var b = document.createElement('b'); b.textContent = text; span.appendChild(b); }
        track.style.setProperty('--marquee-dur', Math.max(8, text.length * 0.28) + 's');
        track.classList.add('scroll');
      }
    });
  };

  Deck.prototype.show = function (st) {
    this.station = st;
    this.sel.value = String(stations.indexOf(st));
    if (st.logo) { this.img.hidden = false; this.img.src = st.logo; }
    else { this.img.hidden = true; this.img.removeAttribute('src'); }
    if (!this.wantPlaying) this.setText(st.title);
  };

  Deck.prototype.setVol = function (v) {
    this.vol = num(v, 80);
    this.fader.value = String(this.vol);
    this.fader.style.setProperty('--fill', this.vol + '%');
    applyGains();
  };

  Deck.prototype.setAssign = function (side) {
    this.assign = side;
    this.el.querySelectorAll('.assign button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.assign === side));
    });
    applyGains();
  };

  Deck.prototype.start = function () {
    var d = this;
    if (!d.station) return;
    ensureAudio();
    if (cfg.mode === 'single') decks.forEach(function (o) { if (o !== d && o.wantPlaying) o.stop(); });
    d.wantPlaying = true;
    d.startedAt = Date.now();
    store.set('station', d.station.streamUrl); // the embed's "last station" too, on this site
    d.setState('loading');
    d.setText('Connecting…');
    d.audio.src = streamSrc(d.station);
    var p = d.audio.play();
    if (p && p.catch) p.catch(function (err) {
      if (err && err.name === 'NotAllowedError') d.stop(); // other failures arrive as 'error'
    });
    if (channel) channel.postMessage({ type: 'playing', from: instanceId });
    afterPlaybackChange();
  };

  Deck.prototype.stop = function () {
    this.wantPlaying = false;
    // Drop the connection entirely: a paused live stream keeps downloading.
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.stopMeta();
    this.setState('idle');
    afterPlaybackChange();
  };

  // ── now playing (same proxy endpoint and cadence as the embed) ───────────
  Deck.prototype.startMeta = function () {
    var d = this;
    d.stopMeta();
    var st = d.station;
    if (!st || !st.metaUrl || st.metaType === 'none' || !PROXY) {
      d.setText(st ? st.title : '');
      d.metaTimer = -1; // "running", so 'playing' events don't restart it
      return;
    }
    var tick = function () {
      if (d.metaAbort) d.metaAbort.abort();
      d.metaAbort = new AbortController();
      fetch(PROXY + '/meta?u=' + encodeURIComponent(st.metaUrl) + '&type=' + encodeURIComponent(st.metaType),
            { signal: d.metaAbort.signal })
        .then(function (r) { return r.ok ? r.json() : { display: '' }; })
        .then(function (m) {
          if (st !== d.station || !d.wantPlaying) return;
          d.meta = m && m.display ? m : null;
          d.setText((m && m.display) || st.title);
          updateMediaSession();
        })
        .catch(function () { if (st === d.station && d.wantPlaying) d.setText(st.title); });
    };
    tick();
    d.metaTimer = setInterval(tick, POLL_MS);
  };
  Deck.prototype.stopMeta = function () {
    if (this.metaTimer && this.metaTimer !== -1) clearInterval(this.metaTimer);
    this.metaTimer = null;
    this.meta = null;
    if (this.metaAbort) { this.metaAbort.abort(); this.metaAbort = null; }
  };

  // ── rack ─────────────────────────────────────────────────────────────────
  function addDeck(init) {
    if (decks.length >= MAX_DECKS) return null;
    var d = new Deck(init);
    decks.push(d);
    rack.insertBefore(d.el, addBtn);
    renumber();
    applyGains(true);
    return d;
  }
  function removeDeck(d) {
    if (decks.length <= 1) return;
    if (d.wantPlaying) d.stop();
    d.disconnect();
    decks.splice(decks.indexOf(d), 1);
    d.el.remove();
    renumber();
    applyGains();
    save();
    afterPlaybackChange();
  }
  function renumber() {
    decks.forEach(function (d, i) { d.q('.deck-num').textContent = String(i + 1); });
    rack.dataset.count = String(decks.length);
    addBtn.disabled = decks.length >= MAX_DECKS;
    addBtn.querySelector('.add-text').textContent = addBtn.disabled ? MAX_DECKS + ' decks max' : 'Add deck';
  }
  addBtn.addEventListener('click', function () {
    var d = addDeck();
    if (d) { save(); d.sel.focus(); }
  });

  function playing() { return decks.filter(function (d) { return d.wantPlaying; }); }
  function newest() {
    return playing().sort(function (a, b) { return b.startedAt - a.startedAt; })[0] || null;
  }
  function stopAll() { decks.forEach(function (d) { if (d.wantPlaying) d.stop(); }); }
  function afterPlaybackChange() {
    updateMediaSession();
    if (playing().length) startMeters();
  }

  // ── mode ─────────────────────────────────────────────────────────────────
  function setMode(mode) {
    cfg.mode = mode;
    root.dataset.mode = mode;
    modeBtns.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); });
    if (mode === 'single') {
      // Keep only the deck that started last; solos don't apply here.
      var keep = newest();
      decks.forEach(function (d) {
        if (d.wantPlaying && d !== keep) d.stop();
        d.solo = false; d.soloBtn.setAttribute('aria-pressed', 'false');
      });
    }
    applyGains();
    save();
  }
  modeBtns.forEach(function (b) { b.addEventListener('click', function () { setMode(b.dataset.mode); }); });

  // ── master + crossfader ──────────────────────────────────────────────────
  function setMaster(v) {
    cfg.master = num(v, 80);
    masterIn.value = String(cfg.master);
    masterIn.style.setProperty('--fill', cfg.master + '%');
    applyMaster();
  }
  masterIn.addEventListener('input', function () { setMaster(masterIn.value); save(); });

  function setXfade(v) {
    cfg.xfade = num(v, 50);
    xfadeIn.value = String(cfg.xfade);
    applyGains();
  }
  xfadeIn.addEventListener('input', function () { setXfade(xfadeIn.value); save(); });
  $('xf-center').addEventListener('click', function () { setXfade(50); save(); });

  // ── meters ───────────────────────────────────────────────────────────────
  var meterRaf = 0, meterBuf = null;
  function rmsLevel(an) {
    if (!meterBuf || meterBuf.length !== an.fftSize) meterBuf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(meterBuf);
    var sum = 0;
    for (var i = 0; i < meterBuf.length; i++) sum += meterBuf[i] * meterBuf[i];
    var db = 20 * Math.log10(Math.sqrt(sum / meterBuf.length) || 1e-6);
    return Math.max(0, Math.min(1, (db + 48) / 48)); // -48 dB … 0 dB
  }
  function smooth(prev, next) { return next > prev ? next : prev * 0.9 + next * 0.1; } // fast attack, slow fall
  var masterLevel = 0;
  function startMeters() { if (!meterRaf && ctx) meterRaf = requestAnimationFrame(meterFrame); }
  function meterFrame() {
    var active = false;
    decks.forEach(function (d) {
      if (!d.analyser) return;
      d.level = smooth(d.level, d.wantPlaying ? rmsLevel(d.analyser) : 0);
      d.vu.style.setProperty('--lvl', d.level.toFixed(3));
      if (d.wantPlaying || d.level > 0.01) active = true;
    });
    masterLevel = smooth(masterLevel, rmsLevel(masterAnalyser));
    masterVu.style.setProperty('--lvl', masterLevel.toFixed(3));
    if (masterLevel > 0.01) active = true;
    meterRaf = active ? requestAnimationFrame(meterFrame) : 0;
  }

  // ── Media Session (OS / lock-screen controls) ────────────────────────────
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    var d = newest();
    try {
      navigator.mediaSession.playbackState = d ? 'playing' : 'paused';
      if (!d) return;
      var st = d.station, m = d.meta;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: m && m.title ? m.title : st.title,
        artist: m && m.artist ? m.artist : (m ? st.title : 'Slightly Epic Radio'),
        album: st.title,
        artwork: st.logo ? [{ src: new URL(st.logo, location.href).href }] : [],
      });
    } catch (_) {}
  }
  var lastStarted = null;
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', function () {
        if (playing().length) return;
        (lastStarted && decks.indexOf(lastStarted) >= 0 ? lastStarted : decks[0]).start();
      });
      var pause = function () { lastStarted = newest(); stopAll(); };
      navigator.mediaSession.setActionHandler('pause', pause);
      navigator.mediaSession.setActionHandler('stop', pause);
    } catch (_) {}
  }

  // Another player (an embed in another tab, or another DJ tab) started.
  if (channel) channel.onmessage = function (e) {
    if (e.data && e.data.type === 'playing' && e.data.from !== instanceId && !rec.on) stopAll();
  };

  // ── recording ────────────────────────────────────────────────────────────
  var rec = { on: false, node: null, worker: null, frames: 0, rate: 48000, format: 'mp3', bytes: 0, url: null, timer: null };

  function fmtTime(s) {
    s = Math.floor(s);
    var h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return (h ? h + ':' + p(m) : p(m)) + ':' + p(ss);
  }
  function fmtBytes(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB'; }
  function setRecState(s) {
    recBox.dataset.state = s;
    recBtn.setAttribute('aria-pressed', String(s === 'recording'));
    recBtn.setAttribute('aria-label', s === 'recording' ? 'Stop recording' : 'Record the mix');
    recBtn.querySelector('.rec-label').textContent = s === 'recording' ? 'Stop' : 'Rec';
    recBtn.disabled = s === 'saving';
    recFmt.disabled = s !== 'idle';
  }
  function fileName(ext) {
    var t = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return 'slightly-epic-mix-' + t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()) +
           '-' + p(t.getHours()) + p(t.getMinutes()) + '.' + ext;
  }

  function getWorker() {
    if (rec.worker) return rec.worker;
    rec.worker = new Worker('dj-record-worker.js');
    rec.worker.onmessage = function (e) {
      var m = e.data;
      if (m.type === 'progress') { rec.bytes = m.bytes; showRecProgress(); }
      else if (m.type === 'done') finishRecording(m.blob);
      else if (m.type === 'error') { setRecState('idle'); recNote.textContent = 'Recording failed: ' + m.message; }
    };
    return rec.worker;
  }

  function startRecording() {
    if (!window.AudioWorkletNode) { recNote.textContent = 'This browser can’t record audio.'; return; }
    ensureAudio();
    var ready = rec.node ? Promise.resolve() : ctx.audioWorklet.addModule('dj-recorder-worklet.js').then(function () {
      rec.node = new AudioWorkletNode(ctx, 'recorder-tap', {
        numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit',
      });
      rec.node.port.onmessage = onTapMessage;
      mixBus.connect(rec.node);
      rec.node.connect(ctx.destination); // outputs silence; keeps the node pulled by the graph
    });
    setRecState('saving'); // briefly, while the worklet loads
    ready.then(function () {
      if (rec.url) { URL.revokeObjectURL(rec.url); rec.url = null; }
      recDl.hidden = true;
      rec.format = cfg.recFormat;
      rec.rate = ctx.sampleRate;
      rec.frames = 0; rec.bytes = 0; rec.on = true;
      getWorker().postMessage({ type: 'start', format: rec.format, sampleRate: rec.rate });
      rec.node.port.postMessage('start');
      setRecState('recording');
      recNote.textContent = playing().length ? '' : 'Recording — press play on a deck';
      showRecProgress();
    }).catch(function (err) {
      setRecState('idle');
      recNote.textContent = 'Recording unavailable: ' + (err && err.message || err);
    });
  }

  function onTapMessage(e) {
    var m = e.data;
    if (m.type === 'pcm') {
      rec.frames += m.l.length;
      rec.worker.postMessage(m, [m.l.buffer, m.r.buffer]);
      if (rec.on && rec.frames / rec.rate >= REC_MAX_S[rec.format]) {
        stopRecording('Stopped at the ' + fmtTime(REC_MAX_S[rec.format]) + ' limit for ' + rec.format.toUpperCase() + '.');
      }
    } else if (m.type === 'stopped') {
      rec.worker.postMessage({ type: 'stop' });
    }
  }

  function showRecProgress() {
    recTime.textContent = fmtTime(rec.frames / rec.rate);
    if (rec.on && playing().length) recNote.textContent = fmtBytes(rec.bytes);
  }

  function stopRecording(note) {
    if (!rec.on) return;
    rec.on = false;
    rec.node.port.postMessage('stop');
    setRecState('saving');
    recNote.textContent = note || 'Saving…';
  }

  function finishRecording(blob) {
    rec.url = URL.createObjectURL(blob);
    recDl.href = rec.url;
    recDl.download = fileName(rec.format);
    recDl.textContent = 'Download ' + rec.format.toUpperCase() + ' (' + fmtBytes(blob.size) + ')';
    recDl.hidden = false;
    if (recNote.textContent === 'Saving…') recNote.textContent = '';
    setRecState('idle');
  }

  recBtn.addEventListener('click', function () { if (rec.on) stopRecording(); else startRecording(); });
  recFmt.addEventListener('change', function () { cfg.recFormat = recFmt.value === 'wav' ? 'wav' : 'mp3'; save(); });
  setInterval(function () { if (rec.on) showRecProgress(); }, 500);

  window.addEventListener('beforeunload', function (e) {
    if (rec.on || recBox.dataset.state === 'saving') { e.preventDefault(); e.returnValue = ''; }
  });

  // ── boot ─────────────────────────────────────────────────────────────────
  setMode(cfg.mode);
  setMaster(cfg.master);
  setXfade(cfg.xfade);
  recFmt.value = cfg.recFormat;
  setRecState('idle');
  addBtn.disabled = true;

  loadStations().then(function () {
    if (!stations.length) throw new Error('empty');
    var list = (Array.isArray(saved.decks) ? saved.decks : [])
      .filter(function (s) { return s && byStream(s.streamUrl); })
      .slice(0, MAX_DECKS);
    if (!list.length) {
      // First visit: the embed's last station on this site, ?station=, or the first.
      var first = findStation(new URLSearchParams(location.search).get('station')) || byStream(store.get('station'));
      list = [{ streamUrl: first ? first.streamUrl : stations[0].streamUrl }];
    }
    list.forEach(function (s) { addDeck(s); });
    booted = true;
    hint.textContent = PROXY ? '' : 'The stream proxy isn’t configured (config.js), so mixing and recording won’t work.';
  }).catch(function () {
    hint.textContent = 'Could not load the station list.';
  });
})();
