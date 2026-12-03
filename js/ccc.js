// Complexity metrics ported from libcccrt (C. Kiefer, ~/src/libcccrt):
// RPC (RPC.hpp), LZ / normalised LZ (LZ.hpp), ETC (ETC.hpp),
// Shannon entropy (shannonEntropy.hpp) and Sevcik fractal dimension
// (fractal.hpp). Each is computed on a sliding window of raw audio, like the
// CccRPC SuperCollider UGen, giving one value per hop.
(function () {
  const PP = (window.PP = window.PP || {});

  // ---------- symbolic sequences ----------

  // As the libcccrt benchmark: floor((x - min) / (max - min) * levels),
  // giving symbols 0..levels (levels itself only at the maximum).
  function symbolise(buf, a, n, levels, lo, hi, out) {
    const range = hi - lo;
    if (!(range > 0)) { out.fill(0, 0, n); return out; }
    for (let i = 0; i < n; i++) {
      // same operation order as libcccrt ((x - min) / max * L), so values on bin edges agree
      let v = Math.floor(((buf[a + i] - lo) / range) * levels);
      out[i] = v < 0 ? 0 : v > levels ? levels : v; // clamp when using a fixed range
    }
    return out;
  }

  // shannonEntropy::calc (bits)
  function shannon(seq, n = seq.length) {
    const h = new Map();
    for (let i = 0; i < n; i++) h.set(seq[i], (h.get(seq[i]) || 0) + 1);
    return entropyOf(h, n);
  }
  function entropyOf(hist, n) {
    let H = 0;
    const sc = 1 / n;
    for (const c of hist.values()) { const p = c * sc; H -= p * Math.log2(p); }
    return H;
  }

  // LZ::calc: LZ78-style parsing; counts phrases (an unfinished last phrase
  // is not counted). Implemented with a trie, equivalent to the dictionary scan.
  function lz(seq, n = seq.length) {
    let root = new Map(), node = root, count = 0;
    for (let i = 0; i < n; i++) {
      const s = seq[i];
      const next = node.get(s);
      if (next) node = next;
      else { node.set(s, new Map()); count++; node = root; }
    }
    return count;
  }
  // LZ::calcNorm (Zhang et al. 2009): LZ / (n / ln n)
  function nlz(seq, n = seq.length) {
    return lz(seq, n) / (n / Math.log(n));
  }

  // ETC::calc: Effort To Compress (Nagaraj et al.), normalised by (n - 1).
  // Repeatedly replaces the most frequent adjacent pair (first to reach the
  // top count wins, overlapping runs counted as in libcccrt) with a new
  // symbol until the sequence's Shannon entropy is ~0.
  function etc(seqIn, n = seqIn.length) {
    if (n <= 1) return 0;
    let seq = Int32Array.from(seqIn.subarray ? seqIn.subarray(0, n) : seqIn.slice(0, n));
    let len = n;
    let maxSym = 0;
    for (let i = 0; i < len; i++) if (seq[i] > maxSym) maxSym = seq[i];
    // symbol counts (each pass adds one new symbol)
    const count = new Int32Array(maxSym + n + 2);
    for (let i = 0; i < len; i++) count[seq[i]]++;
    // entropy kept incrementally: H = log2(len) - S / len, S = sum c*log2(c)
    const clog = (c) => (c > 0 ? c * Math.log2(c) : 0);
    let S = 0;
    for (let v = 0; v <= maxSym; v++) S += clog(count[v]);
    let H = Math.log2(len) - S / len;
    let N = 0;
    let buf = new Int32Array(len);
    // open-addressing pair-count table, cleared per pass by a generation stamp
    const T = pairTable(n);
    while (H > 1e-6 && len > 1) {
      // findHFPair
      const gen = ++T.gen;
      const { ka, kb, cnt: tc, stamp, mask } = T;
      let best = 0, w1 = 0, w2 = 0;
      for (let p = 0; p < len - 1; p++) {
        const a = seq[p], b = seq[p + 1];
        let h = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b + 0x7f4a7c15, 0x85ebca77)) & mask;
        let sc;
        for (;;) {
          if (stamp[h] !== gen) { stamp[h] = gen; ka[h] = a; kb[h] = b; sc = tc[h] = 1; break; }
          if (ka[h] === a && kb[h] === b) { sc = ++tc[h]; break; }
          h = (h + 1) & mask;
        }
        if (sc > best) { best = sc; w1 = a; w2 = b; }
        if (a === b && p < len - 2 && seq[p + 2] === a) p++;
      }
      // substitute
      const sym = ++maxSym;
      let src = 0, dst = 0, cnt = 0;
      while (src < len) {
        if (src < len - 1 && seq[src] === w1 && seq[src + 1] === w2) {
          buf[dst] = sym; src++; cnt++;
        } else buf[dst] = seq[src];
        src++; dst++;
      }
      const t = seq; seq = buf; buf = t;
      len = dst;
      // update counts and entropy (as libcccrt's histogram update)
      S -= clog(count[w1]); count[w1] -= cnt; S += clog(count[w1]);
      S -= clog(count[w2]); count[w2] -= cnt; S += clog(count[w2]);
      count[sym] = cnt; S += clog(cnt);
      H = Math.log2(len) - S / len;
      N++;
    }
    return N / (n - 1);
  }

  // Reused hash table for ETC pair counts (capacity >= 2x the window length).
  let _pt = null;
  function pairTable(n) {
    let size = 1;
    while (size < 2 * n) size <<= 1;
    if (!_pt || _pt.size < size) {
      _pt = { size, mask: size - 1, gen: 0, ka: new Int32Array(size), kb: new Int32Array(size), cnt: new Int32Array(size), stamp: new Int32Array(size) };
    } else if (_pt.gen > 2e9) { _pt.stamp.fill(0); _pt.gen = 0; }
    // the mask must match this table; a smaller window reuses a larger table
    return _pt;
  }

  // fractal::sevcik::calc. A constant window (undefined in libcccrt: 0/0)
  // returns 1, the dimension of a straight line.
  function sevcik(buf, a = 0, n = buf.length) {
    let lo = Infinity, hi = -Infinity;
    for (let i = a; i < a + n; i++) { const v = buf[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!(hi > lo)) return 1;
    const inv = 1 / (hi - lo);
    const x = 1 / (n - 1), x2 = x * x;
    let L = 0;
    for (let i = a + 1; i < a + n; i++) {
      const d = (buf[i] - buf[i - 1]) * inv;
      L += Math.sqrt(d * d + x2);
    }
    return 1 + Math.log(L) / Math.log(2 * (n - 1));
  }

  // ---------- RPC ----------

  function rpcMatrix(highDim, lowDim) {
    const m = PP.rpcMatrices && PP.rpcMatrices[`${highDim}x${lowDim}`];
    if (!m) throw new Error(`No libcccrt projection matrix for ${highDim}x${lowDim}`);
    return m.map((r) => Float64Array.from(r));
  }

  // RPC::calc(projectionMatrix, data, resolution, hop): slide a highDim-long
  // window over the data, project each to lowDim, normalise each projected
  // coordinate to [0,1) over the window, bin at `resolution` per axis, and
  // count the occupied bins.
  function makeRpc(highDim, lowDim, resolution, hop) {
    const P = rpcMatrix(highDim, lowDim);
    const hopSize = Math.max(1, Math.floor(highDim * hop));
    let proj = null;
    return (buf, a, n) => {
      if (n < highDim) return 0;
      const nHops = Math.floor((n - highDim) / hopSize) + 1;
      if (!proj || proj.length < lowDim * nHops) proj = new Float64Array(lowDim * nHops);
      for (let h = 0; h < nHops; h++) {
        const o = a + h * hopSize;
        for (let r = 0; r < lowDim; r++) {
          const row = P[r];
          let s = 0;
          for (let c = 0; c < highDim; c++) s += row[c] * buf[o + c];
          proj[r * nHops + h] = s;
        }
      }
      for (let r = 0; r < lowDim; r++) {
        let mn = Infinity;
        for (let h = 0; h < nHops; h++) mn = Math.min(mn, proj[r * nHops + h]);
        let mx = -Infinity;
        for (let h = 0; h < nHops; h++) { proj[r * nHops + h] -= mn; mx = Math.max(mx, proj[r * nHops + h]); }
        if (mx > 0) { const d = mx * 1.000001; for (let h = 0; h < nHops; h++) proj[r * nHops + h] /= d; }
      }
      const seen = new Set();
      for (let h = 0; h < nHops; h++) {
        let idx = Math.floor(proj[h] * resolution);
        for (let r = 1; r < lowDim; r++) idx = idx * resolution + Math.floor(proj[r * nHops + h] * resolution);
        seen.add(idx);
      }
      return seen.size;
    };
  }

  // ---------- frame processors for the chunked pipeline ----------
  // opts: { metric, win (samples), levels, range: [lo, hi] | null (per window),
  //         highDim, lowDim, rpcHop, rpcRes }
  function processor(o) {
    const W = o.win;
    if (o.metric === 'rpc') {
      const rpc = makeRpc(o.highDim, o.lowDim, o.rpcRes, o.rpcHop);
      return (buf, a) => rpc(buf, a, W);
    }
    if (o.metric === 'sevcik') return (buf, a) => sevcik(buf, a, W);
    const sym = new Int32Array(W);
    const f = { lz: nlz, etc: etc, entropy: shannon }[o.metric];
    return (buf, a) => {
      let lo, hi;
      if (o.range) [lo, hi] = o.range;
      else {
        lo = Infinity; hi = -Infinity;
        for (let i = a; i < a + W; i++) { const v = buf[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      }
      symbolise(buf, a, W, o.levels, lo, hi, sym);
      return f(sym, W);
    };
  }

  PP.ccc = { symbolise, shannon, lz, nlz, etc, sevcik, makeRpc, rpcMatrix, processor };
})();
