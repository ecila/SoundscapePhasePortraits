// WAV reader that never loads the whole file: it parses the header and reads
// only the byte ranges it needs via File.slice(). Supports RIFF and RF64,
// PCM 8/16/24/32-bit, IEEE float 32/64-bit, and WAVE_FORMAT_EXTENSIBLE.
(function () {
  const PP = (window.PP = window.PP || {});

  function fourcc(dv, off) {
    return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
  }

  class WavFile {
    constructor(file) {
      this.file = file;
      this.name = file.name;
      this.size = file.size;
    }

    async bytes(off, len) {
      const buf = await this.file.slice(off, off + len).arrayBuffer();
      return new DataView(buf);
    }

    async open() {
      const size = this.size;
      if (size < 44) throw new Error('File too small to be a WAV file');
      const h = await this.bytes(0, 12);
      const riff = fourcc(h, 0);
      if ((riff !== 'RIFF' && riff !== 'RF64') || fourcc(h, 8) !== 'WAVE') {
        throw new Error('Not a RIFF/RF64 WAVE file');
      }
      let pos = 12;
      let fmt = null;
      let ds64Data = null;
      while (pos + 8 <= size) {
        const ch = await this.bytes(pos, 8);
        const id = fourcc(ch, 0);
        const csize = ch.getUint32(4, true);
        if (id === 'ds64') {
          const d = await this.bytes(pos + 8, Math.min(csize, 28));
          ds64Data = d.getUint32(8, true) + d.getUint32(12, true) * 2 ** 32;
        } else if (id === 'fmt ') {
          const d = await this.bytes(pos + 8, Math.min(csize, 40));
          fmt = {
            format: d.getUint16(0, true),
            channels: d.getUint16(2, true),
            sampleRate: d.getUint32(4, true),
            blockAlign: d.getUint16(12, true),
            bits: d.getUint16(14, true),
          };
          if (fmt.format === 0xfffe && csize >= 26) fmt.format = d.getUint16(24, true);
        } else if (id === 'data') {
          if (!fmt) throw new Error('data chunk before fmt chunk');
          this.dataOffset = pos + 8;
          let len = csize;
          if (riff === 'RF64' && csize === 0xffffffff && ds64Data != null) len = ds64Data;
          // Streaming writers sometimes leave 0 or 0xFFFFFFFF: fall back to file size.
          if (len === 0 || len === 0xffffffff) len = size - this.dataOffset;
          this.dataLength = Math.min(len, size - this.dataOffset);
          break;
        }
        pos += 8 + csize + (csize & 1);
      }
      if (!fmt) throw new Error('No fmt chunk found');
      if (this.dataOffset == null) throw new Error('No data chunk found');
      const ok =
        (fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && [32, 64].includes(fmt.bits));
      if (!ok) throw new Error(`Unsupported WAV encoding (format ${fmt.format}, ${fmt.bits} bit)`);
      Object.assign(this, fmt);
      this.bytesPerSample = fmt.bits / 8;
      if (!this.blockAlign) this.blockAlign = this.bytesPerSample * fmt.channels;
      this.frames = Math.floor(this.dataLength / this.blockAlign);
      this.duration = this.frames / this.sampleRate;
      this.reader = makeReader(fmt.format, fmt.bits);
      return this;
    }

    // Decode frames [start, start+n) into a Float32Array.
    // channel = -1 averages all channels to mono.
    async readFrames(start, n, channel = -1) {
      start = Math.max(0, Math.min(this.frames, Math.floor(start)));
      n = Math.max(0, Math.min(this.frames - start, Math.floor(n)));
      const out = new Float32Array(n);
      const CHUNK = 1 << 20; // frames per read
      for (let done = 0; done < n; done += CHUNK) {
        const m = Math.min(CHUNK, n - done);
        const dv = await this.bytes(this.dataOffset + (start + done) * this.blockAlign, m * this.blockAlign);
        this.decodeInto(dv, m, channel, out, done);
      }
      return out;
    }

    decodeInto(dv, m, channel, out, outOff) {
      const rd = this.reader, ba = this.blockAlign, bps = this.bytesPerSample, nc = this.channels;
      if (channel >= 0 || nc === 1) {
        const c = Math.max(0, channel) * bps;
        for (let i = 0; i < m; i++) out[outOff + i] = rd(dv, i * ba + c);
      } else {
        const inv = 1 / nc;
        for (let i = 0; i < m; i++) {
          let s = 0;
          const o = i * ba;
          for (let c = 0; c < nc; c++) s += rd(dv, o + c * bps);
          out[outOff + i] = s * inv;
        }
      }
    }

    // Min/max envelope of the whole file in `bins` columns. Files larger than
    // `fullScanBytes` are approximated by reading a block at each bin.
    async overview(bins, channel, onProgress, isCancelled, fullScanBytes = 256 * 2 ** 20) {
      const min = new Float32Array(bins).fill(Infinity);
      const max = new Float32Array(bins).fill(-Infinity);
      const framesPerBin = this.frames / bins;
      const sampled = this.dataLength > fullScanBytes;
      const tmp = new Float32Array(1 << 20);
      if (!sampled) {
        const CHUNK = 1 << 20;
        for (let f = 0; f < this.frames; f += CHUNK) {
          if (isCancelled && isCancelled()) return null;
          const m = Math.min(CHUNK, this.frames - f);
          const dv = await this.bytes(this.dataOffset + f * this.blockAlign, m * this.blockAlign);
          this.decodeInto(dv, m, channel, tmp, 0);
          for (let i = 0; i < m; i++) {
            const b = Math.min(bins - 1, Math.floor((f + i) / framesPerBin));
            const v = tmp[i];
            if (v < min[b]) min[b] = v;
            if (v > max[b]) max[b] = v;
          }
          onProgress && onProgress((f + m) / this.frames);
        }
      } else {
        const block = Math.max(1, Math.min(8192, Math.floor(framesPerBin)));
        for (let b = 0; b < bins; b++) {
          if (isCancelled && isCancelled()) return null;
          const f = Math.floor(b * framesPerBin);
          const m = Math.min(block, this.frames - f);
          const dv = await this.bytes(this.dataOffset + f * this.blockAlign, m * this.blockAlign);
          this.decodeInto(dv, m, channel, tmp, 0);
          for (let i = 0; i < m; i++) {
            const v = tmp[i];
            if (v < min[b]) min[b] = v;
            if (v > max[b]) max[b] = v;
          }
          if (b % 32 === 0) onProgress && onProgress(b / bins);
        }
        onProgress && onProgress(1);
      }
      for (let b = 0; b < bins; b++) if (min[b] === Infinity) min[b] = max[b] = 0;
      return { min, max, sampled };
    }
  }

  function makeReader(format, bits) {
    if (format === 3) {
      return bits === 32 ? (dv, o) => dv.getFloat32(o, true) : (dv, o) => dv.getFloat64(o, true);
    }
    switch (bits) {
      case 8:
        return (dv, o) => (dv.getUint8(o) - 128) / 128;
      case 16:
        return (dv, o) => dv.getInt16(o, true) / 32768;
      case 24:
        return (dv, o) => (dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608;
      default:
        return (dv, o) => dv.getInt32(o, true) / 2147483648;
    }
  }

  // Build a 16-bit mono WAV Blob from Float32 samples (used for the demo signal).
  function encodeWav16(samples, sampleRate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const dv = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
    w(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
    return new Blob([buf], { type: 'audio/wav' });
  }

  PP.WavFile = WavFile;
  PP.encodeWav16 = encodeWav16;
})();
