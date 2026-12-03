// Multivariate spectral state: log-mel spectrogram frames reduced to three
// coordinates (PCA, MFCC 1-3 or a seeded random projection). The phase
// portrait then plots these coordinates directly rather than delays.
//
// The log-mel spectrogram follows librosa defaults:
//   melspectrogram(power=2, window=hann, n_fft = frame, center=False,
//   htk=False (Slaney mel scale), norm='slaney') and
//   power_to_db(ref=1, amin=1e-10, top_db=80).
(function () {
  const PP = (window.PP = window.PP || {});

  // ---- mel scale (librosa, htk=False: Slaney) ----
  const F_SP = 200 / 3, MIN_LOG_HZ = 1000, MIN_LOG_MEL = MIN_LOG_HZ / F_SP, LOGSTEP = Math.log(6.4) / 27;
  const hzToMel = (f) => (f >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(f / MIN_LOG_HZ) / LOGSTEP : f / F_SP);
  const melToHz = (m) => (m >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOGSTEP * (m - MIN_LOG_MEL)) : F_SP * m);

  // librosa.filters.mel(sr, n_fft, n_mels, fmin, fmax, htk=False, norm='slaney')
  // as sparse rows: [{ start, w: Float64Array }]
  function melFilterbank(sr, nfft, nMels, fmin, fmax) {
    const nb = Math.floor(nfft / 2) + 1;
    const fft = Array.from({ length: nb }, (_, k) => (k * sr) / nfft);
    const m0 = hzToMel(fmin), m1 = hzToMel(fmax);
    const melF = Array.from({ length: nMels + 2 }, (_, i) => melToHz(m0 + ((m1 - m0) * i) / (nMels + 1)));
    const rows = [];
    for (let i = 0; i < nMels; i++) {
      const fd0 = melF[i + 1] - melF[i], fd1 = melF[i + 2] - melF[i + 1];
      const enorm = 2 / (melF[i + 2] - melF[i]);
      const w = new Float64Array(nb);
      let start = -1, end = -1;
      for (let k = 0; k < nb; k++) {
        const lower = (fft[k] - melF[i]) / fd0;
        const upper = (melF[i + 2] - fft[k]) / fd1;
        const v = Math.max(0, Math.min(lower, upper)) * enorm;
        w[k] = v;
        if (v > 0) { if (start < 0) start = k; end = k; }
      }
      rows.push(start < 0 ? { start: 0, w: new Float64Array(0) } : { start, w: w.slice(start, end + 1) });
    }
    return rows;
  }

  // Frame processor writing mel dB vectors (before top_db clipping) into store.
  function melProcessor(frame, sr, nMels, fmin, fmax, store) {
    const dft = PP.indices.makeDFT(frame);
    const win = new Float64Array(frame);
    for (let i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame); // periodic Hann
    const fb = melFilterbank(sr, frame, nMels, fmin, fmax);
    const re = new Float64Array(frame), im = new Float64Array(frame);
    const nb = Math.floor(frame / 2) + 1;
    const pow = new Float64Array(nb);
    let k = 0;
    return (buf, a) => {
      for (let i = 0; i < frame; i++) re[i] = buf[a + i] * win[i];
      im.fill(0);
      dft(re, im);
      for (let b = 0; b < nb; b++) pow[b] = re[b] * re[b] + im[b] * im[b];
      const o = k * nMels;
      for (let m = 0; m < nMels; m++) {
        const { start, w } = fb[m];
        let e = 0;
        for (let j = 0; j < w.length; j++) e += w[j] * pow[start + j];
        store[o + m] = 10 * Math.log10(Math.max(e, 1e-10));
      }
      k++;
      return 0;
    };
  }

  // ---- linear algebra ----

  // Jacobi eigen-decomposition of a symmetric n x n matrix (row-major).
  // Returns { values (desc), vectors: array of Float64Array (unit, by value) }.
  function eigSym(A, n) {
    const a = Float64Array.from(A);
    const v = new Float64Array(n * n);
    for (let i = 0; i < n; i++) v[i * n + i] = 1;
    for (let sweep = 0; sweep < 100; sweep++) {
      let off = 0;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] ** 2;
      if (off < 1e-22) break;
      for (let p = 0; p < n; p++) {
        for (let q = p + 1; q < n; q++) {
          const apq = a[p * n + q];
          if (Math.abs(apq) < 1e-300) continue;
          const theta = (a[q * n + q] - a[p * n + p]) / (2 * apq);
          const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
          const c = 1 / Math.sqrt(t * t + 1), s = t * c;
          for (let k = 0; k < n; k++) {
            const akp = a[k * n + p], akq = a[k * n + q];
            a[k * n + p] = c * akp - s * akq;
            a[k * n + q] = s * akp + c * akq;
          }
          for (let k = 0; k < n; k++) {
            const apk = a[p * n + k], aqk = a[q * n + k];
            a[p * n + k] = c * apk - s * aqk;
            a[q * n + k] = s * apk + c * aqk;
          }
          for (let k = 0; k < n; k++) {
            const vkp = v[k * n + p], vkq = v[k * n + q];
            v[k * n + p] = c * vkp - s * vkq;
            v[k * n + q] = s * vkp + c * vkq;
          }
        }
      }
    }
    const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[j * n + j] - a[i * n + i]);
    return {
      values: order.map((i) => a[i * n + i]),
      vectors: order.map((i) => {
        const e = Float64Array.from({ length: n }, (_, k) => v[k * n + i]);
        // deterministic sign: largest-magnitude loading positive
        let big = 0;
        for (let k = 1; k < n; k++) if (Math.abs(e[k]) > Math.abs(e[big])) big = k;
        if (e[big] < 0) for (let k = 0; k < n; k++) e[k] = -e[k];
        return e;
      }),
    };
  }

  function mulberry32(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Reduce K frames x M bands (Float32Array, row-major) to 3 component series.
  // opts: { method: 'pca' | 'mfcc' | 'random', shapeOnly, topDb }
  function reduce(store, K, M, opts) {
    // power_to_db top_db: clip below (max - topDb)
    let mx = -Infinity;
    for (let i = 0; i < K * M; i++) if (store[i] > mx) mx = store[i];
    const floor = mx - (opts.topDb ?? 80);
    for (let i = 0; i < K * M; i++) if (store[i] < floor) store[i] = floor;
    // shape only: remove each frame's mean level across bands
    if (opts.shapeOnly) {
      for (let k = 0; k < K; k++) {
        let s = 0;
        for (let m = 0; m < M; m++) s += store[k * M + m];
        s /= M;
        for (let m = 0; m < M; m++) store[k * M + m] -= s;
      }
    }
    const mean = new Float64Array(M);
    for (let k = 0; k < K; k++) for (let m = 0; m < M; m++) mean[m] += store[k * M + m];
    for (let m = 0; m < M; m++) mean[m] /= K || 1;

    let basis, names, explained = null, center = true;
    if (opts.method === 'mfcc') {
      // DCT-II (orthonormal) of the log-mel vector, coefficients 1..3 (c0 = level omitted)
      basis = [1, 2, 3].map((c) => Float64Array.from({ length: M }, (_, m) => Math.sqrt(2 / M) * Math.cos((Math.PI * c * (m + 0.5)) / M)));
      names = ['MFCC1', 'MFCC2', 'MFCC3'];
      center = false;
    } else if (opts.method === 'random') {
      const rnd = mulberry32(42);
      const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
      basis = [0, 1, 2].map(() => Float64Array.from({ length: M }, () => gauss() * Math.sqrt(1 / 3)));
      names = ['RP1', 'RP2', 'RP3'];
    } else {
      const C = new Float64Array(M * M);
      const row = new Float64Array(M);
      for (let k = 0; k < K; k++) {
        for (let m = 0; m < M; m++) row[m] = store[k * M + m] - mean[m];
        for (let i = 0; i < M; i++) {
          const ri = row[i];
          for (let j = i; j < M; j++) C[i * M + j] += ri * row[j];
        }
      }
      for (let i = 0; i < M; i++) for (let j = i; j < M; j++) { C[i * M + j] /= Math.max(1, K - 1); C[j * M + i] = C[i * M + j]; }
      const e = eigSym(C, M);
      const total = e.values.reduce((s, v) => s + Math.max(0, v), 0) || 1;
      explained = e.values.map((v) => Math.max(0, v) / total);
      basis = e.vectors.slice(0, 3);
      names = ['PC1', 'PC2', 'PC3'];
    }
    const comps = basis.map((b) => {
      const out = new Float32Array(K);
      for (let k = 0; k < K; k++) {
        let s = 0;
        for (let m = 0; m < M; m++) s += (store[k * M + m] - (center ? mean[m] : 0)) * b[m];
        out[k] = s;
      }
      return out;
    });
    return { comps, names, explained };
  }

  PP.specstate = { melFilterbank, melProcessor, reduce, eigSym, hzToMel, melToHz };
})();
