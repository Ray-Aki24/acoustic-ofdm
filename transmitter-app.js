// ==============================================================
//  Transmitter UI controller
//  Glues the OFDM encoder to the DOM, audio playback, and plots
// ==============================================================
(() => {
    const {
        OFDM, encodeSingleFrame, mixWithAudio, floatToWav,
    } = window.AcousticOFDM;

    // ---- DOM ----
    const $ = id => document.getElementById(id);
    const msgEl = $('msg');
    const byteCount = $('byteCount');
    const bitCount  = $('bitCount');
    const ampSlider = $('ampSlider'),  ampVal  = $('ampVal');
    const syncSlider= $('syncSlider'), syncVal = $('syncVal');
    const repSlider = $('repSlider'),  repVal  = $('repVal');
    const audioFile = $('audioFile');
    const btnEncode = $('btnEncode');
    const btnPlay   = $('btnPlay');
    const btnStop   = $('btnStop');
    const btnDown   = $('btnDownload');
    const logEl     = $('log');

    const wavCv  = $('wavCv'),  wavCx  = wavCv.getContext('2d');
    const specCv = $('specCv'), specCx = specCv.getContext('2d');
    const fftCv  = $('fftCv'),  fftCx  = fftCv.getContext('2d');

    let signal = null;             // Float32Array of the final mix
    let audioCtx = null;
    let currentSrc = null;
    let origAudioSamples = null;   // Float32Array of loaded audio (optional)

    // ---- helpers ----
    function log(msg, cls = '') {
        const t = new Date().toLocaleTimeString('ja-JP', { hour12: false });
        const line = document.createElement('div');
        line.innerHTML = `<span class="time">${t}</span><span class="${cls}">${msg}</span>`;
        logEl.appendChild(line);
        logEl.scrollTop = logEl.scrollHeight;
    }

    function updateCounts() {
        const bytes = new TextEncoder().encode(msgEl.value).length;
        byteCount.textContent = `${bytes} / 45 B`;
        bitCount.textContent  = `${bytes * 8} / 360 bits`;
        byteCount.style.color = bytes > 45 ? 'var(--accent)' : '';
        bitCount.style.color  = bytes > 45 ? 'var(--accent)' : '';
    }
    msgEl.addEventListener('input', updateCounts);
    updateCounts();

    ampSlider .addEventListener('input', () => ampVal .textContent = `${ampSlider .value} dB`);
    syncSlider.addEventListener('input', () => syncVal.textContent = `${syncSlider.value} dB`);
    repSlider .addEventListener('input', () => repVal .textContent = `× ${repSlider.value}`);

    audioFile.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) { origAudioSamples = null; return; }
        try {
            const arrBuf = await file.arrayBuffer();
            const ctx    = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
            const decoded = await ctx.decodeAudioData(arrBuf);
            // Mix down to mono, resample if necessary (AudioContext sample rate is already 44100)
            const N = decoded.length;
            const mono = new Float32Array(N);
            for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
                const d = decoded.getChannelData(ch);
                for (let i = 0; i < N; i++) mono[i] += d[i];
            }
            for (let i = 0; i < N; i++) mono[i] /= decoded.numberOfChannels;
            origAudioSamples = mono;
            log(`audio loaded · ${file.name} · ${(N/44100).toFixed(2)} s · ${decoded.numberOfChannels} ch`, 'ok');
        } catch (err) {
            log('audio load failed: ' + err.message, 'warn');
            origAudioSamples = null;
        }
    });

    // ---- encode ----
    btnEncode.addEventListener('click', () => {
        const msg = msgEl.value;
        const bytes = new TextEncoder().encode(msg).length;
        if (bytes === 0)  { log('message is empty', 'warn'); return; }
        if (bytes > 45)   { log(`message too long (${bytes} > 45 B)`, 'warn'); return; }

        const carrierAmp = Math.pow(10, parseFloat(ampSlider.value) / 20);
        const syncAmp    = Math.pow(10, parseFloat(syncSlider.value)/ 20);
        const repeats    = parseInt(repSlider.value, 10);

        log(`encoding "${msg.slice(0, 20)}${msg.length > 20 ? '…' : ''}" (${bytes} B, ×${repeats})`);
        const t0 = performance.now();
        try {
            let sig = encodeSingleFrame(msg, { carrierAmp, syncAmp, repeats });
            if (origAudioSamples) {
                log(`mixing with original audio (${(origAudioSamples.length/44100).toFixed(2)} s) via BEF`);
                sig = mixWithAudio(sig, origAudioSamples);
            }
            signal = sig;
            const t1 = performance.now();
            log(`done · ${sig.length} samples · ${(sig.length / 44100).toFixed(2)} s · ${(t1-t0).toFixed(0)} ms`, 'ok');

            btnPlay.disabled = btnDown.disabled = false;
            drawWaveform(sig);
            drawSpectrogram(sig);
            drawFrameSpectrum(sig);
        } catch (err) {
            log('encode failed: ' + err.message, 'warn');
            console.error(err);
        }
    });

    // ---- playback ----
    btnPlay.addEventListener('click', async () => {
        if (!signal) return;
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
        }
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        const buf = audioCtx.createBuffer(1, signal.length, 44100);
        buf.getChannelData(0).set(signal);
        if (currentSrc) { try { currentSrc.stop(); } catch {} }
        currentSrc = audioCtx.createBufferSource();
        currentSrc.buffer = buf;
        currentSrc.connect(audioCtx.destination);
        currentSrc.onended = () => {
            btnStop.disabled = true;
            btnPlay.disabled = false;
            log('playback ended', 'ok');
        };
        currentSrc.start();
        btnPlay.disabled = true;
        btnStop.disabled = false;
        log(`playing · ${(signal.length / 44100).toFixed(2)} s @ 44.1 kHz`);
    });
    btnStop.addEventListener('click', () => {
        if (currentSrc) { try { currentSrc.stop(); } catch {} }
        btnPlay.disabled = false;
        btnStop.disabled = true;
    });

    // ---- download ----
    btnDown.addEventListener('click', () => {
        if (!signal) return;
        const blob = floatToWav(signal);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `acoustic-ofdm-${Date.now()}.wav`;
        a.click();
        URL.revokeObjectURL(url);
        log('WAV saved', 'ok');
    });

    // ============================================================
    //  Visualisation
    // ============================================================
    function drawWaveform(sig) {
        const cv = wavCv, cx = wavCx;
        const W = cv.width, H = cv.height;
        cx.clearRect(0, 0, W, H);
        // axis line
        cx.strokeStyle = '#3a3428'; cx.lineWidth = 1;
        cx.beginPath(); cx.moveTo(0, H/2); cx.lineTo(W, H/2); cx.stroke();

        // decimate
        const step = Math.max(1, Math.floor(sig.length / W));
        cx.strokeStyle = '#d8a03a'; cx.lineWidth = 1;
        cx.beginPath();
        for (let x = 0; x < W; x++) {
            const start = x * step, end = Math.min(sig.length, start + step);
            let mn = 1e9, mx = -1e9;
            for (let i = start; i < end; i++) {
                if (sig[i] < mn) mn = sig[i];
                if (sig[i] > mx) mx = sig[i];
            }
            cx.moveTo(x, H/2 - mx * (H/2 - 4));
            cx.lineTo(x, H/2 - mn * (H/2 - 4));
        }
        cx.stroke();

        // frame boundaries (first 3 data-blocks)
        const blockLen = 2032 * 31;
        cx.strokeStyle = 'rgba(160, 56, 32, 0.5)';
        cx.setLineDash([4, 4]);
        for (let b = 0; b <= Math.floor(sig.length / blockLen); b++) {
            const x = Math.round((b * blockLen) / sig.length * W);
            cx.beginPath(); cx.moveTo(x, 0); cx.lineTo(x, H); cx.stroke();
        }
        cx.setLineDash([]);

        // label
        cx.fillStyle = '#efe7d8';
        cx.font = '10px JetBrains Mono, monospace';
        cx.fillText(`${(sig.length/44100).toFixed(2)} s · peak ${Math.max(...Array.from(sig).map(Math.abs)).toFixed(3)}`, 8, 14);
    }

    // Simple short-time FFT using the native FFT by windowing
    function drawSpectrogram(sig) {
        const cv = specCv, cx = specCx;
        const W = cv.width, H = cv.height;
        cx.clearRect(0, 0, W, H);

        const fftSize   = 1024;
        const hop       = 512;
        const numCols   = Math.floor((sig.length - fftSize) / hop);
        const stepX     = W / numCols;
        // we only display frequencies 0..12 kHz (bin 0..279)
        const maxBin    = Math.floor(12000 / 44100 * fftSize);
        const reBuf     = new Float32Array(fftSize);
        const imBuf     = new Float32Array(fftSize);
        const win       = new Float32Array(fftSize);
        for (let i = 0; i < fftSize; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (fftSize - 1));

        for (let c = 0; c < numCols; c++) {
            reBuf.fill(0); imBuf.fill(0);
            const off = c * hop;
            for (let i = 0; i < fftSize; i++) reBuf[i] = sig[off + i] * win[i];
            fft(reBuf, imBuf);
            for (let b = 0; b < maxBin; b++) {
                const mag = Math.sqrt(reBuf[b]*reBuf[b] + imBuf[b]*imBuf[b]);
                const db  = 20 * Math.log10(mag + 1e-9);
                // map -80..0 dB → 0..255
                let v = Math.max(0, Math.min(255, Math.round((db + 80) * 255 / 80)));
                // amber colormap: low=black, mid=red, high=amber
                const r = Math.min(255, Math.round(v * 1.8));
                const g = Math.min(255, Math.round(Math.max(0, v - 80) * 1.6));
                const b2 = Math.min(60, Math.round(v * 0.3));
                cx.fillStyle = `rgb(${r},${g},${b2})`;
                const y = H - Math.round((b / maxBin) * H) - 1;
                cx.fillRect(Math.floor(c * stepX), y, Math.max(1, Math.ceil(stepX)), 1);
            }
        }
        // mark the data band (6.4–8.0 kHz)
        cx.strokeStyle = 'rgba(239, 231, 216, 0.35)';
        cx.lineWidth = 1;
        const y1 = H - Math.round(6400/12000 * H);
        const y2 = H - Math.round(8000/12000 * H);
        cx.beginPath(); cx.moveTo(0, y1); cx.lineTo(W, y1); cx.stroke();
        cx.beginPath(); cx.moveTo(0, y2); cx.lineTo(W, y2); cx.stroke();
        cx.fillStyle = '#efe7d8';
        cx.font = '10px JetBrains Mono, monospace';
        cx.fillText('8 kHz',  4, y2 - 3);
        cx.fillText('6.4 kHz', 4, y1 - 3);
        cx.fillText('1.4 kHz (sym-sync)', 4, H - Math.round(1400/12000 * H) - 3);
    }

    function drawFrameSpectrum(sig) {
        const cv = fftCv, cx = fftCx;
        const W = cv.width, H = cv.height;
        cx.clearRect(0, 0, W, H);

        // pick a frame well into the signal (skip initial fade)
        const off = 2032 * 2 + 800;
        const N = 1024;
        const re = new Float32Array(N), im = new Float32Array(N);
        for (let i = 0; i < N; i++) re[i] = sig[off + i] || 0;
        fft(re, im);

        // draw up to 12 kHz
        const maxBin = Math.floor(12000 / 44100 * N);
        cx.strokeStyle = '#d8a03a';
        cx.lineWidth = 1;
        cx.beginPath();
        let first = true;
        for (let b = 0; b < maxBin; b++) {
            const mag = Math.sqrt(re[b]*re[b] + im[b]*im[b]) / N;
            const db  = 20 * Math.log10(mag + 1e-9);
            const x = (b / maxBin) * W;
            const y = H - Math.max(0, Math.min(1, (db + 80) / 80)) * H;
            if (first) { cx.moveTo(x, y); first = false; }
            else       { cx.lineTo(x, y); }
        }
        cx.stroke();

        // mark the 36 data carriers
        cx.strokeStyle = 'rgba(160, 56, 32, 0.7)';
        cx.lineWidth = 1;
        for (let k = 0; k <= 36; k++) {
            const bin = 148 + k;
            const freq = bin * 44100 / 1024;
            const x = (freq / 12000) * W;
            cx.beginPath(); cx.moveTo(x, H-8); cx.lineTo(x, H-2); cx.stroke();
        }
        cx.fillStyle = '#efe7d8';
        cx.font = '10px JetBrains Mono, monospace';
        cx.fillText('0 kHz',      6, H - 4);
        cx.fillText('6.4',        Math.round(6400/12000*W) - 14, H - 12);
        cx.fillText('7.9',        Math.round(7900/12000*W) - 14, H - 12);
        cx.fillText('12 kHz',     W - 52, H - 4);
        cx.fillStyle = '#6eb94f';
        cx.fillText('-20 dBFS', 6, Math.round(60/80 * H));
        cx.fillText('-60 dBFS', 6, Math.round(20/80 * H));
    }

    // ---- Real-valued FFT (complex form) — reused for visualisation ----
    function fft(re, im) {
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
                    re[i + k]            = ur + vr;
                    im[i + k]            = ui + vi;
                    re[i + k + len/2]    = ur - vr;
                    im[i + k + len/2]    = ui - vi;
                    const nwr = wr * wr0 - wi * wi0;
                    const nwi = wr * wi0 + wi * wr0;
                    wr = nwr; wi = nwi;
                }
            }
        }
    }

    log('ready · encode a message to begin', 'ok');
})();
