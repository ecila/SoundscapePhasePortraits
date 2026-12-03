// UI wiring, data pipeline (file -> window -> feature -> analysis) and animation loop.
(function () {
  const PP = window.PP;
  const $ = (id) => document.getElementById(id);
  const SPEED_MIN = 1, SPEED_MAX = 1e6;
  const T_MIN = 2, T_MAX = 50000;

  const S = {
    files: [],       // { wav, overview }
    cur: -1,
    raw: null,       // Float32Array of the window
    sel: null,       // { start, len } in seconds
    loadedEnd: null, // end time of the loaded data (may be < selection end for raw)
    series: null,    // feature series
    rate: 0,         // feature samples per second (0 = nothing loaded)
    timeOf: (i) => 0,
    analysis: null,
    d: 1,
    t: 1000,
    speed: 4000,     // feature samples per second
    pos: 0,
    playing: false,
    loadToken: 0,
    ovToken: 0,
  };

  const viewer = new PP.Viewer($('viewer'));
  const fullPanel = new PP.panels.FullPortrait($('fullCanvas'));
  const rpPanel = new PP.panels.RecurrencePlot($('rpCanvas'), (i) => seek(i));
  const seriesIds = new WeakMap();
  let seriesCounter = 0;
  const audio = new PP.AudioPlayer();

  // ---------- small canvas helper ----------
  function fit(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    const w = Math.max(1, r.width), h = Math.max(1, r.height);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  const fmtTime = (s) => {
    if (!isFinite(s)) return '—';
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return m > 0 ? `${m}:${r.toFixed(3).padStart(6, '0')}` : `${r.toFixed(3)} s`;
  };
  const fmtNum = (v) => (v >= 1000 ? Math.round(v).toLocaleString() : v >= 10 ? v.toFixed(0) : v.toFixed(2));

  // ---------- files ----------
  async function addFiles(fileList) {
    const first = S.files.length;
    for (const f of fileList) {
      try {
        const wav = await new PP.WavFile(f).open();
        S.files.push({ wav, overview: null });
      } catch (e) {
        alert(`${f.name}: ${e.message}`);
      }
    }
    refreshFileSelect();
    if (S.files.length > first) selectFile(first);
  }

  function refreshFileSelect() {
    const sel = $('fileSelect');
    sel.innerHTML = S.files.length ? '' : '<option value="">(no files loaded)</option>';
    S.files.forEach((f, i) => {
      const o = document.createElement('option');
      o.value = i;
      o.textContent = f.wav.name;
      sel.appendChild(o);
    });
    if (S.cur >= 0) sel.value = S.cur;
  }

  function selectFile(i) {
    S.cur = i;
    $('fileSelect').value = i;
    const w = S.files[i].wav;
    const mb = w.size / 2 ** 20;
    $('fileInfo').textContent =
      `${w.sampleRate} Hz · ${w.channels} ch · ${w.bits}-bit ${w.format === 3 ? 'float' : 'PCM'}\n` +
      `${fmtTime(w.duration)} · ${mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB'}`;
    const ch = $('channel');
    ch.innerHTML = '<option value="-1">Mix to mono</option>';
    for (let c = 0; c < w.channels; c++) ch.innerHTML += `<option value="${c}">Channel ${c + 1}</option>`;
    ch.value = w.channels === 1 ? '0' : '-1';
    rawCache = null;
    S.loadedEnd = null;
    setSel(0, Math.min(10, w.duration));
    computeOverview();
  }

  const curWav = () => (S.cur >= 0 ? S.files[S.cur].wav : null);
  const channel = () => parseInt($('channel').value, 10);

  async function computeOverview() {
    const entry = S.files[S.cur];
    if (!entry) return;
    const token = ++S.ovToken;
    const key = channel();
    if (entry.overview && entry.overviewKey === key) return drawOverview();
    entry.overview = null;
    drawOverview();
    const status = $('ovStatus');
    const ov = await entry.wav.overview(
      2000,
      key,
      (p) => { if (token === S.ovToken) status.textContent = `scanning file… ${Math.round(p * 100)}%`; },
      () => token !== S.ovToken
    );
    if (!ov || token !== S.ovToken) return;
    entry.overview = ov;
    entry.overviewKey = key;
    updateBoost();
    status.textContent = ov.sampled ? 'overview sampled (large file)' : '';
    drawOverview();
  }

  // ---------- time helpers for the window inputs ----------
  function parseTime(str) {
    str = String(str).trim();
    if (!str) return NaN;
    const parts = str.split(':').map(Number);
    if (parts.some((p) => !isFinite(p))) return NaN;
    return parts.reduce((acc, p) => acc * 60 + p, 0);
  }
  function fmtClock(s) {
    if (!isFinite(s)) return '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s - h * 3600 - m * 60;
    const rs = r.toFixed(3).replace(/\.?0+$/, '');
    if (h) return `${h}:${String(m).padStart(2, '0')}:${(r < 10 ? '0' : '') + rs}`;
    if (m) return `${m}:${(r < 10 ? '0' : '') + rs}`;
    return rs;
  }

  // The selection (seconds) is the source of truth; inputs only display it.
  function setSel(start, len, { load = true } = {}) {
    const wav = curWav();
    if (!wav) return;
    const D = wav.duration;
    const minLen = Math.min(D, 64 / wav.sampleRate);
    len = Math.max(minLen, Math.min(D, isFinite(len) ? len : 10));
    start = Math.max(0, Math.min(D - len, isFinite(start) ? start : 0));
    S.sel = { start, len };
    $('winStart').value = fmtClock(start);
    $('winEnd').value = fmtClock(start + len);
    $('winLen').value = fmtClock(len);
    drawOverview();
    updateBoost();
    if (load) loadWindow();
  }

  function drawOverview(sel) {
    const { ctx, w, h } = fit($('overview'));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    const wav = curWav();
    if (!wav || !S.sel) return;
    const ov = S.files[S.cur].overview;
    if (ov) {
      const n = ov.min.length;
      let peak = 1e-9;
      for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(ov.min[i]), Math.abs(ov.max[i]));
      ctx.fillStyle = '#3d6e9c';
      for (let px = 0; px < w; px++) {
        const a = Math.floor((px / w) * n), b = Math.max(a + 1, Math.floor(((px + 1) / w) * n));
        let lo = Infinity, hi = -Infinity;
        for (let i = a; i < b && i < n; i++) { lo = Math.min(lo, ov.min[i]); hi = Math.max(hi, ov.max[i]); }
        const y0 = h / 2 - (hi / peak) * (h / 2 - 4), y1 = h / 2 - (lo / peak) * (h / 2 - 4);
        ctx.fillRect(px, y0, 1, Math.max(1, y1 - y0));
      }
    }
    const D = wav.duration;
    const s = sel ? sel[0] : S.sel.start;
    const e = sel ? sel[1] : S.sel.start + S.sel.len;
    const x0 = (s / D) * w, x1 = Math.max(x0 + 2, (e / D) * w);
    // dim everything outside the window
    ctx.fillStyle = 'rgba(13,17,23,0.55)';
    ctx.fillRect(0, 0, x0, h);
    ctx.fillRect(x1, 0, w - x1, h);
    ctx.fillStyle = 'rgba(240,180,41,0.14)';
    ctx.fillRect(x0, 0, x1 - x0, h);
    // part of the selection not loaded (raw audio cap)
    if (!sel && S.loadedEnd != null && S.loadedEnd < e - 1e-6) {
      const xl = (S.loadedEnd / D) * w;
      ctx.fillStyle = 'rgba(255,90,95,0.18)';
      ctx.fillRect(xl, 0, x1 - xl, h);
    }
    ctx.strokeStyle = '#f0b429';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, h - 1);
    // edge handles
    ctx.fillStyle = '#f0b429';
    ctx.fillRect(x0 - 1, h / 2 - 12, 3, 24);
    ctx.fillRect(x1 - 2, h / 2 - 12, 3, 24);
    // playhead
    if (S.series && !sel && S.rate) {
      const t = S.timeOf(Math.floor(S.pos));
      ctx.fillStyle = '#ff5a5f';
      ctx.fillRect((t / D) * w, 0, 1.5, h);
    }
    // labels
    ctx.font = '11px system-ui, sans-serif';
    const label = `${fmtClock(s)} – ${fmtClock(e)}  (${fmtClock(e - s)}${e - s < 60 ? ' s' : ''})`;
    const tw = ctx.measureText(label).width + 8;
    const lx = Math.max(2, Math.min(w - tw - 2, x0 + 2));
    ctx.fillStyle = 'rgba(13,17,23,0.85)';
    ctx.fillRect(lx, 3, tw, 15);
    ctx.fillStyle = '#f0b429';
    ctx.textAlign = 'left';
    ctx.fillText(label, lx + 4, 14);
    ctx.fillStyle = '#8b949e';
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillText('0', 3, h - 3);
    ctx.textAlign = 'right';
    ctx.fillText(fmtClock(D), w - 3, h - 3);
  }

  function setupOverviewMouse() {
    const c = $('overview');
    const EDGE = 7; // px
    let drag = null;
    const geom = (e) => {
      const r = c.getBoundingClientRect();
      const D = curWav().duration;
      const x = e.clientX - r.left;
      return {
        x,
        t: Math.max(0, Math.min(D, (x / r.width) * D)),
        x0: (S.sel.start / D) * r.width,
        x1: ((S.sel.start + S.sel.len) / D) * r.width,
        D,
      };
    };
    const hit = (g) => {
      const inside = g.x > g.x0 && g.x < g.x1;
      if (g.x1 - g.x0 < 3 * EDGE) {
        // narrow window: edges get priority only from outside
        if (Math.abs(g.x - g.x0) <= EDGE && g.x <= g.x0) return 'l';
        if (Math.abs(g.x - g.x1) <= EDGE && g.x >= g.x1) return 'r';
        return inside ? 'move' : 'new';
      }
      if (Math.abs(g.x - g.x0) <= EDGE) return 'l';
      if (Math.abs(g.x - g.x1) <= EDGE) return 'r';
      return inside ? 'move' : 'new';
    };
    const cursors = { l: 'ew-resize', r: 'ew-resize', move: 'grab', new: 'crosshair' };
    const span = (g) => {
      const { s0, l0, t0, mode } = drag;
      const minLen = Math.min(g.D, 64 / curWav().sampleRate);
      if (mode === 'new') return [Math.min(t0, g.t), Math.max(t0, g.t)];
      if (mode === 'move') {
        const a = Math.max(0, Math.min(g.D - l0, s0 + (g.t - t0)));
        return [a, a + l0];
      }
      if (mode === 'l') return [Math.min(g.t, s0 + l0 - minLen), s0 + l0];
      return [s0, Math.max(g.t, s0 + minLen)];
    };

    c.addEventListener('pointerdown', (e) => {
      if (!curWav()) return;
      const g = geom(e);
      drag = { mode: hit(g), t0: g.t, x: e.clientX, s0: S.sel.start, l0: S.sel.len, moved: false };
      if (drag.mode === 'move') c.style.cursor = 'grabbing';
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (!curWav()) return;
      const g = geom(e);
      if (!drag) { c.style.cursor = cursors[hit(g)]; return; }
      if (Math.abs(e.clientX - drag.x) > 3) drag.moved = true;
      if (drag.moved) { drag.span = span(g); drawOverview(drag.span); }
    });
    const finish = (e, cancel) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      c.style.cursor = cursors[hit(geom(e))];
      if (cancel) return drawOverview();
      if (d.moved && d.span) {
        const [a, b] = d.span;
        if (Math.abs(a - d.s0) < 1e-9 && Math.abs(b - a - d.l0) < 1e-9) return drawOverview();
        setSel(a, b - a);
      } else if (!d.moved && d.mode === 'new') {
        setSel(d.t0 - S.sel.len / 2, S.sel.len); // click outside: recentre
      } else drawOverview();
    };
    c.addEventListener('pointerup', (e) => finish(e, false));
    c.addEventListener('pointercancel', (e) => finish(e, true));
    c.addEventListener('pointerleave', (e) => { if (!drag) c.style.cursor = ''; });
  }

  // ---------- window -> feature -> analysis ----------
  // Raw samples of windows up to RAW_CACHE_MAX are cached, so feature changes are instant.
  // Longer RMS windows are streamed from the file chunk by chunk (any length).
  // Raw audio has to be held in memory, so the raw feature is capped at RAW_MAX samples.
  const RAW_CACHE_MAX = 1 << 24; // ~16.7M samples
  const RAW_MAX = 1 << 25;       // ~33.5M samples (~11.6 min at 48 kHz, 128 MB)
  let rawCache = null;

  async function getRaw(wav, sf, n, ch, token) {
    const key = `${S.cur}|${sf}|${n}|${ch}`;
    if (rawCache && rawCache.key === key) return rawCache.data;
    rawCache = null;
    const out = new Float32Array(n);
    const CH = 1 << 20;
    for (let done = 0; done < n; done += CH) {
      if (token !== S.loadToken) return null;
      const part = await wav.readFrames(sf + done, Math.min(CH, n - done), ch);
      out.set(part, done);
      progress(done / n);
    }
    rawCache = { key, data: out };
    return out;
  }

  function progress(p) {
    $('featInfo').textContent = `Reading window… ${Math.round(p * 100)}%`;
  }

  let reloadTimer = null;
  function scheduleLoad(ms = 300) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(loadWindow, ms);
  }

  async function loadWindow() {
    clearTimeout(reloadTimer);
    const wav = curWav();
    if (!wav || !S.sel) return;
    const token = ++S.loadToken;
    const sr = wav.sampleRate;
    const ch = channel();
    const f = $('feature').value;
    const isIndex = f === 'aci' || f === 'aei';
    const isCcc = ['rpc', 'lz', 'etc', 'sevcik', 'entropy'].includes(f);
    const isHnr = f === 'hnr';
    const isSpec = f === 'specstate';
    $('rmsOpts').hidden = f === 'raw' || isIndex || isCcc || isHnr;
    $('specOpts').hidden = !isSpec;
    $('hnrOpts').hidden = !isHnr;
    $('cccOpts').hidden = !isCcc;
    $('rpcOpts').hidden = f !== 'rpc';
    $('symOpts').hidden = !['lz', 'etc', 'entropy'].includes(f);
    $('etcNote').hidden = f !== 'etc';
    $('indexOpts').hidden = !isIndex;
    $('aciOpts').hidden = f !== 'aci';
    $('aeiOpts').hidden = f !== 'aei';
    const sf = Math.round(S.sel.start * sr);
    const nSel = Math.max(1, Math.min(wav.frames - sf, Math.round(S.sel.len * sr)));
    const t0 = sf / sr;
    let series, rate, timeOf, indexOf, label, note = '', n = nSel;
    let multi = null, multiNames = null, explained = null;
    stopAudio(false);
    progress(0);

    if (f === 'raw') {
      if (n > RAW_MAX) {
        n = RAW_MAX;
        note = `\nRaw audio limited to the first ${fmtClock(n / sr)} of the window (memory); use RMS for the full length.`;
      }
      series = await getRaw(wav, sf, n, ch, token);
      if (!series) return;
      rate = sr;
      timeOf = (i) => t0 + i / sr;
      indexOf = (t) => (t - t0) * sr;
      label = 'x';
    } else if (isSpec) {
      const cancelled = () => token !== S.loadToken;
      let read;
      if (n <= RAW_CACHE_MAX) {
        const raw = await getRaw(wav, sf, n, ch, token);
        if (!raw) return;
        read = (pos, len) => raw.subarray(pos, pos + len);
      } else read = (pos, len) => wav.readFrames(sf + pos, len, ch);
      const frame = Math.max(16, Math.round((+$('rmsFrame').value * sr) / 1000));
      const hop = Math.max(1, Math.round((+$('rmsHop').value * sr) / 1000));
      const M = Math.max(2, Math.min(256, Math.round(+$('specMels').value || 40)));
      const fmin = Math.max(0, +$('specFmin').value || 0);
      const fmax = Math.min(sr / 2, +$('specFmax').value || sr / 2);
      const K = n >= frame ? Math.floor((n - frame) / hop) + 1 : 0;
      if (K * M > 64e6) {
        $('featInfo').textContent = `Too many frames for the spectral state (${K.toLocaleString()} × ${M} bands): increase the hop, use fewer bands or a shorter selection.`;
        return;
      }
      if (!(fmax > fmin)) { $('featInfo').textContent = 'f max must be above f min.'; return; }
      const store = new Float32Array(K * M);
      const done = await PP.features.frameStream(read, n, frame, hop, PP.specstate.melProcessor(frame, sr, M, fmin, fmax, store),
        (q) => { if (!cancelled()) $('featInfo').textContent = `Computing log-mel spectrogram… ${Math.round(q * 100)}%`; },
        cancelled);
      if (!done) return;
      const method = $('specMethod').value;
      const red = PP.specstate.reduce(store, K, M, { method, shapeOnly: $('specShape').checked, topDb: 80 });
      multi = red.comps;
      multiNames = red.names;
      explained = red.explained;
      series = multi[0];
      rate = sr / hop;
      timeOf = (i) => t0 + (i * hop + frame / 2) / sr;
      indexOf = (t) => ((t - t0) * sr - frame / 2) / hop;
      label = multiNames[0];
      note = `\nSpectral state: ${M} mel bands ${Math.round(fmin)}–${Math.round(fmax)} Hz, frame ${frame}, hop ${hop}, ` +
        `${{ pca: 'PCA', mfcc: 'MFCC 1–3', random: 'random projection' }[method]}${$('specShape').checked ? ', shape only' : ''}`;
    } else if (isHnr) {
      const cancelled = () => token !== S.loadToken;
      let read, raw = null;
      if (n <= RAW_CACHE_MAX) {
        raw = await getRaw(wav, sf, n, ch, token);
        if (!raw) return;
        read = (pos, len) => raw.subarray(pos, pos + len);
      } else read = (pos, len) => wav.readFrames(sf + pos, len, ch);
      // Praat's global peak: max |x - mean| over the analysed sound (the selection)
      let globalPeak = 0, peakNote = '';
      if (raw) {
        let mean = 0;
        for (let i = 0; i < raw.length; i++) mean += raw[i];
        mean /= raw.length || 1;
        for (let i = 0; i < raw.length; i++) globalPeak = Math.max(globalPeak, Math.abs(raw[i] - mean));
      } else {
        const ov = S.files[S.cur].overview;
        if (ov) {
          const nb = ov.min.length, D = wav.duration;
          for (let i = Math.floor((S.sel.start / D) * nb); i < Math.min(nb, Math.ceil(((S.sel.start + S.sel.len) / D) * nb)); i++) {
            globalPeak = Math.max(globalPeak, Math.abs(ov.min[i]), Math.abs(ov.max[i]));
          }
          peakNote = ov.sampled ? ' (peak from sampled overview: approximate)' : ' (peak from overview)';
        } else { globalPeak = 1; peakNote = ' (overview not ready: peak assumed 1)'; }
      }
      const num = (id, d) => { const v = parseFloat($(id).value); return isFinite(v) ? v : d; };
      const o = {
        sr,
        minPitch: Math.max(1, num('hnrMinPitch', 75)),
        periodsPerWindow: Math.max(1, num('hnrPpw', 4.5)),
        silenceThreshold: Math.max(0, num('hnrSilence', 0.1)),
        unvoiced: num('hnrUnvoiced', -10),
        globalPeak,
      };
      let hp;
      try { hp = PP.spectral.hnrProcessor(o); } catch (e) { $('featInfo').textContent = e.message; return; }
      const hop = Math.max(1, Math.round((Math.max(0.1, num('hnrStep', 10)) / 1000) * sr));
      const W = hp.frame;
      series = await PP.features.frameStream(read, n, W, hop, hp.proc,
        (q) => { if (!cancelled()) $('featInfo').textContent = `Computing HNR… ${Math.round(q * 100)}%`; },
        cancelled);
      if (!series) return;
      rate = sr / hop;
      timeOf = (i) => t0 + (i * hop + W / 2) / sr;
      indexOf = (t) => ((t - t0) * sr - W / 2) / hop;
      label = 'HNR';
      let unv = 0;
      for (let i = 0; i < series.length; i++) if (series[i] === o.unvoiced) unv++;
      note = `\nHNR (dB): window ${W} samples (${((W / sr) * 1000).toFixed(1)} ms), step ${hop}; ` +
        `${series.length ? Math.round((100 * unv) / series.length) : 0}% unvoiced → ${o.unvoiced} dB${peakNote}`;
    } else if (isCcc) {
      const cancelled = () => token !== S.loadToken;
      let read, raw = null;
      if (n <= RAW_CACHE_MAX) {
        raw = await getRaw(wav, sf, n, ch, token);
        if (!raw) return;
        read = (pos, len) => raw.subarray(pos, pos + len);
      } else read = (pos, len) => wav.readFrames(sf + pos, len, ch);
      // window and hop in samples, truncated as in the CccRPC UGen
      const W = Math.max(2, Math.floor((Math.max(0.01, +$('cccWin').value || 25) / 1000) * sr));
      const hop = Math.max(1, Math.floor((Math.max(0.001, +$('cccHop').value || 0.5)) * W));
      const o = {
        metric: f, win: W,
        highDim: +$('rpcHigh').value, lowDim: +$('rpcLow').value,
        rpcHop: Math.min(1, Math.max(0.001, +$('rpcHop').value || 0.5)),
        rpcRes: Math.max(1, Math.round(+$('rpcRes').value || 5)),
        levels: Math.max(1, Math.round(+$('symLevels').value || 16)),
        range: null,
      };
      let rangeNote = '';
      if (['lz', 'etc', 'entropy'].includes(f) && $('symRange').value === 'selection') {
        if (raw) {
          let lo = Infinity, hi = -Infinity;
          for (let i = 0; i < raw.length; i++) { const v = raw[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
          o.range = [lo, hi];
        } else {
          // too long to hold in memory: take the range from the file overview
          const ov = S.files[S.cur].overview;
          if (ov) {
            const nb = ov.min.length, D = wav.duration;
            let lo = Infinity, hi = -Infinity;
            for (let i = Math.floor((S.sel.start / D) * nb); i < Math.min(nb, Math.ceil(((S.sel.start + S.sel.len) / D) * nb)); i++) {
              lo = Math.min(lo, ov.min[i]); hi = Math.max(hi, ov.max[i]);
            }
            o.range = [lo, hi];
            rangeNote = ov.sampled ? ' (range from sampled overview: approximate)' : ' (range from overview)';
          } else {
            rangeNote = ' (overview not ready: using per-window range)';
          }
        }
      }
      const names = { rpc: 'RPC', lz: 'NLZ', etc: 'ETC', sevcik: 'SFD', entropy: 'H' };
      const name = names[f];
      if (f === 'rpc' && W < o.highDim) note = `\nWindow (${W} samples) shorter than high dim ${o.highDim}: RPC is 0.`;
      series = await PP.features.frameStream(read, n, W, hop, PP.ccc.processor(o),
        (q) => { if (!cancelled()) $('featInfo').textContent = `Computing ${name}… ${Math.round(q * 100)}%`; },
        cancelled);
      if (!series) return;
      rate = sr / hop;
      timeOf = (i) => t0 + (i * hop + W / 2) / sr;
      indexOf = (t) => ((t - t0) * sr - W / 2) / hop;
      label = name;
      note += `\n${name}: window ${W} samples (${((W / sr) * 1000).toFixed(1)} ms), hop ${hop}` +
        (f === 'rpc' ? `, ${o.highDim}→${o.lowDim} dims, res ${o.rpcRes}, rpc hop ${o.rpcHop}` : '') +
        (['lz', 'etc', 'entropy'].includes(f) ? `, ${o.levels} levels, ${o.range ? 'selection' : 'per-window'} range${rangeNote}` : '');
    } else if (isIndex) {
      const cancelled = () => token !== S.loadToken;
      let read;
      if (n <= RAW_CACHE_MAX) {
        const raw = await getRaw(wav, sf, n, ch, token);
        if (!raw) return;
        read = (pos, len) => raw.subarray(pos, pos + len);
      } else read = (pos, len) => wav.readFrames(sf + pos, len, ch);
      const num = (id) => { const v = parseFloat($(id).value); return isFinite(v) ? v : 0; };
      const o = {
        winSec: Math.max(0.01, num('idxWin') || 5),
        hopSec: Math.max(0.001, num('idxHop') || 1),
        wl: num('aciWl') || 512, fmin: num('aciFmin'), fmax: num('aciFmax'),
        maxFreq: (num('aeiMax') || 10) * 1000, freqStep: (num('aeiStep') || 1) * 1000, db: $('aeiDb').value === '' ? -50 : num('aeiDb'),
      };
      const name = f === 'aci' ? 'ACI' : 'AEI';
      const { run, params: p } = (f === 'aci' ? PP.indices.aciStream : PP.indices.aeiStream)(
        read, n, sr, o,
        (q) => { if (!cancelled()) $('featInfo').textContent = `Computing ${name}… ${Math.round(q * 100)}%`; },
        cancelled
      );
      series = await run;
      if (!series) return;
      const blk = p.hopFrames * p.wl, span = p.winFrames * p.wl;
      rate = sr / blk;
      timeOf = (i) => t0 + (i * blk + span / 2) / sr;
      indexOf = (t) => ((t - t0) * sr - span / 2) / blk;
      label = name;
      note = `\n${name}: window ${(span / sr).toFixed(2)} s, hop ${(blk / sr).toFixed(2)} s, wl ${p.wl}` +
        (f === 'aei' ? `, ${p.bands.length} bands to ${p.maxFreq / 1000} kHz` +
          (o.maxFreq > sr / 2 ? ` (max freq capped at Nyquist)` : '') : '');
      if (!series.length) note += `\nSelection shorter than the index window: lengthen it or shorten the index window.`;
    } else {
      const frame = Math.max(1, Math.round((+$('rmsFrame').value * sr) / 1000));
      const hop = Math.max(1, Math.round((+$('rmsHop').value * sr) / 1000));
      const cancelled = () => token !== S.loadToken;
      let read;
      if (n <= RAW_CACHE_MAX) {
        const raw = await getRaw(wav, sf, n, ch, token);
        if (!raw) return;
        read = (pos, len) => raw.subarray(pos, pos + len);
        if (f === 'rms' || f === 'rmsdb') series = PP.features.rms(raw, frame, hop); // fast prefix-sum path
      } else {
        read = (pos, len) => wav.readFrames(sf + pos, len, ch);
      }
      if (!series) {
        const proc = f === 'flux' ? PP.features.fluxProcessor(frame)
          : f === 'centroid' ? PP.spectral.centroidProcessor(frame, sr)
          : PP.features.rmsProcessor(frame);
        const verb = n <= RAW_CACHE_MAX ? 'Computing' : 'Reading + computing';
        series = await PP.features.frameStream(read, n, frame, hop, proc,
          (p) => { if (!cancelled()) $('featInfo').textContent = `${verb} ${{ flux: 'spectral flux', centroid: 'spectral centroid' }[f] || 'RMS'}… ${Math.round(p * 100)}%`; },
          cancelled);
        if (!series) return;
      }
      if (f === 'rmsdb') series = PP.features.toDb(series);
      rate = sr / hop;
      timeOf = (i) => t0 + (i * hop + frame / 2) / sr;
      indexOf = (t) => ((t - t0) * sr - frame / 2) / hop;
      label = { rms: 'rms', rmsdb: 'dB', flux: 'flux', centroid: 'centroid' }[f];
    }
    if (token !== S.loadToken) return;
    S.loadedEnd = t0 + n / sr;
    S.series = series;
    S.rate = rate;
    S.timeOf = timeOf;
    S.indexOf = indexOf;
    S.multi = multi;
    S.multiNames = multiNames;
    S.explained = explained;
    viewer.setSeries(series, label, multi, multiNames);
    for (const id of ['dRange', 'dNum', 'useSuggested']) $(id).disabled = !!multi;
    $('featInfo').textContent = `${series.length.toLocaleString()} values at ${fmtNum(rate)} /s${note}`;
    $('posRange').max = Math.max(0, series.length - 1);
    $('dRange').max = Math.max(2, Math.min(2000, Math.floor(series.length / 4)));
    restart();
    setD(S.d);
    updateSpeedInfo();
    updateTInfo();
    stripCache = null;
    drawOverview();
    runAnalysis();
  }

  let anaTimer = null;
  function runAnalysis() {
    clearTimeout(anaTimer);
    const series = S.series;
    S.analysis = null;
    $('anaInfo').textContent = 'Analysing…';
    drawAnalysis();
    if (!series || series.length < 32) {
      $('anaInfo').textContent = 'Window too short for analysis';
      return;
    }
    if (S.multi) {
      // no delay embedding: report the reduction instead
      const ex = S.explained;
      S.analysis = { multi: true, m: 3, tau: S.d, explained: ex };
      $('anaInfo').textContent = ex
        ? `Multivariate state (PCA): delay not used.\nVariance explained: ${ex.slice(0, 3).map((v, i) => `PC${i + 1} ${(v * 100).toFixed(1)}%`).join(', ')}` +
          ` (total ${(ex.slice(0, 3).reduce((a, b) => a + b, 0) * 100).toFixed(1)}%)`
        : `Multivariate state (${S.multiNames.join(', ')}): delay not used.`;
      drawAnalysis();
      viewer.dirty = true;
      return;
    }
    anaTimer = setTimeout(() => {
      if (series !== S.series) return;
      const t = performance.now();
      const a = PP.analysis.analyse(series, { maxLag: 400, maxDim: 6 });
      a.ms = performance.now() - t;
      S.analysis = a;
      setD(a.tau);
      const fr = a.fnn
        .slice(1, -1)
        .map((v, i) => `${i + 1}:${isNaN(v) ? '–' : Math.round(v * 100) + '%'}`)
        .join('  ');
      $('anaInfo').textContent =
        `Suggested d = ${a.tau} (${a.tauRule} of AMI) = ${fmtNum((a.tau / S.rate) * 1000)} ms\n` +
        `Embedding dim m = ${a.m}${a.fnnOk ? '' : ' (FNN unavailable)'} → shown in ${a.m >= 3 ? '3D' : '2D'}` +
        `${a.m > 3 ? ' (first 3 coords)' : ''}\nFNN: ${fr}\n` +
        `on ${a.n.toLocaleString()} values, ${a.ms.toFixed(0)} ms`;
      drawAnalysis();
      viewer.dirty = true;
    }, 30);
  }

  function drawAnalysis() {
    if (S.analysis && S.analysis.multi) return drawMultiAnalysis();
    // AMI curve
    let { ctx, w, h } = fit($('miCanvas'));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    const a = S.analysis;
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'left';
    ctx.fillText('Average mutual information vs lag', 6, 12);
    if (a) {
      const mi = a.mi, L = mi.length - 1;
      let mx = 1e-12;
      for (let k = 1; k <= L; k++) mx = Math.max(mx, mi[k]);
      const X = (k) => 6 + ((k - 1) / Math.max(1, L - 1)) * (w - 12);
      const Y = (v) => h - 6 - (v / mx) * (h - 24);
      ctx.strokeStyle = '#58a6ff';
      ctx.beginPath();
      for (let k = 1; k <= L; k++) (k === 1 ? ctx.moveTo : ctx.lineTo).call(ctx, X(k), Y(mi[k]));
      ctx.stroke();
      ctx.fillStyle = '#f0b429';
      ctx.fillRect(X(a.tau) - 0.5, 16, 1.5, h - 22);
      if (S.d <= L) {
        ctx.fillStyle = '#ff5a5f';
        ctx.fillRect(X(S.d) - 0.5, 16, 1, h - 22);
      }
      ctx.fillStyle = '#8b949e';
      ctx.textAlign = 'right';
      ctx.fillText(`lag 1…${L}`, w - 6, 12);
    }
    // FNN bars
    ({ ctx, w, h } = fit($('fnnCanvas')));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'left';
    ctx.fillText('False nearest neighbours vs dimension', 6, 12);
    if (a && a.fnnOk) {
      const f = a.fnn.slice(1, -1);
      const bw = (w - 12) / f.length;
      const Y = (v) => h - 12 - v * (h - 28);
      f.forEach((v, i) => {
        if (isNaN(v)) return;
        ctx.fillStyle = i + 1 === a.m ? '#f0b429' : '#3d6e9c';
        ctx.fillRect(6 + i * bw + 3, Y(v), bw - 6, h - 12 - Y(v));
        ctx.fillStyle = '#8b949e';
        ctx.textAlign = 'center';
        ctx.fillText(String(i + 1), 6 + i * bw + bw / 2, h - 2);
      });
      ctx.strokeStyle = '#ff5a5f';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(6, Y(0.05));
      ctx.lineTo(w - 6, Y(0.05));
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // Multivariate spectral state: no delay; show variance explained per component.
  function drawMultiAnalysis() {
    let { ctx, w, h } = fit($('miCanvas'));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'left';
    ctx.fillText('Average mutual information vs lag', 6, 12);
    ctx.textAlign = 'center';
    ctx.fillText('not used: coordinates come from the spectrum', w / 2, h / 2 + 4);
    ({ ctx, w, h } = fit($('fnnCanvas')));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'left';
    const ex = S.explained;
    if (!ex) { ctx.fillText(`Fixed basis: ${S.multiNames.join(', ')}`, 6, 12); return; }
    ctx.fillText('Variance explained by component (first 3 plotted)', 6, 12);
    const nb = Math.min(10, ex.length), bw = (w - 12) / nb;
    const Y = (v) => h - 12 - (v / Math.max(ex[0], 1e-9)) * (h - 28);
    for (let i = 0; i < nb; i++) {
      ctx.fillStyle = i < 3 ? '#f0b429' : '#3d6e9c';
      ctx.fillRect(6 + i * bw + 2, Y(ex[i]), bw - 4, h - 12 - Y(ex[i]));
      ctx.fillStyle = '#8b949e';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), 6 + i * bw + bw / 2, h - 2);
    }
  }

  // ---------- parameters ----------
  const logMap = (v, lo, hi) => Math.exp(Math.log(lo) + (v / 1000) * (Math.log(hi) - Math.log(lo)));
  const logInv = (x, lo, hi) => (1000 * (Math.log(x) - Math.log(lo))) / (Math.log(hi) - Math.log(lo));

  function setD(d) {
    S.d = Math.max(1, Math.round(d) || 1);
    $('dNum').value = S.d;
    if (S.d > +$('dRange').max) $('dRange').max = S.d;
    $('dRange').value = S.d;
    $('dInfo').textContent = S.rate ? `= ${fmtNum((S.d / S.rate) * 1000)} ms` : '';
    drawAnalysis();
    viewer.dirty = true;
  }

  function setT(t) {
    S.t = Math.max(T_MIN, Math.min(T_MAX, Math.round(t) || T_MIN));
    $('tNum').value = S.t;
    $('tRange').value = logInv(S.t, T_MIN, T_MAX);
    updateTInfo();
    viewer.dirty = true;
  }
  function updateTInfo() {
    $('tInfo').textContent = S.rate ? `${S.t.toLocaleString()} most recent values = ${fmtTime(S.t / S.rate)}` : '';
  }

  function setSpeed(v) {
    S.speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, v));
    $('speedRange').value = logInv(S.speed, SPEED_MIN, SPEED_MAX);
    updateSpeedInfo();
  }
  function updateSpeedInfo() {
    const x = S.rate ? S.speed / S.rate : NaN;
    $('speedInfo').textContent =
      `${fmtNum(S.speed)} values/s` + (isFinite(x) ? ` · ${x >= 0.1 ? x.toFixed(2) : x.toPrecision(2)}× real time` : '');
  }

  function dim() {
    const v = $('dimSel').value;
    if (v !== 'auto') return +v;
    if (S.multi) return 3;
    return S.analysis && S.analysis.m >= 3 ? 3 : 2;
  }

  function params() {
    return {
      d: S.d,
      t: S.t,
      dim: dim(),
      scale: $('scaleSel').value,
      style: $('styleSel').value,
      fade: $('fadeChk').checked,
      lineWidth: +$('lwNum').value || 1.2,
    };
  }

  // ---------- transport ----------
  function minPos() {
    if (S.multi) return 0;
    return Math.min(S.series ? S.series.length - 1 : 0, (dim() - 1) * S.d);
  }
  function restart() {
    S.pos = Math.max(0, minPos());
    viewer.adapt = null;
    viewer.dirty = true;
  }
  function setPlaying(p) {
    if (p && audio.playing) pauseAudio();
    S.playing = p && !!S.series;
    $('playBtn').textContent = S.playing ? 'Pause' : 'Play';
    if (S.playing && S.pos >= S.series.length - 1) restart();
  }
  function seek(i) {
    if (!S.series) return;
    S.pos = Math.max(0, Math.min(S.series.length - 1, i));
    viewer.dirty = true;
    if (audio.playing) {
      // jump the audio to the new position (debounced while dragging)
      clearTimeout(seekTimer);
      seekAudioPending = true;
      seekTimer = setTimeout(() => { seekAudioPending = false; listen(); }, 60);
    } else if ($('scrubChk').checked) scrubSnippet();
  }

  // ---------- audio ----------
  let listenFrom = null;       // playhead position when listening started (for Stop)
  let seekTimer = null, seekAudioPending = false;
  let lastSnip = 0, snipTimer = null;

  function windowEnd() {
    return S.loadedEnd != null ? S.loadedEnd : S.sel.start + S.sel.len;
  }
  // Normalisation gain from the file overview's peak inside the window.
  function updateBoost() {
    const entry = S.files[S.cur];
    let boost = 1;
    if ($('normChk').checked && entry && entry.overview && S.sel) {
      const { min, max } = entry.overview;
      const n = min.length, D = entry.wav.duration;
      const a = Math.max(0, Math.floor((S.sel.start / D) * n));
      const b = Math.min(n, Math.ceil(((S.sel.start + S.sel.len) / D) * n));
      let peak = 0;
      for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(min[i]), Math.abs(max[i]));
      if (peak > 0) boost = Math.min(100, 0.9 / peak); // at most +40 dB
    }
    audio.setBoost(boost);
    $('normChk').parentElement.title =
      `Boost quiet windows so their peak plays at full scale (current: ${boost > 1.01 ? '+' + (20 * Math.log10(boost)).toFixed(1) + ' dB' : 'none'})`;
  }

  function listen() {
    const wav = curWav();
    if (!wav || !S.series) return;
    $('audioMsg').textContent = '';
    updateBoost();
    if (S.playing) setPlaying(false);
    let t = Math.max(S.sel.start, S.timeOf(Math.floor(S.pos)));
    const end = windowEnd();
    if (t >= end - 0.02) { restart(); t = Math.max(S.sel.start, S.timeOf(Math.floor(S.pos))); }
    if (listenFrom == null) listenFrom = S.pos;
    audio.play(wav, channel(), t, end, () => {
      if ($('loopChk').checked) { restart(); listen(); }
      updateAudioUi();
    });
    updateAudioUi();
  }
  function pauseAudio() {
    clearTimeout(seekTimer);
    audio.stop();
    updateAudioUi();
  }
  function stopAudio(returnToStart = true) {
    clearTimeout(seekTimer);
    audio.stop();
    audio.stopSnippet();
    if (returnToStart && listenFrom != null && S.series) { S.pos = listenFrom; viewer.dirty = true; }
    listenFrom = null;
    updateAudioUi();
  }
  function toggleListen() {
    if (audio.playing) pauseAudio();
    else listen();
  }
  function drawMeter() {
    const { ctx, w, h } = fit($('meter'));
    const lv = audio.level();
    const db = lv > 0 ? 20 * Math.log10(lv) : -100;
    const f = Math.max(0, Math.min(1, (db + 60) / 60)); // -60..0 dBFS
    ctx.fillStyle = '#21262d';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = lv >= 0.99 ? '#ff5a5f' : f > 0.85 ? '#f0b429' : '#3fb950';
    ctx.fillRect(0, 0, w * f, h);
  }
  function updateAudioUi() {
    $('listenBtn').textContent = audio.playing ? '❚❚ Pause' : '▶ Listen';
    $('listenBtn').classList.toggle('primary', audio.playing);
  }
  function scrubSnippet() {
    const wav = curWav();
    if (!wav || !S.series) return;
    updateBoost();
    const fire = () => {
      lastSnip = performance.now();
      audio.snippet(wav, channel(), S.timeOf(Math.floor(S.pos)), 0.2);
    };
    clearTimeout(snipTimer);
    const wait = 90 - (performance.now() - lastSnip);
    if (wait <= 0) fire();
    else snipTimer = setTimeout(fire, wait);
  }

  // ---------- feature strip ----------
  let stripCache = null;
  function drawStrip() {
    const { ctx, w, h } = fit($('strip'));
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);
    const x = S.series;
    if (!x || !x.length) return;
    const N = x.length;
    if (!stripCache || stripCache.w !== w || stripCache.series !== x) {
      const [lo, hi] = PP.analysis.robustRange(x, 0, 1);
      const mn = new Float32Array(w), mx = new Float32Array(w);
      for (let px = 0; px < w; px++) {
        const a = Math.floor((px / w) * N), b = Math.max(a + 1, Math.floor(((px + 1) / w) * N));
        let l = Infinity, u = -Infinity;
        for (let i = a; i < b && i < N; i++) { if (x[i] < l) l = x[i]; if (x[i] > u) u = x[i]; }
        mn[px] = l; mx[px] = u;
      }
      stripCache = { w, series: x, mn, mx, lo, hi: hi > lo ? hi : lo + 1 };
    }
    const c = stripCache;
    const Y = (v) => h - 4 - ((v - c.lo) / (c.hi - c.lo)) * (h - 8);
    const [i0, i1] = viewer.trailRange(S.pos, params());
    const p0 = (Math.max(0, i0) / N) * w, p1 = ((i1 + 1) / N) * w;
    ctx.fillStyle = 'rgba(240,180,41,0.15)';
    ctx.fillRect(p0, 0, Math.max(1, p1 - p0), h);
    ctx.fillStyle = '#58a6ff';
    for (let px = 0; px < w; px++) {
      const y0 = Y(c.mx[px]), y1 = Y(c.mn[px]);
      ctx.fillRect(px, y0, 1, Math.max(1, y1 - y0));
    }
    ctx.fillStyle = '#ff5a5f';
    ctx.fillRect(p1 - 1, 0, 1.5, h);
  }

  function setupStripMouse() {
    const c = $('strip');
    let down = false;
    const go = (e) => {
      if (!S.series) return;
      const r = c.getBoundingClientRect();
      seek(((e.clientX - r.left) / r.width) * S.series.length);
    };
    c.addEventListener('pointerdown', (e) => { down = true; c.setPointerCapture(e.pointerId); go(e); });
    c.addEventListener('pointermove', (e) => down && go(e));
    c.addEventListener('pointerup', () => (down = false));
  }

  // ---------- side panels ----------
  // Embedding dimension for the recurrence plot: FNN estimate (auto) or the
  // chosen display dimension; spectral state uses its components.
  function rpDim() {
    const v = $('dimSel').value;
    if (v !== 'auto') return +v;
    return Math.max(2, Math.min(6, (S.analysis && S.analysis.m) || 2));
  }
  function updatePanelSources() {
    if (!S.series) return;
    if (!seriesIds.has(S.series)) seriesIds.set(S.series, ++seriesCounter);
    const id = seriesIds.get(S.series);
    const fullSrc = PP.panels.makeSource(S.series, S.multi ? S.multi.slice(0, 2) : null, S.d, 2, viewer.label, S.multiNames);
    fullPanel.setSource(fullSrc, `${id}|${S.multi ? 'm' : S.d}`);
    const m = rpDim();
    const rpSrc = PP.panels.makeSource(S.series, S.multi, S.d, m, viewer.label, S.multiNames);
    rpPanel.setSource(rpSrc, `${id}|${S.multi ? 'm' : S.d + '|' + m}`);
  }
  function drawPanels(p) {
    if (!$('sideChk').checked || !S.series || (!S.analysis && !S.multi)) return;
    updatePanelSources();
    const trail = viewer.trailRange(S.pos, p);
    fullPanel.draw(S.pos, trail);
    rpPanel.draw(S.pos, trail, S.playing || audio.playing);
    $('rpInfo').textContent = rpPanel.info;
  }
  const panelsPending = () => $('sideChk').checked && !!S.series && (fullPanel.dirty || !rpPanel.cache);

  // ---------- animation ----------
  let last = performance.now();
  let meterHot = false;
  let lastUi = 0;
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (audio.playing && S.series && !seekAudioPending) {
      // the portrait follows the audio in real time
      const t = audio.time;
      if (t != null) S.pos = Math.max(0, Math.min(S.series.length - 1, S.indexOf(t)));
      viewer.dirty = true;
    } else if (S.playing && S.series) {
      S.pos += S.speed * dt;
      if (S.pos > S.series.length - 1) {
        if ($('loopChk').checked) restart();
        else { S.pos = S.series.length - 1; setPlaying(false); }
      }
      viewer.dirty = true;
    }
    viewer.autoRotate = $('rotChk').checked;
    const p = params();
    if (audio.playing || audio.snip || meterHot) { drawMeter(); meterHot = audio.playing || !!audio.snip; }
    if (viewer.dirty || S.playing || audio.playing || (viewer.autoRotate && p.dim === 3) || panelsPending()) {
      const moved = viewer.dirty || S.playing || audio.playing || panelsPending();
      viewer.draw(S.pos, p);
      drawStrip();
      if (moved) drawPanels(p);
      if (now - lastUi > 100) {
        lastUi = now;
        if (S.series) {
          $('posRange').value = Math.floor(S.pos);
          $('posLabel').textContent =
            `${Math.floor(S.pos).toLocaleString()} / ${(S.series.length - 1).toLocaleString()} · t = ${fmtTime(S.timeOf(Math.floor(S.pos)))}`;
          drawOverview();
        }
      }
    }
    requestAnimationFrame(frame);
  }

  // ---------- demo signal ----------
  function makeDemo() {
    const sr = 22050, secs = 60, n = sr * secs;
    const out = new Float32Array(n);
    let x = 1, y = 1, z = 20;
    const s = 10, r = 28, b = 8 / 3, h = 0.0025; // 4 RK4 sub-steps = 0.01 time units per sample
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 4; k++) {
        const ax = s * (y - x), ay = x * (r - z) - y, az = x * y - b * z;
        let X = x + (h / 2) * ax, Y = y + (h / 2) * ay, Z = z + (h / 2) * az;
        const bx = s * (Y - X), by = X * (r - Z) - Y, bz = X * Y - b * Z;
        X = x + (h / 2) * bx; Y = y + (h / 2) * by; Z = z + (h / 2) * bz;
        const cx = s * (Y - X), cy = X * (r - Z) - Y, cz = X * Y - b * Z;
        X = x + h * cx; Y = y + h * cy; Z = z + h * cz;
        const dx = s * (Y - X), dy = X * (r - Z) - Y, dz = X * Y - b * Z;
        x += (h / 6) * (ax + 2 * bx + 2 * cx + dx);
        y += (h / 6) * (ay + 2 * by + 2 * cy + dy);
        z += (h / 6) * (az + 2 * bz + 2 * cz + dz);
      }
      out[i] = x / 22 + (Math.random() - 0.5) * 0.004;
    }
    const blob = PP.encodeWav16(out, sr);
    return new File([blob], 'demo-lorenz.wav', { type: 'audio/wav' });
  }

  // ---------- wiring ----------
  function init() {
    const drop = $('drop'), input = $('fileInput');
    drop.addEventListener('click', () => input.click());
    input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      addFiles([...e.dataTransfer.files]);
    });
    document.body.addEventListener('dragover', (e) => e.preventDefault());
    document.body.addEventListener('drop', (e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });
    $('demoBtn').addEventListener('click', () => addFiles([makeDemo()]));
    $('fileSelect').addEventListener('change', (e) => e.target.value !== '' && selectFile(+e.target.value));
    $('channel').addEventListener('change', () => { computeOverview(); loadWindow(); });

    const applyInput = (id) => {
      const wav = curWav();
      if (!wav) return;
      const v = parseTime($(id).value);
      const { start, len } = S.sel;
      if (!isFinite(v)) return setSel(start, len, { load: false });
      if (id === 'winStart') setSel(v, len);
      else if (id === 'winEnd') setSel(Math.min(start, v - 64 / wav.sampleRate), v - Math.min(start, v - 64 / wav.sampleRate));
      else setSel(start, v);
    };
    for (const id of ['winStart', 'winEnd', 'winLen']) {
      $(id).addEventListener('change', () => applyInput(id));
      $(id).addEventListener('keydown', (e) => e.key === 'Enter' && $(id).blur());
    }
    $('wholeBtn').addEventListener('click', () => curWav() && setSel(0, curWav().duration));
    $('halveBtn').addEventListener('click', () => S.sel && setSel(S.sel.start + S.sel.len / 4, S.sel.len / 2));
    $('doubleBtn').addEventListener('click', () => S.sel && setSel(S.sel.start - S.sel.len / 2, S.sel.len * 2));

    $('feature').addEventListener('change', () => loadWindow());
    $('rmsFrame').addEventListener('input', () => scheduleLoad(400));
    $('rmsHop').addEventListener('input', () => scheduleLoad(400));
    for (const id of ['idxWin', 'idxHop', 'aciWl', 'aciFmin', 'aciFmax', 'aeiMax', 'aeiStep', 'aeiDb',
      'cccWin', 'cccHop', 'rpcHigh', 'rpcLow', 'rpcHop', 'rpcRes', 'symLevels', 'symRange',
      'hnrMinPitch', 'hnrPpw', 'hnrStep', 'hnrSilence', 'hnrUnvoiced',
      'specMels', 'specFmin', 'specFmax', 'specMethod', 'specShape']) {
      $(id).addEventListener('input', () => scheduleLoad(500));
    }

    $('dRange').addEventListener('input', (e) => setD(+e.target.value));
    $('dNum').addEventListener('change', (e) => setD(+e.target.value));
    $('useSuggested').addEventListener('click', () => S.analysis && setD(S.analysis.tau));

    $('tRange').addEventListener('input', (e) => setT(logMap(+e.target.value, T_MIN, T_MAX)));
    $('tNum').addEventListener('change', (e) => setT(+e.target.value));

    $('speedRange').addEventListener('input', (e) => setSpeed(logMap(+e.target.value, SPEED_MIN, SPEED_MAX)));
    $('realtimeBtn').addEventListener('click', () => S.rate && setSpeed(S.rate));

    for (const id of ['dimSel', 'scaleSel', 'styleSel', 'fadeChk', 'lwNum']) {
      $(id).addEventListener('change', () => { viewer.adapt = null; viewer.dirty = true; });
    }

    $('playBtn').addEventListener('click', () => setPlaying(!S.playing));
    $('restartBtn').addEventListener('click', () => { restart(); if (audio.playing) listen(); });
    $('listenBtn').addEventListener('click', toggleListen);
    $('stopAudioBtn').addEventListener('click', () => stopAudio(true));
    $('volRange').addEventListener('input', (e) => audio.setVolume(+e.target.value));
    $('normChk').addEventListener('change', updateBoost);
    audio.onError = (msg) => { $('audioMsg').textContent = msg; updateAudioUi(); };
    $('posRange').addEventListener('input', (e) => seek(+e.target.value));

    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
      if (e.target.tagName === 'SELECT') return;
      if (e.code === 'Space') { e.preventDefault(); setPlaying(!S.playing); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); seek(Math.floor(S.pos) + (e.shiftKey ? 100 : 1)); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); seek(Math.floor(S.pos) - (e.shiftKey ? 100 : 1)); }
      else if (e.code === 'Home') { e.preventDefault(); restart(); if (audio.playing) listen(); }
      else if (e.code === 'KeyL') { e.preventDefault(); toggleListen(); }
      else if (e.code === 'Escape') { e.preventDefault(); stopAudio(true); }
    });

    window.addEventListener('resize', () => { drawOverview(); drawAnalysis(); viewer.dirty = true; });
    const rpOpts = () => rpPanel.setOptions({
      mode: $('rpMode').value, display: $('rpDisplay').value,
      rr: Math.max(0.005, Math.min(0.5, (+$('rpRate').value || 10) / 100)),
    });
    for (const id of ['rpMode', 'rpDisplay', 'rpRate']) $(id).addEventListener('change', () => { rpOpts(); viewer.dirty = true; });
    $('sideChk').addEventListener('change', () => { $('side').classList.toggle('hidden', !$('sideChk').checked); viewer.dirty = true; });
    $('dimSel').addEventListener('change', () => { rpPanel.cache = null; });

    // keep keyboard shortcuts (space) from re-triggering the last clicked button
    document.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => b.blur()));
    setupOverviewMouse();
    setupStripMouse();
    setT(S.t);
    setSpeed(S.speed);
    setD(1);
    drawOverview();
    drawAnalysis();
    requestAnimationFrame(frame);
  }

  window.PP.panelsDbg = { fullPanel, rpPanel };
  window.PP.state = S; // for debugging in the console
  window.PP.addFiles = addFiles;
  window.PP.audio = audio;
  init();
})();
