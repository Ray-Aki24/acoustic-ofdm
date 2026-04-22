/* ==========================================================================
 * Acoustic OFDM — Continuous receiver pipeline for a live microphone stream
 *
 * Usage:
 *   const rx = new AcousticOFDMReceiver({ onMessage, onLevel });
 *   await rx.start();     // opens getUserMedia and begins processing
 *   rx.stop();
 *
 * Internal flow
 * -------------
 *   mic samples (44.1 kHz, mono)
 *      → ring buffer (a few seconds)
 *      → every ~100 ms, run symbol-sync correlation over the tail
 *      → for each promising offset, try tryDecodeBlock() at candidate starts
 *      → on CRC OK, emit decoded message (deduplicated)
 * ========================================================================== */

(function () {

    const FRAME = 2032;
    const BLOCK_FRAMES = 32;          // 1 reference + 31 data frames
    const BLOCK_LEN = FRAME * BLOCK_FRAMES;
    const SR = 44100;

    class AcousticOFDMReceiver {
        constructor(opts = {}) {
            this.onMessage = opts.onMessage || (() => {});
            this.onLevel   = opts.onLevel   || (() => {});   // RMS meter callback
            this.onStatus  = opts.onStatus  || (() => {});   // status text callback
            this.onSpectrum= opts.onSpectrum|| (() => {});   // FFT bins callback

            this._ctx     = null;
            this._stream  = null;
            this._src     = null;
            this._proc    = null;

            // Ring buffer sized to hold ~6 seconds of audio.
            // Must be a power of 2 for fast indexing? not necessary — use plain mod.
            this._ringLen = SR * 6;
            this._ring    = new Float32Array(this._ringLen);
            this._writePos = 0;
            this._totalSamples = 0;

            // Already-decoded messages (dedup for repeated blocks)
            this._recentMessages = [];
            this._recentLimit    = 8;

            // Running counters for status
            this._attempts = 0;
            this._successes = 0;

            // Throttle decode-attempt loop
            this._lastAttemptSample = 0;
            this._attemptStrideSamples = Math.floor(SR * 0.15);   // try every 150 ms
        }

        // ------------------------------------------------------------------
        // Life cycle
        // ------------------------------------------------------------------
        async start() {
            if (this._ctx) return;
            const AC = window.AudioContext || window.webkitAudioContext;
            // iOS Safari sometimes enforces 48 kHz; we request 44100 but must
            // handle any rate gracefully (we resample with linear interpolation)
            this._ctx = new AC({ sampleRate: 44100, latencyHint: 'interactive' });

            try {
                this._stream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        echoCancellation: false,
                        noiseSuppression: false,
                        autoGainControl:  false,
                        channelCount: 1,
                        sampleRate: 44100,
                    },
                    video: false,
                });
            } catch (err) {
                this.onStatus(`mic denied: ${err.message}`, 'error');
                throw err;
            }

            if (this._ctx.state === 'suspended') await this._ctx.resume();

            this._src = this._ctx.createMediaStreamSource(this._stream);
            // ScriptProcessor is legacy but universally supported; AudioWorklet
            // is nicer but adds complexity. For the sample rate of interest,
            // the added latency is unimportant — we buffer seconds of audio
            // before decoding.
            this._proc = this._ctx.createScriptProcessor(4096, 1, 1);
            this._proc.onaudioprocess = (e) => this._ingest(e.inputBuffer);

            this._src.connect(this._proc);
            this._proc.connect(this._ctx.destination);   // required on some browsers

            this._actualSR = this._ctx.sampleRate;
            this.onStatus(`listening @ ${this._actualSR} Hz`, 'ok');
        }

        stop() {
            try { this._proc?.disconnect(); } catch {}
            try { this._src?.disconnect();  } catch {}
            if (this._stream) {
                this._stream.getTracks().forEach(t => t.stop());
            }
            if (this._ctx) this._ctx.close();
            this._ctx = this._stream = this._src = this._proc = null;
            this.onStatus('stopped', 'off');
        }

        // ------------------------------------------------------------------
        // Audio ingest
        // ------------------------------------------------------------------
        _ingest(inputBuffer) {
            const ch = inputBuffer.getChannelData(0);
            const n  = ch.length;

            // Resample to 44100 if the hardware gave us something else
            let incoming = ch;
            if (Math.abs(this._actualSR - 44100) > 1) {
                const ratio = 44100 / this._actualSR;
                const outLen = Math.round(n * ratio);
                const resampled = new Float32Array(outLen);
                for (let i = 0; i < outLen; i++) {
                    const srcIdx = i / ratio;
                    const i0 = Math.floor(srcIdx);
                    const i1 = Math.min(n - 1, i0 + 1);
                    const f  = srcIdx - i0;
                    resampled[i] = ch[i0] * (1 - f) + ch[i1] * f;
                }
                incoming = resampled;
            }

            // Level meter (simple RMS)
            let e = 0;
            for (let i = 0; i < incoming.length; i++) e += incoming[i] * incoming[i];
            const rms = Math.sqrt(e / incoming.length);
            this.onLevel(rms);

            // Write into ring buffer
            for (let i = 0; i < incoming.length; i++) {
                this._ring[this._writePos] = incoming[i];
                this._writePos = (this._writePos + 1) % this._ringLen;
            }
            this._totalSamples += incoming.length;

            // Periodically attempt to decode
            if (this._totalSamples - this._lastAttemptSample >= this._attemptStrideSamples) {
                this._lastAttemptSample = this._totalSamples;
                this._tryDecode();
            }
        }

        // ------------------------------------------------------------------
        // Linearised snapshot of the most recent `length` samples from the
        // ring buffer. length ≤ this._ringLen.
        // ------------------------------------------------------------------
        _snapshot(length) {
            length = Math.min(length, this._ringLen, this._totalSamples);
            const out = new Float32Array(length);
            // the last written sample sits at _writePos-1 (mod ringLen);
            // copy backwards so that out[length-1] is the most recent sample.
            let rp = (this._writePos - length + this._ringLen) % this._ringLen;
            if (rp + length <= this._ringLen) {
                out.set(this._ring.subarray(rp, rp + length));
            } else {
                const first = this._ringLen - rp;
                out.set(this._ring.subarray(rp, this._ringLen), 0);
                out.set(this._ring.subarray(0, length - first), first);
            }
            return out;
        }

        // ------------------------------------------------------------------
        // Main decode attempt: take a window large enough to contain one
        // full block (plus guard), locate symbol-sync, sweep candidate block
        // starts, and invoke tryDecodeBlock.
        // ------------------------------------------------------------------
        _tryDecode() {
            const dec = window.AcousticOFDMDecoder;
            if (!dec) return;

            // We want at least (BLOCK_LEN + 2 frames) samples so we can test
            // a couple of candidate starts. Take 4 seconds if we have it.
            const wantLen = Math.min(this._ringLen, BLOCK_LEN + 8 * FRAME);
            if (this._totalSamples < wantLen) return;

            const samples = this._snapshot(wantLen);

            // Quality gate: if the input is essentially silent, don't even try.
            // This stops CRC-7 false-positives from pure-noise or silence frames.
            let sigRms = 0;
            for (let i = 0; i < samples.length; i++) sigRms += samples[i] * samples[i];
            sigRms = Math.sqrt(sigRms / samples.length);
            if (sigRms < 0.002) {           // ≈ -54 dBFS — below any real signal
                this.onStatus('listening — signal too low', 'listen');
                return;
            }

            this._attempts++;

            // 1) Symbol-sync correlation over the first couple of frames
            let bestOffset = 0;
            let bestConf   = -Infinity;
            // Search over the first frame — every position within a 2032-sample
            // frame is a candidate for where the frame boundary lies.
            const syncResult = dec.findSymbolSyncOffset(samples, 0);
            bestOffset = syncResult.offset;
            bestConf   = syncResult.confidence;

            // Publish spectrum for the UI (use the last 1024 samples at bestOffset)
            this._publishSpectrum(samples, bestOffset);

            // 2) Sweep candidate block starts: the block may begin at
            //    offset + k*FRAME for some k. We also allow ±1 sample jitter
            //    around bestOffset in case symbol-sync was off by one sample.
            const maxBlocks = Math.floor((samples.length - BLOCK_LEN) / FRAME);
            let decoded = null;

            for (const jitter of [0, -1, 1, -2, 2]) {
                if (decoded) break;
                const off0 = bestOffset + jitter;
                if (off0 < 0) continue;

                for (let b = 0; b < maxBlocks; b++) {
                    const start = off0 + b * FRAME;
                    if (start + BLOCK_LEN > samples.length) break;
                    const r = dec.tryDecodeBlock(samples, start);
                    if (r && r.ok && r.message && this._looksValid(r.message)) {
                        decoded = r;
                        break;
                    }
                }
            }

            if (decoded) {
                this._successes++;
                this._emitIfNew(decoded.message, bestConf);
                this.onStatus(`decoded · ${this._successes}/${this._attempts}`, 'ok');
            } else {
                this.onStatus(`listening · ${this._successes}/${this._attempts}`, 'listen');
            }
        }

        // Reject decoded payloads whose bytes look like garbage even though
        // a 7-bit CRC happened to match. With CRC-7 alone, a random 367-bit
        // sequence has ~1/128 chance of passing — a quality gate on the text
        // itself cuts that down dramatically.
        _looksValid(str) {
            if (!str || str.length === 0) return false;
            // Count printable-looking characters vs control/replacement chars.
            let good = 0, bad = 0;
            for (const ch of str) {
                const c = ch.codePointAt(0);
                if (c === 0xFFFD || c < 0x20 || (c >= 0x7F && c < 0xA0)) {
                    bad++;
                } else {
                    good++;
                }
            }
            // Require at least 80% printable
            return good >= 3 && good / (good + bad) >= 0.8;
        }

        _emitIfNew(msg, conf) {
            // Deduplicate: ignore if same as one of the last few decoded
            if (this._recentMessages.includes(msg)) return;
            this._recentMessages.push(msg);
            if (this._recentMessages.length > this._recentLimit) {
                this._recentMessages.shift();
            }
            this.onMessage(msg, conf);
        }

        // ------------------------------------------------------------------
        // Publish an FFT snapshot centred on the OFDM data band for the UI.
        // ------------------------------------------------------------------
        _publishSpectrum(samples, offset) {
            const N = 1024;
            if (offset + 800 + N > samples.length) return;
            const re = new Float32Array(N), im = new Float32Array(N);
            for (let i = 0; i < N; i++) re[i] = samples[offset + 800 + i];
            // reuse decoder's FFT via a tiny helper
            this._fft(re, im);
            const mags = new Float32Array(N / 2);
            for (let i = 0; i < N / 2; i++) {
                mags[i] = Math.sqrt(re[i]*re[i] + im[i]*im[i]) / N;
            }
            this.onSpectrum(mags);
        }

        _fft(re, im) {
            const N = re.length;
            for (let i = 1, j = 0; i < N; i++) {
                let bit = N >> 1;
                for (; j & bit; bit >>= 1) j ^= bit;
                j ^= bit;
                if (i < j) {
                    [re[i], re[j]] = [re[j], re[i]];
                    [im[i], im[j]] = [im[j], im[i]];
                }
            }
            for (let len = 2; len <= N; len <<= 1) {
                const ang = -2 * Math.PI / len;
                const wr0 = Math.cos(ang), wi0 = Math.sin(ang);
                for (let i = 0; i < N; i += len) {
                    let wr = 1, wi = 0;
                    for (let k = 0; k < len / 2; k++) {
                        const ur = re[i + k], ui = im[i + k];
                        const vr = re[i + k + len/2] * wr - im[i + k + len/2] * wi;
                        const vi = re[i + k + len/2] * wi + im[i + k + len/2] * wr;
                        re[i + k]           = ur + vr;
                        im[i + k]           = ui + vi;
                        re[i + k + len/2]   = ur - vr;
                        im[i + k + len/2]   = ui - vi;
                        const nwr = wr * wr0 - wi * wi0;
                        const nwi = wr * wi0 + wi * wr0;
                        wr = nwr; wi = nwi;
                    }
                }
            }
        }
    }

    window.AcousticOFDMReceiver = AcousticOFDMReceiver;
})();
