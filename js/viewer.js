// Phase-portrait renderer: delay embedding of the t most recent values,
// drawn in 2D or as a rotatable 3D projection on a 2D canvas.
(function () {
  const PP = (window.PP = window.PP || {});

  // Colour ramp from oldest (cool, dim) to newest (warm, bright).
  const STOPS = [
    [40, 70, 150],
    [40, 150, 200],
    [120, 210, 160],
    [250, 205, 90],
    [255, 250, 235],
  ];
  function ramp(u) {
    const p = Math.max(0, Math.min(1, u)) * (STOPS.length - 1);
    const i = Math.min(STOPS.length - 2, Math.floor(p));
    const f = p - i;
    const a = STOPS[i], b = STOPS[i + 1];
    return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * f));
  }

  function fmt(v) {
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-3 || a >= 1e4)) return v.toExponential(1);
    return v.toFixed(a < 1 ? 3 : a < 100 ? 2 : 0);
  }

  class Viewer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.yaw = 0.7;
      this.pitch = 0.4;
      this.zoom = 1;
      this.autoRotate = false;
      this.series = null;
      this.adapt = null;
      this.dirty = true;
      this.label = 'x';
      this._bindMouse();
      new ResizeObserver(() => { this._resize(); this.dirty = true; }).observe(canvas);
      this._resize();
    }

    _resize() {
      const dpr = window.devicePixelRatio || 1;
      const r = this.canvas.getBoundingClientRect();
      this.w = Math.max(1, r.width);
      this.h = Math.max(1, r.height);
      this.canvas.width = Math.round(this.w * dpr);
      this.canvas.height = Math.round(this.h * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    _bindMouse() {
      let drag = null;
      this.canvas.addEventListener('pointerdown', (e) => {
        drag = { x: e.clientX, y: e.clientY };
        this.canvas.setPointerCapture(e.pointerId);
      });
      this.canvas.addEventListener('pointermove', (e) => {
        if (!drag) return;
        this.yaw += (e.clientX - drag.x) * 0.01;
        this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + (e.clientY - drag.y) * 0.01));
        drag = { x: e.clientX, y: e.clientY };
        this.dirty = true;
      });
      const end = () => (drag = null);
      this.canvas.addEventListener('pointerup', end);
      this.canvas.addEventListener('pointercancel', end);
      this.canvas.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          this.zoom = Math.max(0.3, Math.min(5, this.zoom * Math.exp(-e.deltaY * 0.001)));
          this.dirty = true;
        },
        { passive: false }
      );
      this.canvas.addEventListener('dblclick', () => {
        this.yaw = 0.7; this.pitch = 0.4; this.zoom = 1; this.dirty = true;
      });
    }

    // series: the main 1D series (used for delay embedding).
    // multi (optional): array of component series plotted directly as the
    // x/y/z coordinates instead of delays; names labels its axes.
    setSeries(series, label, multi = null, names = null) {
      this.series = series;
      this.label = label || 'x';
      this.multi = multi && multi.length ? multi : null;
      this.names = names;
      const rr = (x) => {
        let r = x && x.length ? PP.analysis.robustRange(x, 0.0005, 0.9995) : [0, 1];
        if (!(r[1] > r[0])) r = [r[0] - 1, r[0] + 1];
        return r;
      };
      this.globalRange = rr(series);
      this.globalRanges = this.multi ? this.multi.map(rr) : null;
      this.adapt = null;
      this.dirty = true;
    }

    // Index range of points drawn for a given head position.
    trailRange(head, p) {
      const i1 = Math.floor(head);
      const i0 = Math.max(i1 - p.t + 1, this.multi ? 0 : (p.dim - 1) * p.d);
      return [i0, i1];
    }

    // Per-axis [lo, hi]. Delay mode: one shared range. Multivariate mode:
    // per-axis ranges made isotropic (same span, own centre) so the geometry
    // of the state space is not distorted.
    _ranges(i0, i1, p) {
      const nAx = 3;
      let raw;
      if (p.scale === 'global') {
        raw = this.multi ? this.globalRanges.map((r) => r.slice()) : [this.globalRange.slice()];
      } else {
        const arrs = this.multi || [this.series];
        const start = this.multi ? i0 : Math.max(0, i0 - (p.dim - 1) * p.d);
        raw = arrs.slice(0, nAx).map((x) => {
          let lo = Infinity, hi = -Infinity;
          for (let i = start; i <= i1; i++) { const v = x[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
          if (!(hi > lo)) { const c = isFinite(lo) ? lo : 0; lo = c - 1e-6; hi = c + 1e-6; }
          const pad = (hi - lo) * 0.05;
          return [lo - pad, hi + pad];
        });
        if (!this.adapt || this.adapt.length !== raw.length) this.adapt = raw.map((r) => r.slice());
        // expand at once, contract smoothly
        raw = raw.map(([lo, hi], k) => {
          const a = this.adapt[k];
          a[0] = lo < a[0] ? lo : a[0] + (lo - a[0]) * 0.08;
          a[1] = hi > a[1] ? hi : a[1] + (hi - a[1]) * 0.08;
          return a.slice();
        });
      }
      if (!this.multi) return [raw[0], raw[0], raw[0]];
      const half = Math.max(...raw.map(([lo, hi]) => (hi - lo) / 2));
      const out = raw.map(([lo, hi]) => { const c = (lo + hi) / 2; return [c - half, c + half]; });
      while (out.length < nAx) out.push([-half, half]);
      return out;
    }

    draw(head, p) {
      const ctx = this.ctx, W = this.w, H = this.h;
      ctx.fillStyle = '#0d1117';
      ctx.fillRect(0, 0, W, H);
      if (this.autoRotate && p.dim === 3) this.yaw += 0.004;
      this.dirty = false;
      const x = this.series;
      if (!x || !x.length) return this._msg('Load a WAV file (or the demo) to begin');
      const [i0, i1] = this.trailRange(head, p);
      const ranges = this._ranges(i0, i1, p);
      if (i1 < i0) return this._msg('Not enough samples before this position for the chosen delay');
      const [lo, hi] = ranges[0];
      // normalised coordinate on axis k (0..2) for point i
      const src = this.multi
        ? this.multi.map((arr) => (i) => arr[i])
        : [0, 1, 2].map((k) => (i) => x[i - k * p.d]);
      const nvs = ranges.map(([l, h]) => { const sc = 2 / (h - l); return (v) => (v - l) * sc - 1; });
      const P3 = p.dim === 3;
      const cx_ = (i) => nvs[0](src[0](i)), cy_ = (i) => nvs[1](src[1](i));
      const cz_ = src[2] ? (i) => nvs[2](src[2](i)) : () => 0;

      let project;
      const size = Math.min(W, H);
      if (p.dim === 3) {
        const R = size * 0.25 * this.zoom, cx = W / 2, cy = H / 2;
        const cyw = Math.cos(this.yaw), syw = Math.sin(this.yaw);
        const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
        const f = 5;
        project = (a, b, c) => {
          // data axes: X = x(n), Y = x(n-2d) (vertical), Z = x(n-d)
          const X = a, Y = c, Z = b;
          const x1 = X * cyw + Z * syw;
          const z1 = -X * syw + Z * cyw;
          const y1 = Y * cp - z1 * sp;
          const z2 = Y * sp + z1 * cp;
          const s = f / (f + z2);
          return [cx + x1 * s * R, cy - y1 * s * R];
        };
        this._box3d(project, lo, hi, ranges);
      } else {
        const m = 46;
        const R = ((size - 2 * m) / 2) * this.zoom;
        const cx = W / 2, cy = H / 2;
        project = (a, b) => [cx + a * R, cy - b * R];
        this._box2d(cx, cy, R, ranges);
      }

      const n = i1 - i0 + 1;
      const K = Math.min(24, n);
      const pts = p.style === 'points';
      ctx.lineWidth = p.lineWidth || 1.2;
      ctx.lineJoin = 'round';
      for (let b = 0; b < K; b++) {
        const a0 = i0 + Math.floor((b * n) / K);
        const a1 = i0 + Math.floor(((b + 1) * n) / K) - 1;
        if (a1 < a0) continue;
        const u = (b + 1) / K;
        const [r, g, bl] = ramp(p.fade ? u : 0.85);
        const alpha = p.fade ? 0.06 + 0.94 * Math.pow(u, 1.6) : 0.85;
        const col = `rgba(${r},${g},${bl},${alpha})`;
        ctx.beginPath();
        if (pts) {
          ctx.fillStyle = col;
          for (let i = a0; i <= a1; i++) {
            const q = project(cx_(i), cy_(i), P3 ? cz_(i) : 0);
            ctx.rect(q[0] - 1, q[1] - 1, 2, 2);
          }
          ctx.fill();
        } else {
          ctx.strokeStyle = col;
          const s = Math.max(i0, a0 - 1);
          for (let i = s; i <= a1; i++) {
            const q = project(cx_(i), cy_(i), P3 ? cz_(i) : 0);
            if (i === s) ctx.moveTo(q[0], q[1]);
            else ctx.lineTo(q[0], q[1]);
          }
          ctx.stroke();
        }
      }
      // current point
      const q = project(cx_(i1), cy_(i1), P3 ? cz_(i1) : 0);
      ctx.fillStyle = '#ff5a5f';
      ctx.beginPath();
      ctx.arc(q[0], q[1], 4, 0, Math.PI * 2);
      ctx.fill();
    }

    _msg(t) {
      const ctx = this.ctx;
      ctx.fillStyle = '#8b949e';
      ctx.font = '14px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(t, this.w / 2, this.h / 2);
    }

    axisNames() {
      if (this.multi) return this.names || ['c1', 'c2', 'c3'];
      const L = this.label;
      return [`${L}(n)`, `${L}(n − d)`, `${L}(n − 2d)`];
    }

    _box2d(cx, cy, R, ranges) {
      const ctx = this.ctx, A = this.axisNames();
      const [lo, hi] = ranges[0], [ylo, yhi] = ranges[1];
      ctx.strokeStyle = '#30363d';
      ctx.lineWidth = 1;
      ctx.strokeRect(cx - R, cy - R, 2 * R, 2 * R);
      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.strokeStyle = '#1f252d';
      ctx.stroke();
      ctx.fillStyle = '#8b949e';
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(fmt(lo), cx - R, cy + R + 14);
      ctx.textAlign = 'right';
      ctx.fillText(fmt(hi), cx + R, cy + R + 14);
      ctx.textAlign = 'center';
      ctx.fillText(A[0], cx, cy + R + 28);
      ctx.save();
      ctx.translate(cx - R - 10, cy);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(A[1], 0, -6);
      if (this.multi) {
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = 'left'; ctx.fillText(fmt(ylo), -R, -6 - 12);
        ctx.textAlign = 'right'; ctx.fillText(fmt(yhi), R, -6 - 12);
      }
      ctx.restore();
    }

    _box3d(P, lo, hi, ranges) {
      const ctx = this.ctx, A = this.axisNames();
      const c = [-1, 1];
      ctx.strokeStyle = '#30363d';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const a of c) for (const b of c) {
        let p0 = P(-1, a, b), p1 = P(1, a, b);
        ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]);
        p0 = P(a, -1, b); p1 = P(a, 1, b);
        ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]);
        p0 = P(a, b, -1); p1 = P(a, b, 1);
        ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]);
      }
      ctx.stroke();
      ctx.fillStyle = '#8b949e';
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      let q = P(1.25, -1, -1); ctx.fillText(A[0], q[0], q[1]);
      q = P(-1, 1.25, -1); ctx.fillText(A[1], q[0], q[1]);
      q = P(-1, -1, 1.2); ctx.fillText(A[2], q[0], q[1]);
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'left';
      const rtxt = this.multi
        ? `equal axes, span ${fmt(hi - lo)}`
        : `range ${fmt(lo)} … ${fmt(hi)}`;
      ctx.fillText(`${rtxt}   (drag to rotate, wheel to zoom, double-click to reset)`, 10, this.h - 10);
    }
  }

  PP.Viewer = Viewer;
  PP.ramp = ramp;
})();
