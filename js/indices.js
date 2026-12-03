// Ecoacoustic indices computed over a sliding analysis window, giving a 1D series.
//
// ACI, after seewave::ACI(wave, f, wl = 512, ovlp = 0, wn = "hamming", flim):
//   z = |FFT| amplitude spectrogram (bins 0 .. wl/2-1, non-overlapping frames)
//   ACI = sum over frequency bins of  sum_t |z[b,t+1] - z[b,t]| / sum_t z[b,t]
//   Each analysis window is treated as one recording (nbwindows = 1).
//
// AEI, after soundecology::acoustic_evenness(max_freq = 10000,
//   db_threshold = -50, freq_step = 1000):
//   wl = sr / 10 (10 Hz per row; +1 if odd), Hanning window, no overlap,
//   dB spectrogram normalised to its maximum (seewave::spectro norm = TRUE),
//   score per band = share of cells above db_threshold,
//   AEI = Gini coefficient of the band scores (ineq::Gini, corr = FALSE).
//   Each analysis window is normalised to its own maximum, as if it were a
//   separate file.
(function () {
  const PP = (window.PP = window.PP || {});

  // seewave::ftwindow (symmetric) windows
  function makeWindow(type, wl) {
    const w = new Float64Array(wl);
    for (let i = 0; i < wl; i++) {
      const c = Math.cos((2 * Math.PI * i) / (wl - 1));
      w[i] = type === 'hamming' ? 0.54 - 0.46 * c : 0.5 - 0.5 * c;
    }
    return w;
  }

  // Exact N-point DFT for any N: radix-2 directly, otherwise Bluestein's
  // chirp-z algorithm on a power-of-two FFT. Transforms (re, im) in place.
  function makeDFT(N) {
    const fft = PP.features.makeFFT;
    if ((N & (N - 1)) === 0) return fft(N);
    let M = 1;
    while (M < 2 * N - 1) M <<= 1;
    const F = fft(M);
    // chirp w_n = exp(-i*pi*n^2/N); n^2 is reduced mod 2N to keep precision
    const cr = new Float64Array(N), ci = new Float64Array(N);
    for (let n = 0; n < N; n++) {
      const a = (Math.PI * ((n * n) % (2 * N))) / N;
      cr[n] = Math.cos(a);
      ci[n] = -Math.sin(a);
    }
    // B = FFT of conj(chirp), arranged for circular convolution
    const br = new Float64Array(M), bi = new Float64Array(M);
    br[0] = cr[0]; bi[0] = -ci[0];
    for (let n = 1; n < N; n++) {
      br[n] = br[M - n] = cr[n];
      bi[n] = bi[M - n] = -ci[n];
    }
    F(br, bi);
    const ar = new Float64Array(M), ai = new Float64Array(M);
    return (re, im) => {
      ar.fill(0); ai.fill(0);
      for (let n = 0; n < N; n++) {
        ar[n] = re[n] * cr[n] - im[n] * ci[n];
        ai[n] = re[n] * ci[n] + im[n] * cr[n];
      }
      F(ar, ai);
      for (let k = 0; k < M; k++) {
        const r = ar[k] * br[k] - ai[k] * bi[k];
        const i = ar[k] * bi[k] + ai[k] * br[k];
        ar[k] = r; ai[k] = -i; // conjugate for the inverse via forward FFT
      }
      F(ar, ai);
      for (let k = 0; k < N; k++) {
        const r = ar[k] / M, i = -ai[k] / M;
        re[k] = r * cr[k] - i * ci[k];
        im[k] = r * ci[k] + i * cr[k];
      }
    };
  }

  // ineq::Gini(x, corr = FALSE)
  function gini(x) {
    const s = Array.from(x).sort((a, b) => a - b);
    const n = s.length;
    let sum = 0, wsum = 0;
    for (let i = 0; i < n; i++) { sum += s[i]; wsum += s[i] * (i + 1); }
    if (!(sum > 0)) return 0;
    return (2 * wsum / sum - (n + 1)) / n;
  }

  // Generic sliding-window spectral index. Frames are non-overlapping blocks
  // of wl samples from the start of the selection; window j covers frames
  // [j*hopFrames, j*hopFrames + winFrames). compute(ring, startSlot) gets a
  // ring buffer of winFrames spectra (bins values each), oldest at startSlot.
  async function segmentIndexStream({ read, n, wl, win, winFrames, hopFrames, compute, onProgress, isCancelled }) {
    const bins = wl / 2 | 0;
    const nFrames = Math.floor(n / wl);
    const J = nFrames >= winFrames ? Math.floor((nFrames - winFrames) / hopFrames) + 1 : 0;
    const out = new Float32Array(J);
    if (!J) return out;
    const lastFrame = (J - 1) * hopFrames + winFrames - 1;
    const dft = makeDFT(wl);
    const re = new Float64Array(wl), im = new Float64Array(wl);
    const ring = new Float32Array(winFrames * bins);
    const framesPerChunk = Math.max(1, Math.floor((1 << 20) / wl));
    let f = 0, j = 0, slice = performance.now();
    while (f <= lastFrame) {
      if (isCancelled && isCancelled()) return null;
      const m = Math.min(framesPerChunk, lastFrame - f + 1);
      const chunk = await read(f * wl, m * wl);
      for (let q = 0; q < m; q++, f++) {
        const o = q * wl;
        for (let i = 0; i < wl; i++) re[i] = chunk[o + i] * win[i];
        im.fill(0);
        dft(re, im);
        const row = (f % winFrames) * bins;
        for (let b = 0; b < bins; b++) ring[row + b] = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
        const k = f - (winFrames - 1);
        if (k >= 0 && k % hopFrames === 0) {
          out[j++] = compute(ring, (f + 1) % winFrames);
        }
        if (performance.now() - slice > 40) {
          onProgress && onProgress(f / (lastFrame + 1));
          await new Promise((r) => setTimeout(r, 0));
          if (isCancelled && isCancelled()) return null;
          slice = performance.now();
        }
      }
    }
    onProgress && onProgress(1);
    return out;
  }

  // Frames/hop for an analysis window given in seconds.
  function framing(sr, wl, winSec, hopSec) {
    const winFrames = Math.max(2, Math.round((winSec * sr) / wl));
    const hopFrames = Math.max(1, Math.round((hopSec * sr) / wl));
    return { winFrames, hopFrames };
  }

  function aciParams(sr, o) {
    const wl = Math.max(16, Math.round(o.wl || 512) & ~1);
    const bins = wl / 2;
    // seewave: flim (kHz) -> rows flim*1000*nrow*2/f (1-based, truncated); row r = bin r-1
    let b0 = 0, b1 = bins - 1;
    if (o.fmin > 0) b0 = Math.max(0, Math.min(bins - 1, Math.floor((o.fmin * 1000 * wl) / sr) - 1));
    if (o.fmax > 0) b1 = Math.max(b0, Math.min(bins - 1, Math.floor((o.fmax * 1000 * wl) / sr) - 1));
    return { wl, b0, b1, ...framing(sr, wl, o.winSec, o.hopSec) };
  }

  function aciStream(read, n, sr, o, onProgress, isCancelled) {
    const p = aciParams(sr, o);
    const { wl, b0, b1, winFrames } = p;
    const bins = wl / 2;
    const compute = (ring, start) => {
      let aci = 0;
      for (let b = b0; b <= b1; b++) {
        let s = 0, d = 0, prev = 0;
        for (let t = 0; t < winFrames; t++) {
          const v = ring[((start + t) % winFrames) * bins + b];
          s += v;
          if (t) d += Math.abs(v - prev);
          prev = v;
        }
        if (s > 0) aci += d / s; // R gives NaN for an all-zero bin; skipped here
      }
      return aci;
    };
    const run = segmentIndexStream({ read, n, wl, win: makeWindow('hamming', wl), ...p, compute, onProgress, isCancelled });
    return { run, params: p };
  }

  function aeiParams(sr, o) {
    const freqPerRow = 10;
    let wl = Math.round(sr / freqPerRow);
    if (wl % 2 === 1) wl += 1;
    const bins = wl / 2;
    const nyq = sr / 2;
    const maxFreq = Math.min(o.maxFreq || 10000, nyq);
    const step = o.freqStep || 1000;
    const bands = [];
    for (let fq = 0; fq <= maxFreq - step + 1e-9; fq += step) {
      // soundecology getscore: rows round(minf/10) : round(maxf/10); R drops row 0
      const r0 = Math.max(1, Math.round(fq / freqPerRow));
      const r1 = Math.min(bins, Math.round((fq + step) / freqPerRow));
      bands.push([r0 - 1, r1 - 1]);
    }
    return { wl, bands, maxFreq, step, db: o.db ?? -50, ...framing(sr, wl, o.winSec, o.hopSec) };
  }

  function aeiStream(read, n, sr, o, onProgress, isCancelled) {
    const p = aeiParams(sr, o);
    const { wl, bands, winFrames, db } = p;
    const bins = wl / 2;
    const ratio = Math.pow(10, db / 20);
    const scores = new Float64Array(bands.length);
    const compute = (ring) => {
      // normalise to the maximum of the whole window spectrogram (all bins)
      let max = 0;
      for (let i = 0; i < ring.length; i++) if (ring[i] > max) max = ring[i];
      const thr = max * ratio;
      bands.forEach(([a, b], k) => {
        let above = 0, total = 0;
        for (let t = 0; t < winFrames; t++) {
          const row = t * bins;
          for (let q = a; q <= b; q++) { total++; if (ring[row + q] > thr) above++; }
        }
        scores[k] = total ? above / total : 0;
      });
      return gini(scores);
    };
    const run = segmentIndexStream({ read, n, wl, win: makeWindow('hanning', wl), ...p, compute, onProgress, isCancelled });
    return { run, params: p };
  }

  PP.indices = { aciStream, aeiStream, aciParams, aeiParams, gini, makeDFT, makeWindow };
})();
