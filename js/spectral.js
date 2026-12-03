// Spectral centroid and harmonics-to-noise ratio (HNR) as frame processors
// for the chunked pipeline (PP.features.frameStream).
(function () {
  const PP = (window.PP = window.PP || {});

  // ---------- spectral centroid ----------
  // As librosa.feature.spectral_centroid (center=False): periodic Hann window,
  // exact frame-length DFT, magnitude-weighted mean frequency in Hz.
  // A silent frame gives 0.
  function centroidProcessor(frame, sr) {
    const dft = PP.indices.makeDFT(frame);
    const win = new Float64Array(frame);
    for (let i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame);
    const re = new Float64Array(frame), im = new Float64Array(frame);
    const bins = Math.floor(frame / 2) + 1;
    const df = sr / frame;
    return (buf, a) => {
      for (let i = 0; i < frame; i++) re[i] = buf[a + i] * win[i];
      im.fill(0);
      dft(re, im);
      let num = 0, den = 0;
      for (let k = 0; k < bins; k++) {
        const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        num += k * df * m;
        den += m;
      }
      return den > 0 ? num / den : 0;
    };
  }

  // ---------- Praat helpers ----------

  // NUM_interpolate_sinc: windowed-sinc interpolation of y (1-based x).
  function interpolateSinc(y, x, maxDepth) {
    const n = y.length;
    const ix = Math.floor(x);
    const phi = x - ix;
    const midleft = ix, midright = ix + 1;
    if (n < 1) return NaN;
    if (x > n) return y[n - 1];
    if (x < 1) return y[0];
    if (x === ix) return y[ix - 1];
    if (maxDepth > midright - 1) maxDepth = midright - 1;
    if (maxDepth > n - midleft) maxDepth = n - midleft;
    if (maxDepth <= 0) return y[Math.round(x) - 1];
    if (maxDepth === 1) return y[ix - 1] + (x - ix) * (y[ix] - y[ix - 1]);
    // Praat's recurrence: sin(pi*d) alternates sign term to term, and the
    // raised-cosine taper is advanced by rotation, so no trig per term.
    let result = 0;
    const left = midright - maxDepth, right = midleft + maxDepth;
    let a = Math.PI * phi;
    let halfsina = 0.5 * Math.sin(a);
    let aa = a / (phi + maxDepth);
    let daa = Math.PI / (phi + maxDepth);
    let cosaa = Math.cos(aa), sinaa = Math.sin(aa);
    let cosdaa = Math.cos(daa), sindaa = Math.sin(daa);
    for (let k = midleft; k >= left; k--) {
      result += y[k - 1] * (halfsina / a) * (1 + cosaa);
      a += Math.PI;
      const help = cosaa * cosdaa - sinaa * sindaa;
      sinaa = cosaa * sindaa + sinaa * cosdaa;
      cosaa = help;
      halfsina = -halfsina;
    }
    a = Math.PI * (1 - phi);
    halfsina = 0.5 * Math.sin(a);
    aa = a / (1 - phi + maxDepth);
    daa = Math.PI / (1 - phi + maxDepth);
    cosaa = Math.cos(aa); sinaa = Math.sin(aa);
    cosdaa = Math.cos(daa); sindaa = Math.sin(daa);
    for (let k = midright; k <= right; k++) {
      result += y[k - 1] * (halfsina / a) * (1 + cosaa);
      a += Math.PI;
      const help = cosaa * cosdaa - sinaa * sindaa;
      sinaa = cosaa * sindaa + sinaa * cosdaa;
      cosaa = help;
      halfsina = -halfsina;
    }
    return result;
  }

  // NUMminimize_brent
  function minimizeBrent(f, a, b, tol) {
    const golden = 1 - 0.6180339887498949;
    const sqrtEps = Math.sqrt(Number.EPSILON);
    let v = a + golden * (b - a);
    let fv = f(v);
    let x = v, w = v, fx = fv, fw = fv;
    for (let iter = 1; iter <= 60; iter++) {
      const mid = (a + b) / 2;
      const tolAct = sqrtEps * Math.abs(x) + tol / 3;
      if (Math.abs(x - mid) + (b - a) / 2 <= 2 * tolAct) return [x, fx];
      let step = golden * (x < mid ? b - x : a - x);
      if (Math.abs(x - w) >= tolAct) {
        const t = (x - w) * (fx - fv);
        let q = (x - v) * (fx - fw);
        let p = (x - v) * q - (x - w) * t;
        q = 2 * (q - t);
        if (q > 0) p = -p; else q = -q;
        if (Math.abs(p) < Math.abs(step * q) && p > q * (a - x + 2 * tolAct) && p < q * (b - x - 2 * tolAct)) step = p / q;
      }
      if (Math.abs(step) < tolAct) step = step > 0 ? tolAct : -tolAct;
      const t = x + step, ft = f(t);
      if (ft <= fx) {
        if (t < x) b = x; else a = x;
        v = w; w = x; x = t;
        fv = fw; fw = fx; fx = ft;
      } else {
        if (t < x) a = t; else b = t;
        if (ft <= fw || w === x) { v = w; w = t; fv = fw; fw = ft; }
        else if (ft <= fv || v === x || v === w) { v = t; fv = ft; }
      }
    }
    return [x, fx];
  }

  // ---------- HNR (Praat: Sound: To Harmonicity (ac)) ----------
  // Praat's Sound_to_Harmonicity_ac runs Sound_to_Pitch_any with method
  // AC_GAUSS: Gaussian window, periods per window doubled internally,
  // interpolation depth 0.25, all peaks refined with sinc depth 700.
  // o: { sr, minPitch (Hz), periodsPerWindow, silenceThreshold, globalPeak, unvoiced (dB) }
  // Returns { frame (samples per analysis window), proc(buf, a) -> dB }.
  // Praat gives unvoiced frames -200 dB; here they get o.unvoiced so the
  // series stays plottable.
  function hnrProcessor(o) {
    const dx = 1 / o.sr;
    const minimumPitch = o.minPitch;
    const gauss = o.method !== 'hanning';
    const ppw = o.periodsPerWindow * (gauss ? 2 : 1);
    const nsampPeriod = Math.floor(1 / dx / minimumPitch);
    const halfnsampPeriod = Math.floor(nsampPeriod / 2) + 1;
    const dtWindow = ppw / minimumPitch;
    let nsampWindow = Math.floor(dtWindow / dx);
    const halfnsampWindow = Math.floor(nsampWindow / 2) - 1;
    if (halfnsampWindow < 2) throw new Error('HNR analysis window too short');
    nsampWindow = halfnsampWindow * 2;
    let maximumLag = Math.floor(nsampWindow / ppw) + 2;
    if (maximumLag > nsampWindow) maximumLag = nsampWindow;
    const interpolationDepth = gauss ? 0.25 : 0.5;
    let nsampFFT = 1;
    while (nsampFFT < nsampWindow * (1 + interpolationDepth)) nsampFFT *= 2;
    const fft = PP.features.makeFFT(nsampFFT);
    const brentIxmax = Math.floor(nsampWindow * interpolationDepth);
    // Praat raises the candidate limit to at least ceiling / minimumPitch
    const ceiling = o.sr / 2;
    const maxnCandidates = Math.max(15, Math.floor(ceiling / minimumPitch));

    // Gaussian or Hanning window (1-based i in Praat) and its normalised autocorrelation
    const win = new Float64Array(nsampWindow);
    if (gauss) {
      const imid = 0.5 * (nsampWindow + 1), edge = Math.exp(-12);
      for (let i = 1; i <= nsampWindow; i++) {
        win[i - 1] = (Math.exp((-48 * (i - imid) * (i - imid)) / (nsampWindow + 1) / (nsampWindow + 1)) - edge) / (1 - edge);
      }
    } else {
      for (let i = 1; i <= nsampWindow; i++) win[i - 1] = 0.5 - 0.5 * Math.cos((i * 2 * Math.PI) / (nsampWindow + 1));
    }
    const autocorr = (frameRe) => {
      const im = new Float64Array(nsampFFT);
      fft(frameRe, im);
      for (let k = 0; k < nsampFFT; k++) { frameRe[k] = frameRe[k] * frameRe[k] + im[k] * im[k]; im[k] = 0; }
      // inverse of a real, even spectrum = forward FFT / N
      fft(frameRe, im);
      return frameRe; // unnormalised (scale cancels below)
    };
    const wr = new Float64Array(nsampFFT);
    wr.set(win);
    const windowR = autocorr(wr).slice(0, nsampWindow + 1);
    const w0 = windowR[0];
    for (let i = 0; i < windowR.length; i++) windowR[i] /= w0;

    const frameBuf = new Float64Array(nsampFFT);
    const R = new Float64Array(2 * brentIxmax + 1); // R[lag + brentIxmax], lag = -bix..bix
    const thr = o.silenceThreshold, globalPeak = o.globalPeak;
    const dbOf = (r) => (r <= 1e-15 ? -150 : r > 1 - 1e-15 ? 150 : 10 * Math.log10(r / (1 - r)));

    const proc = (buf, a) => {
      // local mean over one longest period on both sides of the centre
      let mean = 0;
      for (let j = halfnsampWindow - nsampPeriod; j <= halfnsampWindow - 1 + nsampPeriod; j++) {
        mean += buf[a + Math.min(nsampWindow - 1, Math.max(0, j))];
      }
      mean /= 2 * nsampPeriod;
      frameBuf.fill(0);
      for (let j = 0; j < nsampWindow; j++) frameBuf[j] = (buf[a + j] - mean) * win[j];
      // local peak, half a longest period either side of the centre
      let localPeak = 0;
      const s0 = Math.max(1, halfnsampWindow + 1 - halfnsampPeriod), s1 = Math.min(nsampWindow, halfnsampWindow + halfnsampPeriod);
      for (let j = s0; j <= s1; j++) localPeak = Math.max(localPeak, Math.abs(frameBuf[j - 1]));
      if (!(globalPeak > 0) || localPeak === 0) return o.unvoiced;
      const intensity = localPeak > globalPeak ? 1 : localPeak / globalPeak;

      const ac = autocorr(frameBuf);
      R[brentIxmax] = 1;
      for (let i = 1; i <= brentIxmax; i++) R[brentIxmax + i] = R[brentIxmax - i] = ac[i] / (ac[0] * windowR[i]);
      const r = (lag) => R[brentIxmax + lag];

      // candidates: local maxima of r, strength by sinc interpolation (depth 30)
      const cands = []; // { strength, i }
      for (let i = 2; i < maximumLag && i < brentIxmax; i++) {
        if (r(i) > 0 && r(i) > r(i - 1) && r(i) >= r(i + 1)) {
          const dr = 0.5 * (r(i + 1) - r(i - 1)), d2r = 2 * r(i) - r(i - 1) - r(i + 1);
          const lagMax = i + dr / d2r;
          let strength = interpolateSinc(R, lagMax + brentIxmax + 1, 30);
          if (strength > 1) strength = 1 / strength;
          if (cands.length < maxnCandidates - 1) cands.push({ strength, i, lagMax });
          else {
            let weakest = 2, place = -1;
            cands.forEach((c, k) => { if (c.strength < weakest) { weakest = c.strength; place = k; } });
            if (strength > weakest) cands[place] = { strength, i, lagMax };
          }
        }
      }
      // second pass: maximise the sinc interpolation around each candidate
      let best = 0, voiced = false;
      for (const c of cands) {
        // Praat: frequency (from the parabolic lag) above 0.3 * sr uses depth 700
        const depth = gauss || 1 / c.lagMax > 0.3 ? 700 : 70;
        const ixmid = c.i + brentIxmax + 1;
        let ymid, xmid;
        if (ixmid <= 1 || ixmid >= R.length) { xmid = Math.min(R.length, Math.max(1, ixmid)); ymid = R[xmid - 1]; }
        else { const m = minimizeBrent((x) => -interpolateSinc(R, x, depth), ixmid - 1, ixmid + 1, 1e-10); xmid = m[0]; ymid = -m[1]; }
        if (ymid > 1) ymid = 1 / ymid;
        // Pitch_util_frequencyIsVoiced: only 0 < f < ceiling (Nyquist) counts as voiced
        const freq = o.sr / (xmid - brentIxmax - 1);
        if (!(freq > 0 && freq < o.sr / 2)) continue;
        if (ymid > best) { best = ymid; voiced = true; }
      }
      // Praat's path finder with zero costs: the voiceless candidate wins
      // when its strength (silence rule) is at least the best voiced one
      let unvoicedStrength = thr <= 0 ? 0 : 2 - intensity / thr;
      if (unvoicedStrength < 0) unvoicedStrength = 0;
      if (!voiced || best <= unvoicedStrength) return o.unvoiced;
      return dbOf(best);
    };
    return { frame: nsampWindow, proc };
  }

  PP.spectral = { centroidProcessor, hnrProcessor, interpolateSinc, minimizeBrent };
})();
