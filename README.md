# Interactive Phase Portrait Viewer

A browser tool for exploring delay-embedding phase portraits of (large) WAV soundscape recordings. It is plain JavaScript with no dependencies and no build step.

## Run

Open `index.html` in Chrome or Chromium; double-clicking the file works. You can also serve the folder (`python3 -m http.server`) and open `http://localhost:8000`.

## Use

1. **Sound file**: drop one or more WAV files, or click to choose them. Switch between loaded files with the dropdown. **Demo** generates a Lorenz-system signal, which is useful for checking the pipeline.
   Files are never loaded whole. Only the header and the selected window are read, so multi-GB recordings work. Supported formats are RIFF and RF64 WAV, PCM 8/16/24/32-bit, float 32/64-bit, and WAVE_FORMAT_EXTENSIBLE.
2. **Window in file**: on the waveform strip at the top, drag outside the window to draw a new one, drag inside it to move it, and drag its edges to resize it. Click outside it to recentre it. You can also type start, end or length as seconds, m:ss or h:mm:ss, or use **Whole file**, **½** and **×2**.
   Window length is unlimited for RMS, which is streamed from disk in chunks. Raw audio has to be held in memory, so it is limited to the first 2^25 samples (about 11.6 min at 48 kHz). The unloaded part of the window is shaded red, and a message explains the limit.
