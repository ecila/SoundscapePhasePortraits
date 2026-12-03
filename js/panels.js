// Side panels: (1) a 2D density portrait of the whole selection and
// (2) a recurrence plot (whole selection or current trail) with RQA measures.
//
// Both read the embedding through a source object:
//   { n, dims, vec(i, k) -> k-th coordinate of point i, first (first valid i),
//     names: axis labels }
(function () {
  const PP = (window.PP = window.PP || {});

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
    return { ctx, w, h, dpr };
  }

  // Build an embedding source from the app state.
  // Delay mode: point i = (x[i], x[i-d], ..., x[i-(m-1)d]); multivariate: components.
  function makeSource(series, multi, d, m, label, names) {
    if (!series || !series.length) return null;
    if (multi) {
      return {
        n: series.length, dims: multi.length, first: 0, multi: true,
        vec: (i, k) => multi[k][i], names: names || multi.map((_, k) => `c${k + 1}`),
      };
    }
    return {
      n: series.length, dims: m, first: (m - 1) * d, multi: false, d,
      vec: (i, k) => series[i - k * d], names: [`${label}(n)`, `${label}(n − d)`],
    };
  }

  // ---------- (1) whole-selection density portrait ----------
  class FullPortrait {
    constructor(canvas) {
      this.canvas = canvas;
      this.src = null;
      this.cache = null;   // offscreen canvas with the density image
      this.dirty = true;
      this.key = '';
    }

    setSource(src, key) {
      if (key === this.key && this.src) { this.src = src; return; }
      this.src = src;
      this.key = key;
      this.dirty = true;
      this.changedAt = performance.now();
    }

    _ranges() {
      const s = this.src;
      const rr = (arr) => PP.analysis.robustRange(arr, 0.0005, 0.9995);
      // sample the two axes into arrays for robust ranges
      const N = s.n - s.first;
      const step = Math.max(1, Math.floor(N / 100000));
      const ax = [], ay = [];
      for (let i = s.first; i < s.n; i += step) { ax.push(s.vec(i, 0)); ay.push(s.vec(i, 1)); }
      let rx = rr(ax), ry = rr(ay);
      if (s.multi) {
        // equal scales, as in the main viewer
        const half = Math.max(rx[1] - rx[0], ry[1] - ry[0]) / 2 || 1;
        const cx = (rx[0] + rx[1]) / 2, cy = (ry[0] + ry[1]) / 2;
        rx = [cx - half, cx + half]; ry = [cy - half, cy + half];
      } else {
        // same series on both axes: use one range
        const lo = Math.min(rx[0], ry[0]), hi = Math.max(rx[1], ry[1]);
        rx = ry = [lo, hi > lo ? hi : lo + 1];
      }
      const pad = (r) => { const p = (r[1] - r[0]) * 0.04 || 1e-6; return [r[0] - p, r[1] + p]; };
      return [pad(rx), pad(ry)];
    }

    // Draw the whole trajectory as connected lines at low alpha, coloured
    // from early (blue) to late (yellow) in the selection. Overlapping lines
    // build up brightness where the trajectory dwells.
    _compute(w, h, dpr) {
      const s = this.src;
      const m = 26; // margin (css px) for labels
      const size = Math.max(10, Math.min(w, h) - 2 * m);
      const px = Math.max(10, Math.min(1400, Math.round(size * dpr)));
      const [rx, ry] = this._ranges();
      const off = document.createElement('canvas');
      off.width = off.height = px;
      const octx = off.getContext('2d');
      octx.fillStyle = '#0d1117';
      octx.fillRect(0, 0, px, px);
      const N = s.n - s.first;
      // at most ~1.5M segments; longer selections are drawn with a stride
      const MAXSEG = 1500000;
      const stride = Math.max(1, Math.ceil(N / MAXSEG));
      const drawn = Math.ceil(N / stride);
      const alpha = Math.min(0.3, Math.max(0.01, 12 / Math.sqrt(drawn)));
      const sx = px / (rx[1] - rx[0]), sy = px / (ry[1] - ry[0]);
      const X = (i) => (s.vec(i, 0) - rx[0]) * sx, Y = (i) => (ry[1] - s.vec(i, 1)) * sy;
      octx.lineWidth = Math.max(0.75, dpr * 0.6);
      octx.lineJoin = 'round';
      const K = 24;
      for (let b = 0; b < K; b++) {
        const a0 = s.first + Math.floor((b * N) / K), a1 = s.first + Math.floor(((b + 1) * N) / K);
        if (a1 <= a0) continue;
        const [r, g, bl] = PP.ramp(0.15 + (0.85 * (b + 0.5)) / K);
        octx.strokeStyle = `rgba(${r},${g},${bl},${alpha})`;
        // short sub-paths so self-overlap within a path still accumulates
        let i = Math.max(s.first, a0 - stride);
        while (i < a1) {
          const end = Math.min(a1, i + 2000 * stride);
          octx.beginPath();
          octx.moveTo(X(i), Y(i));
          for (let j = i + stride; j <= end && j < s.n; j += stride) octx.lineTo(X(j), Y(j));
          octx.stroke();
          i = end;
        }
      }
      this.cache = { off, size, m, rx, ry, w, h, points: N, stride, alpha };
      this.dirty = false;
    }

    // head: current index; trail: [i0, i1]
    draw(head, trail) {
      const { ctx, w, h, dpr } = fit(this.canvas);
      ctx.fillStyle = '#0d1117';
      ctx.fillRect(0, 0, w, h);
      const s = this.src;
      if (!s || s.n - s.first < 2) {
        ctx.fillStyle = '#8b949e'; ctx.font = '11px system-ui, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('no data', w / 2, h / 2);
        return;
      }
      // recompute after changes settle (e.g. while dragging the delay slider)
      const needs = this.dirty || !this.cache || this.cache.w !== w || this.cache.h !== h;
      if (needs && (this.cache == null || performance.now() - (this.changedAt || 0) > 150 || this.cache.w !== w || this.cache.h !== h)) {
        this._compute(w, h, dpr);
      }
      const c = this.cache;
      if (!c) return;
      const x0 = (w - c.size) / 2, y0 = (h - c.size) / 2 - 4;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(c.off, x0, y0, c.size, c.size);
      ctx.strokeStyle = '#30363d';
      ctx.strokeRect(x0 + 0.5, y0 + 0.5, c.size - 1, c.size - 1);
      // overlay: current trail (last <= 3000 points) and head
      const X = (v) => x0 + ((v - c.rx[0]) / (c.rx[1] - c.rx[0])) * c.size;
      const Y = (v) => y0 + ((c.ry[1] - v) / (c.ry[1] - c.ry[0])) * c.size;
      if (trail) {
        let [i0, i1] = trail;
        i0 = Math.max(i0, s.first, i1 - 3000);
        if (i1 >= i0) {
          ctx.strokeStyle = 'rgba(255,255,255,0.55)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          for (let i = i0; i <= i1; i++) {
            const xx = X(s.vec(i, 0)), yy = Y(s.vec(i, 1));
            if (i === i0) ctx.moveTo(xx, yy); else ctx.lineTo(xx, yy);
          }
          ctx.stroke();
        }
      }
      const hi = Math.floor(head);
      if (hi >= s.first && hi < s.n) {
        ctx.fillStyle = '#ff5a5f';
        ctx.beginPath();
        ctx.arc(X(s.vec(hi, 0)), Y(s.vec(hi, 1)), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#8b949e';
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(s.names[0], x0 + c.size / 2, y0 + c.size + 12);
      ctx.save();
      ctx.translate(x0 - 6, y0 + c.size / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(s.names[1], 0, 0);
      ctx.restore();
      if (c.stride > 1) {
        ctx.textAlign = 'right';
        ctx.fillText(`every ${c.stride}th point`, x0 + c.size, y0 - 3);
      }
    }
  }

  // ---------- (2) recurrence plot ----------
  class RecurrencePlot {
    constructor(canvas, onSeek) {
      this.canvas = canvas;
      this.onSeek = onSeek;
      this.src = null;
      this.key = '';
      this.cache = null;
      this.opts = { mode: 'whole', display: 'binary', rr: 0.1 };
      this.lastTrailCompute = 0;
      this.info = '';
      canvas.addEventListener('pointerdown', (e) => this._click(e));
    }

    setSource(src, key) {
      if (key !== this.key) { this.cache = null; this.key = key; this.changedAt = performance.now(); }
      this.src = src;
    }

    setOptions(o) {
      Object.assign(this.opts, o);
      this.cache = null;
      this.changedAt = 0;
    }

    // indices of the points to compare
    _indices(head, trail) {
      const s = this.src;
      const MAXW = 600, MAXT = 400;
      let a, b, maxM;
      if (this.opts.mode === 'trail') { [a, b] = trail; a = Math.max(a, s.first); maxM = MAXT; }
      else { a = s.first; b = s.n - 1; maxM = MAXW; }
      const count = b - a + 1;
      if (count < 2) return null;
      const M = Math.min(maxM, count);
      const idx = new Int32Array(M);
      for (let k = 0; k < M; k++) idx[k] = a + Math.round((k * (count - 1)) / Math.max(1, M - 1));
      return idx;
    }

    _compute(idx) {
      const s = this.src, M = idx.length, D = s.dims;
      // embedding vectors
      const V = new Float64Array(M * D);
      for (let k = 0; k < M; k++) for (let j = 0; j < D; j++) V[k * D + j] = s.vec(idx[k], j);
      const dist = new Float32Array(M * M);
      for (let i = 0; i < M; i++) {
        for (let j = i + 1; j < M; j++) {
          let q = 0;
          for (let k = 0; k < D; k++) { const e = V[i * D + k] - V[j * D + k]; q += e * e; }
          dist[i * M + j] = dist[j * M + i] = Math.sqrt(q);
        }
      }
      // epsilon from the requested recurrence rate (quantile of off-diagonal distances)
      const nPairs = (M * (M - 1)) / 2;
      const sample = new Float32Array(Math.min(nPairs, 60000));
      if (nPairs <= 60000) {
        let p = 0;
        for (let i = 0; i < M; i++) for (let j = i + 1; j < M; j++) sample[p++] = dist[i * M + j];
      } else {
        let seed = 12345;
        const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
        for (let p = 0; p < sample.length; p++) {
          let i = Math.floor(rnd() * M), j = Math.floor(rnd() * M);
          if (i === j) j = (j + 1) % M;
          sample[p] = dist[i * M + j];
        }
      }
      sample.sort();
      const q = (f) => sample[Math.min(sample.length - 1, Math.max(0, Math.floor(f * (sample.length - 1))))];
      const eps = q(this.opts.rr);
      const dmax = q(0.95) || 1;
      // image + RQA
      const off = document.createElement('canvas');
      off.width = off.height = M;
      const octx = off.getContext('2d');
      const img = octx.createImageData(M, M);
      const R = new Uint8Array(M * M);
      for (let i = 0; i < M; i++) {
        for (let j = 0; j < M; j++) {
          const dd = dist[i * M + j];
          const rec = dd <= eps;
          R[i * M + j] = rec ? 1 : 0;
          // row i drawn bottom-up so time runs upward on the y axis
          const o = ((M - 1 - i) * M + j) * 4;
          if (this.opts.display === 'distance') {
            const v = Math.round(255 * Math.max(0, 1 - Math.min(1, dd / dmax)));
            const [r, g, b] = PP.ramp(v / 255);
            img.data[o] = (r * v) / 255; img.data[o + 1] = (g * v) / 255; img.data[o + 2] = (b * v) / 255;
          } else if (rec) {
            img.data[o] = 240; img.data[o + 1] = 180; img.data[o + 2] = 41;
          } else {
            img.data[o] = 13; img.data[o + 1] = 17; img.data[o + 2] = 23;
          }
          img.data[o + 3] = 255;
        }
      }
      octx.putImageData(img, 0, 0);
      const rqa = rqaMeasures(R, M, 2);
      this.cache = { off, idx, M, eps, rqa };
      this.info = `ε = ${fmtNum(eps)} · RR ${(rqa.rr * 100).toFixed(1)}% · DET ${(rqa.det * 100).toFixed(1)}% · LAM ${(rqa.lam * 100).toFixed(1)}%` +
        ` · ${M} points${this.opts.mode === 'whole' && idx.length > 1 ? `, every ${(idx[1] - idx[0])} values` : ''} · m = ${this.src.dims}` +
        (this.opts.mode === 'whole' && !this.src.multi && idx.length > 1 && idx[1] - idx[0] > this.src.d
          ? ' · sparse sampling (step > d): long-term recurrence only; use "current trail" for fine dynamics' : '');
    }

    draw(head, trail, playing) {
      const { ctx, w, h } = fit(this.canvas);
      ctx.fillStyle = '#0d1117';
      ctx.fillRect(0, 0, w, h);
      const s = this.src;
      if (!s || s.n - s.first < 3) { this.info = ''; return; }
      const now = performance.now();
      if (this.opts.mode === 'trail') {
        // recompute while playing at ~12 fps, or when idle
        if (!this.cache || now - this.lastTrailCompute > (playing ? 80 : 0) && this.cache.head !== Math.floor(head)) {
          const idx = this._indices(head, trail);
          if (idx) { this._compute(idx); this.cache.head = Math.floor(head); this.lastTrailCompute = now; }
        }
      } else if (!this.cache && now - (this.changedAt || 0) > 150) {
        const idx = this._indices(head, trail);
        if (idx) this._compute(idx);
      }
      const c = this.cache;
      if (!c) return;
      const size = Math.max(10, Math.min(w, h) - 8);
      const x0 = (w - size) / 2, y0 = (h - size) / 2;
      this.geom = { x0, y0, size };
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(c.off, x0, y0, size, size);
      ctx.strokeStyle = '#30363d';
      ctx.strokeRect(x0 + 0.5, y0 + 0.5, size - 1, size - 1);
      if (this.opts.mode === 'whole') {
        // cursor at the current position
        const hi = Math.floor(head);
        const k = c.idx.length > 1 ? (hi - c.idx[0]) / (c.idx[c.idx.length - 1] - c.idx[0]) : 0;
        if (k >= 0 && k <= 1) {
          ctx.strokeStyle = 'rgba(255,90,95,0.8)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x0 + k * size, y0); ctx.lineTo(x0 + k * size, y0 + size);
          ctx.moveTo(x0, y0 + (1 - k) * size); ctx.lineTo(x0 + size, y0 + (1 - k) * size);
          ctx.stroke();
        }
      }
    }

    _click(e) {
      const c = this.cache, g = this.geom;
      if (!c || !g || this.opts.mode !== 'whole') return;
      const r = this.canvas.getBoundingClientRect();
      const u = (e.clientX - r.left - g.x0) / g.size;
      if (u < 0 || u > 1) return;
      const i = c.idx[0] + u * (c.idx[c.idx.length - 1] - c.idx[0]);
      this.onSeek && this.onSeek(i);
    }
  }

  // Recurrence quantification (Marwan et al. 2007), main diagonal excluded:
  // RR = recurrence rate, DET = share of recurrent points on diagonal lines of
  // length >= lmin, LAM = share on vertical lines of length >= lmin.
  function rqaMeasures(R, M, lmin) {
    let total = 0, diag = 0, vert = 0;
    for (let i = 0; i < M; i++) for (let j = 0; j < M; j++) if (i !== j && R[i * M + j]) total++;
    // diagonals (upper triangle, doubled by symmetry)
    for (let k = 1; k < M; k++) {
      let run = 0;
      for (let i = 0; i + k <= M; i++) {
        const v = i + k < M ? R[i * M + i + k] : 0;
        if (v) run++;
        else { if (run >= lmin) diag += 2 * run; run = 0; }
      }
    }
    // vertical lines (columns), off-diagonal points only
    for (let j = 0; j < M; j++) {
      let run = 0;
      for (let i = 0; i <= M; i++) {
        const v = i < M && i !== j ? R[i * M + j] : 0;
        if (v) run++;
        else { if (run >= lmin) vert += run; run = 0; }
      }
    }
    const offDiag = M * (M - 1);
    return { rr: offDiag ? total / offDiag : 0, det: total ? diag / total : 0, lam: total ? vert / total : 0 };
  }

  function fmtNum(v) {
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-3 || a >= 1e4)) return v.toExponential(2);
    return v.toPrecision(3);
  }

  PP.panels = { FullPortrait, RecurrencePlot, makeSource, rqaMeasures };
})();
