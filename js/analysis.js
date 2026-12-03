// Feature extraction and embedding-parameter estimation.
(function () {
  const PP = (window.PP = window.PP || {});

  // ---------- features ----------

  // Frame-wise RMS using a prefix sum of squares. Returns one value per hop.
  function rms(x, frame, hop) {
    frame = Math.max(1, Math.floor(frame));
    hop = Math.max(1, Math.floor(hop));
    const N = x.length;
    if (N < frame) return new Float32Array(0);
    const n = Math.floor((N - frame) / hop) + 1;
    const cs = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) cs[i + 1] = cs[i] + x[i] * x[i];
    const out = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const a = k * hop;
      out[k] = Math.sqrt(Math.max(0, cs[a + frame] - cs[a]) / frame);
    }
    return out;
  }

  // ---------- frame processors (used by the chunked frame pipeline) ----------
  // A processor is (buf, a) => value for the frame buf[a .. a+frame).

  function rmsProcessor(frame) {
    return (buf, a) => {
      let s = 0;
      for (let i = a, e = a + frame; i < e; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / frame);
    };
  }

  // Radix-2 in-place FFT on Float64Arrays of length n (power of two).
  function makeFFT(n) {
    const levels = Math.log2(n) | 0;
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) rev[i] = parseInt(i.toString(2).padStart(levels, '0').split('').reverse().join(''), 2) || 0;
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
    return (re, im) => {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = -re[l] * sin[k] + im[l] * cos[k];
            re[l] = re[j] - tre; im[l] = im[j] - tim;
            re[j] += tre; im[j] += tim;
          }
        }
      }
    };
  }

  // Spectral flux: sum over bins of the half-wave rectified increase in
  // magnitude since the previous frame (Hann window, zero-padded FFT,
  // magnitudes normalised by the window sum). The first frame gives 0.
  // Stateful: feed frames in order.
  function fluxProcessor(frame) {
    let n = 1;
    while (n < frame) n <<= 1;
    const fft = makeFFT(n);
    const win = new Float64Array(frame);
    let wsum = 0;
    for (let i = 0; i < frame; i++) { win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame); wsum += win[i]; }
    const re = new Float64Array(n), im = new Float64Array(n);
    const bins = n / 2 + 1;
    let prev = null, cur = new Float64Array(bins);
    const norm = 2 / wsum;
    return (buf, a) => {
      for (let i = 0; i < frame; i++) re[i] = buf[a + i] * win[i];
      re.fill(0, frame);
      im.fill(0);
      fft(re, im);
      let flux = 0;
      for (let k = 0; k < bins; k++) {
        const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * norm;
        cur[k] = m;
        if (prev) { const d = m - prev[k]; if (d > 0) flux += d; }
      }
      const out = prev ? flux : 0;
      const t = prev || new Float64Array(bins);
      prev = cur;
      cur = t;
      return out;
    };
  }

  // Run a processor over frames read chunk by chunk. read(pos, len) returns
  // (a promise of) samples [pos, pos+len) of the window. Yields to the UI
  // between chunks; returns null if isCancelled() becomes true.
  async function frameStream(read, n, frame, hop, proc, onProgress, isCancelled) {
    const K = n >= frame ? Math.floor((n - frame) / hop) + 1 : 0;
    const out = new Float32Array(K);
    const CH = 1 << 20;
    let tail = new Float32Array(0), tailStart = 0; // tail covers [tailStart, tailStart + tail.length)
    let k = 0;
    for (let pos = 0; pos < n && k < K; pos += CH) {
      if (isCancelled && isCancelled()) return null;
      const chunk = await read(pos, Math.min(CH, n - pos));
      const buf = new Float32Array(tail.length + chunk.length);
      buf.set(tail);
      buf.set(chunk, tail.length);
      const base = tailStart;
      let sliceStart = performance.now();
      while (k < K) {
        const a = k * hop - base;
        if (a + frame > buf.length) break;
        out[k++] = proc(buf, a);
        // keep the page responsive during heavy (FFT) chunks
        if ((k & 255) === 0 && performance.now() - sliceStart > 40) {
          onProgress && onProgress(Math.min(1, (k * hop) / n));
          await new Promise((r) => setTimeout(r, 0));
          if (isCancelled && isCancelled()) return null;
          sliceStart = performance.now();
        }
      }
      const keep = Math.min(buf.length, Math.max(0, k * hop - base));
      tail = buf.slice(keep);
      tailStart = base + keep;
      onProgress && onProgress((pos + chunk.length) / n);
      await new Promise((r) => setTimeout(r, 0));
    }
    return out;
  }

  function toDb(x) {
    const out = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = 20 * Math.log10(Math.max(x[i], 1e-7));
    return out;
  }

  // ---------- helpers ----------

  // Approximate percentiles from a strided sample (fast on long series).
  function robustRange(x, pLo = 0.001, pHi = 0.999) {
    const N = x.length;
    if (!N) return [0, 1];
    const step = Math.max(1, Math.floor(N / 100000));
    const s = [];
    for (let i = 0; i < N; i += step) s.push(x[i]);
    s.sort((a, b) => a - b);
    const lo = s[Math.floor(pLo * (s.length - 1))];
    const hi = s[Math.ceil(pHi * (s.length - 1))];
    return [lo, hi];
  }

  function centralChunk(x, maxN) {
    if (x.length <= maxN) return x;
    const a = Math.floor((x.length - maxN) / 2);
    return x.subarray(a, a + maxN);
  }

  // ---------- average mutual information ----------

  // I(x(n); x(n+lag)) for lag = 0..maxLag, histogram estimator (nats).
  function ami(x, maxLag, bins = 16) {
    const N = x.length;
    maxLag = Math.max(1, Math.min(maxLag, N - 2));
    const res = new Float64Array(maxLag + 1);
    const [lo, hi] = robustRange(x);
    if (!(hi > lo)) return res;
    const q = new Uint8Array(N);
    const sc = bins / (hi - lo);
    for (let i = 0; i < N; i++) {
      let b = Math.floor((x[i] - lo) * sc);
      q[i] = b < 0 ? 0 : b >= bins ? bins - 1 : b;
    }
    const joint = new Float64Array(bins * bins);
    const pa = new Float64Array(bins);
    const pb = new Float64Array(bins);
    for (let lag = 0; lag <= maxLag; lag++) {
      const n = N - lag;
      joint.fill(0); pa.fill(0); pb.fill(0);
      for (let i = 0; i < n; i++) {
        const a = q[i], b = q[i + lag];
        joint[a * bins + b]++; pa[a]++; pb[b]++;
      }
      let mi = 0;
      for (let a = 0; a < bins; a++) {
        if (!pa[a]) continue;
        for (let b = 0; b < bins; b++) {
          const j = joint[a * bins + b];
          if (j) mi += (j / n) * Math.log((j * n) / (pa[a] * pb[b]));
        }
      }
      res[lag] = mi;
    }
    return res;
  }

  // First local minimum of the AMI curve (Fraser & Swinney). Falls back to the
  // first lag where AMI drops below AMI(0)/e, then to the global minimum.
  // The curve is lightly smoothed and a minimum must hold over +-w lags, so
  // histogram jitter does not produce spurious early minima.
  function firstMinimum(mi, w = 3) {
    const L = mi.length - 1;
    const sm = new Float64Array(L + 1);
    sm[0] = mi[0];
    for (let k = 1; k <= L; k++) {
      let s = 0, c = 0;
      for (let j = Math.max(1, k - 2); j <= Math.min(L, k + 2); j++) { s += mi[j]; c++; }
      sm[k] = s / c;
    }
    for (let k = 2; k <= L - w; k++) {
      if (!(sm[k] < sm[k - 1])) continue;
      let isMin = true;
      for (let j = Math.max(1, k - w); j <= k + w; j++) if (sm[j] < sm[k]) { isMin = false; break; }
      if (isMin) {
        // refine to the raw minimum near the smoothed one
        let best = k;
        for (let j = Math.max(1, k - 2); j <= Math.min(L, k + 2); j++) if (mi[j] < mi[best]) best = j;
        return { lag: best, rule: 'first minimum' };
      }
    }
    for (let k = 1; k <= L; k++) if (mi[k] < mi[0] / Math.E) return { lag: k, rule: 'AMI(0)/e' };
    let best = 1;
    for (let k = 1; k <= L; k++) if (mi[k] < mi[best]) best = k;
    return { lag: best, rule: 'global minimum' };
  }

  // ---------- false nearest neighbours (Kennel et al. 1992) ----------

  // fractions[m] = share of nearest neighbours in m dims that become false in m+1 dims.
  function fnn(x, tau, maxDim = 6, opts = {}) {
    const Rtol = opts.rtol ?? 15, Atol = opts.atol ?? 2, thresh = opts.threshold ?? 0.05;
    const poolMax = opts.pool ?? 3000, refMax = opts.refs ?? 800;
    tau = Math.max(1, tau);
    const N = x.length;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += x[i];
    mean /= N || 1;
    let v = 0;
    for (let i = 0; i < N; i++) v += (x[i] - mean) ** 2;
    const sd = Math.sqrt(v / (N || 1));
    const fractions = new Array(maxDim + 1).fill(NaN);
    const first = maxDim * tau;
    const avail = N - first;
    if (!(sd > 0) || avail < 50) return { fractions, m: 2, ok: false };

    const poolN = Math.min(poolMax, avail);
    const stride = avail / poolN;
    const idx = new Int32Array(poolN);
    for (let k = 0; k < poolN; k++) idx[k] = first + Math.floor(k * stride);
    const refStep = Math.max(1, Math.floor(poolN / refMax));
    const theiler = tau;

    let chosen = maxDim;
    for (let m = 1; m < maxDim; m++) {
      let count = 0, total = 0;
      for (let r = 0; r < poolN; r += refStep) {
        const i = idx[r];
        let best = Infinity, bj = -1;
        for (let k = 0; k < poolN; k++) {
          const j = idx[k];
          if (Math.abs(i - j) <= theiler) continue;
          let d2 = 0;
          for (let c = 0; c < m && d2 < best; c++) {
            const e = x[i - c * tau] - x[j - c * tau];
            d2 += e * e;
          }
          if (d2 < best) { best = d2; bj = j; }
        }
        if (bj < 0) continue;
        total++;
        const diff = Math.abs(x[i - m * tau] - x[bj - m * tau]);
        const R = Math.sqrt(best);
        const crit1 = R > 0 ? diff / R > Rtol : diff > 0;
        const crit2 = Math.sqrt(best + diff * diff) / sd > Atol;
        if (crit1 || crit2) count++;
      }
      fractions[m] = total ? count / total : NaN;
      if (fractions[m] < thresh && chosen === maxDim) chosen = m;
    }
    return { fractions, m: chosen, ok: true };
  }

  // Full analysis used by the UI.
  function analyse(series, opts = {}) {
    const chunk = centralChunk(series, opts.maxPoints ?? 50000);
    const maxLag = Math.max(5, Math.min(opts.maxLag ?? 400, Math.floor(chunk.length / 10)));
    const mi = ami(chunk, maxLag, opts.bins ?? 16);
    const fm = firstMinimum(mi);
    const f = fnn(chunk, fm.lag, opts.maxDim ?? 6);
    return { mi, tau: fm.lag, tauRule: fm.rule, fnn: f.fractions, m: f.m, fnnOk: f.ok, n: chunk.length };
  }

  PP.features = { rms, toDb, rmsProcessor, fluxProcessor, frameStream, makeFFT };
  PP.analysis = { ami, firstMinimum, fnn, analyse, robustRange };
})();