3. **Feature**: all frame-based features use the Frame and Hop settings (in ms).
   - **Raw audio**.
   - **RMS** and **RMS (dB)**.
   - **Spectral flux**: the sum of positive frame-to-frame increases in STFT magnitude. Each frame uses a Hann window and is zero-padded to a power-of-two FFT; magnitudes are normalised by the window sum, and the first frame is 0.

   - **Spectral centroid** (Hz), as in `librosa.feature.spectral_centroid` (center=False): the magnitude-weighted mean frequency. It uses a periodic Hann window, an exact frame-length DFT and the Frame/Hop settings. A silent frame gives 0. Checked against librosa 0.11: differences are within 2.4e-4 Hz, which is single-precision rounding.
   - **Harmonics-to-noise ratio (HNR)** (dB), as in Praat's "To Harmonicity (ac)" (Boersma 1993). The parameters are min pitch, periods per window, time step and silence threshold, with Praat's defaults (75 Hz, 4.5, 10 ms, 0.1). This is a port of Praat's `Sound_to_Pitch_any` with the AC_GAUSS method, which is the one Praat uses for harmonicity:
     - local mean removed, then a Gaussian window (periods doubled internally);
     - frame autocorrelation divided by the window's autocorrelation;
     - every peak kept as a candidate (limit max(15, ceiling/min pitch)), each refined with windowed-sinc (depth 700) and Brent maximisation;
     - only candidates below Nyquist count as voiced; Praat's silence/voicing rule with zero path costs;
     - HNR = 10·log₁₀(r/(1−r)).

     Praat gives unvoiced frames −200 dB; here they get a configurable value (default −10 dB), so the series can be plotted. Checked against Praat 6.1.38 via parselmouth: on 20 runs (tones at 20 and 5 dB SNR, near-silence, white noise, chirp; 4 parameter sets) every frame matches to 4 decimal places, and so does every voiced/unvoiced decision. Cost depends on the signal: white noise at 48 kHz is the worst case, at about 0.6 s of computation per second of audio; tonal sounds are about 10× faster.
   - **Spectral state (multivariate)**: a different kind of portrait. Each frame's log-mel spectrum becomes a point, and the plot shows its trajectory directly, with no delay embedding.
     - **Log-mel spectrogram** (librosa defaults): Hann window, n_fft = frame, Slaney mel scale and normalisation, power → dB with an 80 dB floor. Settings: mel bands, f min/max, and the Frame/Hop fields.
     - **Reduction to 3 coordinates:**
       - **PCA**, fitted to the selection; the analysis panel shows the variance explained per component.
       - **MFCC 1–3**, a fixed DCT basis that is comparable across files.
       - **Random projection**, Gaussian with seed 42.
     - **Shape only** removes each frame's mean level, so loudness changes don't dominate PC1.
     - The axes share one scale (each centred), so the state-space geometry isn't stretched. Delay and the AMI/FNN analysis are disabled in this mode, and the strip shows the first component.
     - Checked against librosa 0.11 and NumPy: the mel filterbank agrees to within about 1e-9, the dB values and MFCCs to within about 2e-6, and PCA explained variance to within 1e-9, with |correlation| = 1.000000 for PC1–3.
   - **Acoustic complexity (ACI)**, as in `seewave::ACI`. It uses an amplitude spectrogram (FFT size wl, default 512, Hamming window, no overlap). ACI is the sum over frequency bins of Σ|I(t+1) − I(t)| / Σ I(t). An optional f min / f max matches seewave's `flim`. One difference: R returns NaN when a frequency bin is all zeros, and here those bins are skipped.
   - **Acoustic evenness (AEI)**, as in `soundecology::acoustic_evenness` (not part of seewave). It uses 10 Hz bins (wl = sr/10), a Hanning window and no overlap, with dB relative to the spectrogram maximum. Each frequency band (default 1 kHz bands up to 10 kHz) is scored by the share of cells above the threshold (default −50 dB). AEI is the Gini coefficient of those scores. Despite the name, higher AEI means *less* even.

   ACI and AEI are computed over a sliding **index window** (default 5 s, hop 1 s). Each window is treated as one recording, which corresponds to calling the R function on that segment. This gives a slow series (1 value/s by default), so use long selections. AEI is normalised to each window's own maximum. Both were checked against an independent NumPy implementation of the R algorithms and match to within about 4e-8.

   Frame-based features are computed in chunks, with progress shown, so the page stays responsive. Long windows are streamed from disk. Spectral flux takes roughly 0.5 s per minute of 48 kHz audio at 20 ms / 5 ms.
   **Complexity metrics from libcccrt** (C. Kiefer). These are ports of `RPC.hpp`, `LZ.hpp`, `ETC.hpp`, `shannonEntropy.hpp` and `fractal.hpp`. Each is computed on a sliding window of raw audio, as in the CccRPC SuperCollider UGen: window in ms (default 25), hop as a fraction of the window (default 0.5). That gives 80 values/s at the defaults.
   - **RPC** (random projection complexity): high/low dim, RPC hop and histogram resolution, with defaults from the UGen (10 → 2, 0.5, 5). The projection matrices in `js/rpcMatrices.js` were exported from the compiled libcccrt module (EigenRand MT19937-64, seed 42), so values match it exactly. Only the listed high-dim sizes are available. Note that EigenRand's output may depend on the CPU instruction set it was compiled for, so another build of the library could produce different matrices.
   - **Lempel-Ziv** (normalised, LZ / (n / ln n)), **ETC** (effort to compress, normalised by n − 1) and **Shannon entropy** (bits) work on symbols, as in the libcccrt benchmark: floor((x − min)/(max − min) × levels). The default is 16 levels; the benchmark uses 256. Min and max come either from each window or from the whole selection. For selections too long to hold in memory, the whole-selection range is taken from the waveform overview.
   - **Sevcik fractal dimension** works on the raw samples. A constant window returns 1; libcccrt returns NaN there.
   - Checked against the compiled libcccrt Python module: all 11 libcccrt unit tests pass. On 45 audio-like windows across parameter settings, the results match exactly, except entropy and Sevcik, which agree to within about 1e-14. ETC and LZ also match on 400 random, run-heavy and periodic sequences. ETC is the slowest metric, at roughly 0.1–0.2 s of computation per second of audio at the defaults. The others are almost free.
   - Not included: the CCC causality measures (dynamicCC, CCCausality). They compare two signals and are much heavier.

