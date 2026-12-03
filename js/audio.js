// Audio playback straight from the WAV file: chunks are read on demand and
// scheduled back to back with Web Audio, so long windows never load whole.
(function () {
  const PP = (window.PP = window.PP || {});
  const CHUNK_S = 4;     // seconds per scheduled buffer
  const AHEAD_S = 2.5;   // keep at least this much audio scheduled
  const FADE_S = 0.008;  // de-click fades at start/stop

  class AudioPlayer {
    constructor() {
      this.ctx = null;
      this.gain = null;
      this.volume = 0.8;
      this.boost = 1;      // normalisation gain for quiet recordings
      this.onError = null;
      this.session = null; // current playback session
      this.snip = null;    // current scrub snippet
    }

    _ensure() {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.gain = this.ctx.createGain();
        this.gain.gain.value = this.volume * this.boost;
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        this._meterBuf = new Float32Array(1024);
        this.gain.connect(this.analyser);
        this.gain.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch((e) => this._err('Audio could not start: ' + e.message));
      }
      return this.ctx;
    }

    setVolume(v) {
      this.volume = v;
      this._applyGain();
    }

    setBoost(b) {
      this.boost = Math.max(1, Math.min(1000, b || 1));
      this._applyGain();
    }

    _applyGain() {
      if (this.gain) this.gain.gain.setTargetAtTime(this.volume * this.boost, this.ctx.currentTime, 0.02);
    }

    _err(msg) {
      console.error(msg);
      this.onError && this.onError(msg);
    }

    // Peak level of the output (after volume), 0..1+, for the meter.
    level() {
      if (!this.analyser) return 0;
      this.analyser.getFloatTimeDomainData(this._meterBuf);
      let m = 0;
      for (const v of this._meterBuf) { const a = Math.abs(v); if (a > m) m = a; }
      return m;
    }

    get state() {
      return this.ctx ? this.ctx.state : 'none';
    }

    get playing() {
      return !!this.session;
    }

    // Current playback position in file seconds (null if not playing).
    get time() {
      const s = this.session;
      if (!s) return null;
      return s.fileStart + Math.max(0, this.ctx.currentTime - s.ctxStart);
    }

    async _buffer(wav, channel, t, dur) {
      const sr = wav.sampleRate;
      const f0 = Math.max(0, Math.round(t * sr));
      const n = Math.max(0, Math.min(wav.frames - f0, Math.round(dur * sr)));
      if (!n) return null;
      const data = await wav.readFrames(f0, n, channel);
      const buf = this.ctx.createBuffer(1, n, sr);
      buf.copyToChannel(data, 0);
      return buf;
    }

    _envelope(gainNode, at, dur, fadeIn, fadeOut) {
      const g = gainNode.gain;
      g.setValueAtTime(fadeIn ? 0 : 1, at);
      if (fadeIn) g.linearRampToValueAtTime(1, at + FADE_S);
      if (fadeOut && dur > 2 * FADE_S) {
        g.setValueAtTime(1, at + dur - FADE_S);
        g.linearRampToValueAtTime(0, at + dur);
      }
    }

    // Play [start, end) seconds of the file. onEnd fires when it runs out.
    async play(wav, channel, start, end, onEnd) {
      this.stop();
      this.stopSnippet();
      const ctx = this._ensure();
      const s = {
        wav, channel, end, onEnd,
        fileStart: start,
        nextFile: start,
        ctxStart: ctx.currentTime + 0.06,
        nextCtx: 0,
        nodes: [],
        loading: false,
        timer: null,
      };
      s.nextCtx = s.ctxStart;
      this.session = s;
      await this._fill(s);
      if (this.session !== s) return;
      s.timer = setInterval(() => this._fill(s), 250);
    }

    async _fill(s) {
      if (this.session !== s || s.loading) return;
      const ctx = this.ctx;
      if (s.nextFile >= s.end - 1e-6) {
        // everything scheduled: finish when the last buffer ends
        if (ctx.currentTime >= s.nextCtx) {
          const cb = s.onEnd;
          this.stop();
          cb && cb();
        }
        return;
      }
      if (s.nextCtx - ctx.currentTime > AHEAD_S) return;
      s.loading = true;
      const dur = Math.min(CHUNK_S, s.end - s.nextFile);
      let buf;
      try {
        buf = await this._buffer(s.wav, s.channel, s.nextFile, dur);
      } catch (e) {
        s.loading = false;
        this._err('Audio playback failed: ' + e.message);
        this.stop();
        s.onEnd && s.onEnd();
        return;
      }
      s.loading = false;
      if (this.session !== s) return;
      if (!buf) { s.nextFile = s.end; return; }
      // if reading fell behind, re-anchor rather than schedule in the past
      if (s.nextCtx < ctx.currentTime + 0.02) {
        const shift = ctx.currentTime + 0.05 - s.nextCtx;
        s.nextCtx += shift;
        s.ctxStart += shift;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      const first = s.nodes.length === 0;
      const last = s.nextFile + buf.duration >= s.end - 1e-6;
      this._envelope(g, s.nextCtx, buf.duration, first, last);
      src.connect(g).connect(this.gain);
      src.start(s.nextCtx);
      s.nodes.push({ src, g });
      if (s.nodes.length > 4) s.nodes.shift();
      s.nextCtx += buf.duration;
      s.nextFile += buf.duration;
    }

    stop() {
      const s = this.session;
      if (!s) return;
      this.session = null;
      clearInterval(s.timer);
      const now = this.ctx.currentTime;
      for (const { src, g } of s.nodes) {
        try {
          g.gain.cancelScheduledValues(now);
          g.gain.setValueAtTime(g.gain.value, now);
          g.gain.linearRampToValueAtTime(0, now + FADE_S);
          src.stop(now + FADE_S + 0.005);
        } catch (e) { /* already stopped */ }
      }
    }

    // Short grain at time t, for scrubbing. A new snippet replaces the old one.
    async snippet(wav, channel, t, dur = 0.2) {
      const ctx = this._ensure();
      const token = (this._snipToken = (this._snipToken || 0) + 1);
      let buf;
      try {
        buf = await this._buffer(wav, channel, Math.max(0, t), dur);
      } catch (e) {
        return this._err('Audio snippet failed: ' + e.message);
      }
      if (!buf || token !== this._snipToken || this.session) return;
      this.stopSnippet();
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      const at = ctx.currentTime + 0.01;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(1, at + 0.01);
      g.gain.setValueAtTime(1, at + buf.duration - 0.03);
      g.gain.linearRampToValueAtTime(0, at + buf.duration);
      src.connect(g).connect(this.gain);
      src.onended = () => { if (this.snip && this.snip.src === src) this.snip = null; };
      src.start(at);
      this.snip = { src, g };
    }

    stopSnippet() {
      if (!this.snip) return;
      try { this.snip.src.stop(); } catch (e) { /* ignore */ }
      this.snip = null;
    }
  }

  PP.AudioPlayer = AudioPlayer;
})();