4. **Embedding analysis** runs automatically on each new window or feature:
   - **Delay d**: the first minimum of the average mutual information (16-bin histogram, lags up to 400, smoothed so histogram jitter does not give spurious minima). It is set as the initial value of d. **Use suggested** restores it.
   - **Dimension**: from the false nearest neighbours test (Kennel et al. 1992, Rtol = 15, Atol = 2). It picks the smallest m where fewer than 5% of neighbours are false. m ≤ 2 is shown in 2D, m ≥ 3 in 3D. Dimensions can be overridden under Display.
   - Analysis runs on at most 50,000 central values of the window.
5. **Window size t**: number of most recent values drawn as the trail.
6. **Speed**: playback rate in feature values per second. **Real time** matches the feature's own rate.
7. **Viewer**: plots x(n), x(n−d) and, in 3D, x(n−2d). In the spectral-state mode it plots the three components instead. Scaling either follows the trail automatically or stays fixed to the whole window. In 3D, drag to rotate, use the wheel to zoom, and double-click to reset.
8. **Side panels** (to the right of the viewer; hide them with the checkbox in the sidebar):
   - **Whole selection (2D):** the selection's whole trajectory, x(n) against x(n−d) (or PC1 against PC2), drawn as connected lines at low alpha (scaled to the number of points) and coloured from early (blue) to late (yellow), so frequently visited regions build up brightness. Above 1.5 million points it draws every k-th point, noted in the panel. The current trail is overlaid in white and the current point in red.
   - **Recurrence plot:** R(i, j) = 1 when embedding vectors i and j are within ε of each other. The embedding dimension is the FNN estimate (or the chosen display dimension); spectral state uses its three components. ε is set from a target recurrence rate (default 10%). Display is thresholded or as raw distances.
     - *Whole selection*: about 600 evenly spaced points, with a cursor at the playhead; click to seek. On long raw-audio selections the step exceeds d, so it shows long-term recurrence only.
     - *Current trail*: up to 400 points of the trail, updated live during playback.
   - **RQA measures** shown under the plot (Marwan et al. 2007, main diagonal excluded, minimum line length 2): RR, DET (share of recurrent points on diagonal lines) and LAM (share on vertical lines). They agreed exactly with an independent NumPy implementation on 30 test matrices.
   The strip below the viewer shows the feature series. Click or drag it to seek.

9. **Audio**:
   - **▶ Listen** plays the file's audio from the playhead. It plays the analysed channel or the mono mix, streamed from disk. While it plays, the portrait follows the audio in real time.
   - Seeking while listening (strip, slider or arrow keys) jumps the audio to the new point.
   - **❚❚ Pause** stops the audio and keeps the playhead where it is. **⏹** stops it and returns to where listening started.
   - With **Scrub audio** on, seeking while not listening plays a short 0.2 s snippet at that point.
   - Playback stops at the end of the window, or starts again from the beginning if Loop is on.

Keys: space = play/pause, ←/→ = step (Shift = ×100), Home = restart, L = listen/pause audio, Esc = stop audio.

## Files

- `js/wav.js`: streaming WAV reader (header parsing, windowed reads, overview envelope)
- `js/analysis.js`: features (RMS, spectral flux, FFT, chunked frame pipeline), average mutual information, false nearest neighbours
- `js/viewer.js`: 2D/3D canvas renderer
- `js/indices.js`: ACI and AEI over a sliding index window (with an exact arbitrary-length DFT for AEI)
- `js/panels.js`: whole-selection density portrait, recurrence plot and RQA
- `js/specstate.js`: log-mel spectrogram and its reduction (PCA, MFCC, random projection) for the multivariate state
- `js/spectral.js`: spectral centroid and HNR (Praat port)
- `js/ccc.js`: libcccrt complexity metrics (RPC, LZ, ETC, Sevcik FD, Shannon entropy)
- `js/rpcMatrices.js`: RPC projection matrices exported from libcccrt (generated)
- `js/audio.js`: streaming Web Audio playback and scrub snippets
- `js/main.js`: UI, data pipeline and animation loop
