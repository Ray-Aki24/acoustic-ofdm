/* ==========================================================================
 * Acoustic OFDM Encoder (Transmitter-side library)
 * Based on: 音響OFDM 技術仕様 Ver.1.00 (NTT DOCOMO, 2009)
 *
 * Transmission parameters (Table 1):
 *   Sampling rate      : 44100 Hz
 *   Sub-carrier mod.   : D-BPSK
 *   Frame length       : 2032 samples (OFDM transmission symbol)
 *   Symbol length      : 1024 samples (FFT window)
 *   Guard interval     : 1008 samples (800 cyclic-prefix + 208 smoothing)
 *   Sub-carriers       : 36 data + 1 data-frame-sync (sub 0)
 *   Low band edge      : 5512.5 Hz  (below: original audio)
 *   High band edge low : 6416.9 Hz  = bin 149 * 44100/1024
 *   Symbol sync signal : M-sequence (x^6+x+1), 63 chips * 32 samp/chip
 *                        centered at 44100/32 = 1378.125 Hz
 *   Info length        : 360 bits
 *   CRC                : 7 bits, x^7+x+1
 *   Convolutional code : K=6, rate 1/3 (per Code10 source code)
 *   Interleave         : 36 freq * 31 time, Ninterleave = 31
 *   Data frame bits    : 36*31 = 1116
 * ========================================================================== */

const OFDM = Object.freeze({
    // --- Waveform / OFDM ---
    SAMPLE_RATE   : 44100,
    FRAME_SAMPLES : 2032,   // Fsmp : 1 OFDM transmission symbol (sync + GI + FFT + trail)
    SYMBOL_SAMPLES: 1024,   // Nsmp : FFT length
    SPECTRUM_BINS : 512,    // Nspc
    GUARD_SAMPLES : 800,    // cyclic-prefix portion (Gsmp)
    SMOOTH_SAMPLES: 208,    // back-GI for cross-fade between frames (Ssmp)
    // 1024 (FFT) + 800 (front GI) + 208 (back GI/smoothing) = 2032 ✓

    // --- Sub-carrier layout ---
    N_BAND     : 36,        // data sub-carriers
    N_FRAME    : 31,        // OFDM symbols per data-frame
    F_SHIFT    : 6400,      // Hz — used to locate sync sub-carrier (Code21)
    SYNC_BIN   : 148,       // floor(6400 * 1024 / 44100) — data-frame sync carrier
    // data carriers occupy bins 149 .. 184  (6416.9 Hz .. 7924.2 Hz)

    // --- Symbol-synchronisation signal (PN spread signal at ~1378 Hz) ---
    PN_CYCLE     : 63,
    PN_CHIPWIDTH : 32,      // samples per chip → chip rate 44100/32 = 1378.125 Hz
    PN_GENERATOR : 11,      // seed for M-sequence (Code13)
    PN_MAXBIT    : 0x40,
    PN_XORBIT    : 0x43,    // x^6 + x + 1

    // --- Data-frame synchronisation (BCH(31,6) cyclic codeword on sync bin) ---
    BCH_SINGLE : [0,0,0,0,0,1,1,1,0,0,1,0,0,0,1,0,1,0,1,1,1,1,0,1,1,0,1,0,0,1,1],
    BCH_MULTI  : [0,0,0,0,1,0,0,1,0,1,1,0,0,1,1,1,1,1,0,0,0,1,1,0,1,1,1,0,1,0,1],

    // --- Channel coding (CRC + convolutional) ---
    INFO_LENGTH   : 360,                 // raw information bits
    CRC_BITS      : 7,                   // x^7 + x + 1
    CRC_POLY      : [1,0,0,0,0,0,1,1],
    CONV_K        : 6,                   // constraint length
    CONV_TAIL     : 5,                   // K-1 zero-padding
    CONV_RATE_INV : 3,                   // rate = 1/3
    DATA_LENGTH   : 372,                 // 360 + 7 + 5
    CODE_LENGTH   : 1116,                // 372 * 3 = 36 * 31  ✓
    CONV_G        : [
        [1,0,0,1,1,1],   // 1 + D^3 + D^4 + D^5
        [1,0,1,0,1,1],   // 1 + D^2 + D^4 + D^5
        [1,1,1,1,0,1],   // 1 + D + D^2 + D^3 + D^5
    ],
    N_INTERLEAVE : 31,                   // interleave-2 stride

    // --- Data-frame payload ---
    DATA_SIZE    : 45,                   // one data-frame = 45 bytes (header + payload)
    MDF_PSIZE    : 44,                   // payload size after 1-byte header
    MAX_DATA     : 7,
    MAX_FEC      : 7,

    // --- Amplitude (dBFS) ---
    CARRIER_DB   : -38,   // recommended min -70 dBFS; we use more headroom for phone mics
    SYNC_DB      : -42,   // slightly quieter than carriers (below frequency masking)
});

// -----------------------------------------------------------------------------
// GF(2) helpers
// -----------------------------------------------------------------------------
const xor = (a, b) => a ^ b;

// =============================================================================
// 5.4  Channel coding — CRC-7
// =============================================================================
function crcEncode(info) {
    const L = OFDM.INFO_LENGTH, C = OFDM.CRC_BITS;
    const out = new Uint8Array(L + C);
    const crc = new Uint8Array(L + C);
    for (let i = 0; i < L; i++) { out[i] = info[i]; crc[i] = info[i]; }
    for (let i = 0; i < L; i++) {
        if (crc[i]) for (let j = 0; j <= C; j++) crc[i + j] = xor(crc[i + j], OFDM.CRC_POLY[j]);
    }
    for (let i = L; i < L + C; i++) out[i] = crc[i];
    return out;
}

// =============================================================================
// 5.4  Convolutional encoder (K=6, rate 1/3) — matches Code9
// =============================================================================
function convEncode(data) {
    const { CONV_K, CONV_RATE_INV, CONV_G, DATA_LENGTH, CODE_LENGTH } = OFDM;
    const registers = new Uint8Array(CONV_K);
    const code = new Uint8Array(CODE_LENGTH);
    for (let i = 0; i < DATA_LENGTH; i++) {
        for (let j = CONV_K - 1; j > 0; j--) registers[j] = registers[j - 1];
        registers[0] = data[i];
        for (let k = 0; k < CONV_RATE_INV; k++) {
            let e = 0;
            for (let j = 0; j < CONV_K; j++) e ^= registers[j] & CONV_G[k][j];
            code[i * CONV_RATE_INV + k] = e;
        }
    }
    return code;
}

// =============================================================================
// 5.5  Interleave — Code11 (interleave-1 → interleave-2)
// =============================================================================
function interleave(code) {
    const L = OFDM.CODE_LENGTH;
    const t1 = new Uint8Array(L);
    // interleave-1: odd index → tail, even → head
    for (let i = 0; i < L; i++) {
        if (i & 1)  t1[L - 1 - (i >> 1)] = code[i];
        else        t1[i >> 1]           = code[i];
    }
    // interleave-2: stride = N_INTERLEAVE = 31
    const t2 = new Uint8Array(L);
    let m = 0, n = 0;
    for (let i = 0; i < L; i++) {
        t2[m + n] = t1[i];
        m += OFDM.N_INTERLEAVE;
        if (m >= L) { m = 0; n++; }
    }
    return t2;
}

// =============================================================================
// 5.2  Source coding (JIS X 0208 → UTF-8 bytes → bit stream)
// NOTE: for simplicity we use UTF-8. The payload area is MDF_PSIZE (44 B) or
// DATA_SIZE (45 B) in single-frame mode.
// =============================================================================
function strToBits(str, bitLen) {
    const enc   = new TextEncoder();
    const bytes = enc.encode(str);
    if (bytes.length * 8 > bitLen) {
        throw new Error(`Message too long: ${bytes.length} bytes > ${bitLen / 8} max`);
    }
    const bits = new Uint8Array(bitLen);
    for (let i = 0; i < bytes.length; i++) {
        for (let b = 0; b < 8; b++) {
            // MSB-first matches poly2data convention in Code21
            bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
        }
    }
    return bits;
}

// =============================================================================
// 5.3  Data-frame splitter — single-frame mode only (no Reed–Solomon needed)
// For multi-frame + RS, see the commentary in encodeMultiFrame() below.
// =============================================================================
function buildInfoBits(message) {
    // Single-frame mode: 45 bytes = 360 bits fit exactly in INFO_LENGTH
    // No per-frame header (spec §5.6: single-frame mode has no header)
    return strToBits(message, OFDM.INFO_LENGTH);
}

// =============================================================================
// 5.6  Data-frame synchronisation signal — BCH codeword on sync sub-carrier
// Returns the 31-bit cyclic codeword that rides bin 148 (D-BPSK differential)
// =============================================================================
function dataSyncCode(multiFrame = false) {
    return multiFrame ? OFDM.BCH_MULTI : OFDM.BCH_SINGLE;
}

// =============================================================================
// 5.11  Symbol-synchronisation signal  (Code13: pngen + syncgen)
// Generates a full FRAME_SAMPLES-long waveform (zero-padded at the tail).
// =============================================================================
function generatePN() {
    let shift = OFDM.PN_GENERATOR;
    const pn = new Uint8Array(OFDM.PN_CYCLE);
    for (let i = 0; i < OFDM.PN_CYCLE; i++) {
        pn[i] = shift & 1;
        shift <<= 1;
        if (shift & OFDM.PN_MAXBIT) shift ^= OFDM.PN_XORBIT;
    }
    return pn;
}

function generateSymbolSyncWaveform() {
    const xn = new Float32Array(OFDM.FRAME_SAMPLES);
    const pn = generatePN();
    const w  = (2 * Math.PI) / OFDM.PN_CHIPWIDTH;
    for (let i = 0; i < OFDM.PN_CYCLE; i++) {
        const sign = pn[i] ? 1 : -1;
        for (let j = 0; j < OFDM.PN_CHIPWIDTH; j++) {
            xn[i * OFDM.PN_CHIPWIDTH + j] = sign * Math.sin(w * j);
        }
    }
    // remaining 2032 - 63*32 = 16 samples stay at zero (spec: Fsmp=2032, PN=2016)
    return xn;
}

// =============================================================================
// 5.8  OFDM modulation — D-BPSK on 37 sub-carriers (1 sync + 36 data),
//       then IFFT of length 1024 → 1 OFDM data symbol.
//       After that we prepend the 800-sample cyclic prefix.
// =============================================================================

// In-place complex IFFT (radix-2).  re/im are arrays of length N (power of 2).
function ifft(re, im) {
    const N = re.length;
    // bit-reversal
    for (let i = 1, j = 0; i < N; i++) {
        let bit = N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }
    // Cooley–Tukey with +j rotation (inverse)
    for (let len = 2; len <= N; len <<= 1) {
        const ang = (2 * Math.PI) / len; // + sign → inverse
        const wr0 = Math.cos(ang), wi0 = Math.sin(ang);
        for (let i = 0; i < N; i += len) {
            let wr = 1, wi = 0;
            for (let k = 0; k < len / 2; k++) {
                const ur = re[i + k], ui = im[i + k];
                const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
                const vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
                re[i + k]              = ur + vr;
                im[i + k]              = ui + vi;
                re[i + k + len / 2]    = ur - vr;
                im[i + k + len / 2]    = ui - vi;
                const nwr = wr * wr0 - wi * wi0;
                const nwi = wr * wi0 + wi * wr0;
                wr = nwr; wi = nwi;
            }
        }
    }
    for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}

/**
 * Build a single OFDM data symbol (SYMBOL_SAMPLES = 1024 real samples).
 * phases[k]  : absolute phase of carrier k (0..36) – k=0 is the sync bin,
 *              k=1..36 are data carriers mapped to bins SYNC_BIN+1..SYNC_BIN+36.
 * amps[k]    : amplitude of carrier k (linear).
 */
function modulateOneSymbol(phases, amps) {
    const N = OFDM.SYMBOL_SAMPLES;
    const re = new Float32Array(N);
    const im = new Float32Array(N);
    for (let k = 0; k <= OFDM.N_BAND; k++) {
        const bin = OFDM.SYNC_BIN + k;
        const a   = amps[k];
        const ph  = phases[k];
        // positive-frequency bin
        re[bin] = (a * Math.cos(ph)) / 2;
        im[bin] = (a * Math.sin(ph)) / 2;
        // conjugate at N-bin to keep the time-domain signal real
        re[N - bin] =  re[bin];
        im[N - bin] = -im[bin];
    }
    ifft(re, im);
    // return real part, scaled by N (IFFT divided by N already) → reverse that
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) out[i] = re[i] * N;
    return out;
}

// =============================================================================
// 5.9  Guard-interval generation: cyclic-prefix of 800 samples + 208-sample
//       back-GI (copy of symbol front) for cross-fade with the next frame.
// =============================================================================
function addGuardInterval(symbol1024) {
    const out = new Float32Array(OFDM.FRAME_SAMPLES);
    const N   = OFDM.SYMBOL_SAMPLES;
    const G   = OFDM.GUARD_SAMPLES;
    const S   = OFDM.SMOOTH_SAMPLES;
    // [0, G)           : cyclic prefix (copy of symbol tail)
    // [G, G+N)         : OFDM data symbol
    // [G+N, G+N+S)     : back-GI (copy of symbol head) — for cross-fade
    for (let i = 0; i < G; i++) out[i] = symbol1024[N - G + i];
    for (let i = 0; i < N; i++) out[G + i] = symbol1024[i];
    for (let i = 0; i < S; i++) out[G + N + i] = symbol1024[i];
    return out;
}

// =============================================================================
// 5.11 symbol-sync waveform embedded in the low-band portion of the frame
// =============================================================================
function mixSymbolSync(frameSamples, pnWave, amp) {
    // Simple additive mix — real-world encoder would band-limit to the low
    // frequencies, but the PN waveform itself is narrow-band around 1378 Hz
    // and does not collide with the 6.4–8 kHz data band.
    for (let i = 0; i < frameSamples.length; i++) {
        frameSamples[i] += amp * pnWave[i];
    }
}

// =============================================================================
// 5.12  BEF (band-elimination filter) — remove 6.4–8 kHz from original audio
// =============================================================================
// Simple linear-phase FIR (windowed-sinc), length 127 taps (Ntap in Code20)
function makeBEF(fs = 44100, fLow = 6300, fHigh = 8100, taps = 127) {
    const h = new Float32Array(taps);
    const M = (taps - 1) / 2;
    const wLow  = 2 * Math.PI * fLow  / fs;
    const wHigh = 2 * Math.PI * fHigh / fs;
    for (let n = 0; n < taps; n++) {
        const k = n - M;
        let v;
        if (k === 0) {
            v = 1 - (fHigh - fLow) * 2 / fs;
        } else {
            v = (Math.sin(wLow * k) - Math.sin(wHigh * k)) / (Math.PI * k);
        }
        // Hamming window
        const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * n / (taps - 1));
        h[n] = v * w;
    }
    return h;
}

function convolveFIR(x, h) {
    const N = x.length, M = h.length;
    const y = new Float32Array(N);
    const half = (M - 1) >> 1;
    for (let n = 0; n < N; n++) {
        let s = 0;
        for (let k = 0; k < M; k++) {
            const idx = n - k + half;
            if (idx >= 0 && idx < N) s += h[k] * x[idx];
        }
        y[n] = s;
    }
    return y;
}

// =============================================================================
// Top-level encoder:  text  →  PCM (Float32) audio buffer, single-frame mode
// =============================================================================
function encodeSingleFrame(message, options = {}) {
    const carrierAmp = options.carrierAmp ?? Math.pow(10, OFDM.CARRIER_DB / 20);
    const syncAmp    = options.syncAmp    ?? Math.pow(10, OFDM.SYNC_DB    / 20);
    const repeats    = options.repeats    ?? 3;   // repeat the whole 31-frame block

    // --- Source coding + CRC + convolutional + interleave -------------------
    const infoBits  = buildInfoBits(message);          // 360 bits
    const crcBits   = crcEncode(infoBits);             // 367 bits
    const tailBits  = new Uint8Array(OFDM.DATA_LENGTH);
    tailBits.set(crcBits);                             // 367 + 5(tail=0) = 372
    const codedBits = convEncode(tailBits);            // 1116 bits
    const interBits = interleave(codedBits);           // 1116 bits after π-1, π-2

    // --- Data-frame sync codeword (31 bits, bin 148, D-BPSK) ----------------
    const syncCode = dataSyncCode(false);              // single-frame codeword

    // --- Allocate bit-matrix: [Nframe=31][Nband+1=37] -----------------------
    // bitMatrix[t][k]: bit to be D-BPSK-modulated on carrier k at symbol t
    //   k=0 → sync-bin (bin 148)       uses syncCode[t]
    //   k=1..36 → data carriers        uses interBits[t*36 + (k-1)]
    const bitMatrix = [];
    for (let t = 0; t < OFDM.N_FRAME; t++) {
        const row = new Uint8Array(OFDM.N_BAND + 1);
        row[0] = syncCode[t];
        for (let k = 0; k < OFDM.N_BAND; k++) {
            row[k + 1] = interBits[t * OFDM.N_BAND + k];
        }
        bitMatrix.push(row);
    }

    // --- D-BPSK phase accumulation ------------------------------------------
    // Starting absolute phases (random — spec §5.8 says first symbol may be
    // arbitrary). We use 0 for determinism.
    let prevPhase = new Float32Array(OFDM.N_BAND + 1);   // all zeros

    // --- Pre-compute symbol-sync waveform (same for every frame) ------------
    const pnWave = generateSymbolSyncWaveform();

    // --- Per-frame amplitudes (flat spectrum in the data band) --------------
    const amps = new Float32Array(OFDM.N_BAND + 1);
    amps.fill(carrierAmp);
    amps[0] = carrierAmp;  // sync bin: same amplitude class as data carriers

    // --- Generate one data-block = 1 reference symbol + 31 OFDM frames ----
    // The first symbol carries no data (arbitrary bits per spec §5.8) and acts
    // as the D-BPSK phase reference. The receiver reads it first, then decodes
    // the following 31 symbols relative to it.
    const NFrames = OFDM.N_FRAME + 1;          // 32
    const blockLen = OFDM.FRAME_SAMPLES * NFrames;
    const block    = new Float32Array(blockLen);

    // Reference symbol: use bit=1 for every carrier (keeps phases at 0)
    const refPhases = new Float32Array(OFDM.N_BAND + 1);  // all zeros
    {
        const sym    = modulateOneSymbol(refPhases, amps);
        const frame  = addGuardInterval(sym);
        mixSymbolSync(frame, pnWave, syncAmp);
        block.set(frame, 0);
    }
    prevPhase = refPhases;

    for (let t = 0; t < OFDM.N_FRAME; t++) {
        // D-BPSK: bit 1 → same phase, bit 0 → π-shifted phase
        const phases = new Float32Array(OFDM.N_BAND + 1);
        for (let k = 0; k <= OFDM.N_BAND; k++) {
            phases[k] = bitMatrix[t][k] ? prevPhase[k] : prevPhase[k] + Math.PI;
        }
        prevPhase = phases;

        const sym    = modulateOneSymbol(phases, amps);
        const frame  = addGuardInterval(sym);
        mixSymbolSync(frame, pnWave, syncAmp);

        // Data frames go AFTER the reference frame (offset by +1 frame)
        block.set(frame, (t + 1) * OFDM.FRAME_SAMPLES);
    }

    // Cross-fade between frames: apply raised-cosine cross-fade to the back-GI
    // of frame t and the front 208 samples of frame t+1 (spec §5.9)
    // (Optional refinement — left as simple concat here for clarity.)

    // --- Repeat the block so the receiver can latch any copy ----------------
    const total = new Float32Array(blockLen * repeats);
    for (let r = 0; r < repeats; r++) total.set(block, r * blockLen);

    return total;
}

// =============================================================================
// Mix with original audio (optional)
// =============================================================================
function mixWithAudio(ofdmSignal, origAudio, options = {}) {
    const befTaps = options.befTaps ?? 127;
    const h = makeBEF(OFDM.SAMPLE_RATE, 6300, 8100, befTaps);

    const N   = Math.max(ofdmSignal.length, origAudio.length);
    const src = new Float32Array(N);
    src.set(origAudio);
    const filtered = convolveFIR(src, h);

    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) {
        out[i] = filtered[i] + (i < ofdmSignal.length ? ofdmSignal[i] : 0);
        // soft limiter
        if (out[i] >  0.99) out[i] =  0.99;
        if (out[i] < -0.99) out[i] = -0.99;
    }
    return out;
}

// =============================================================================
// WAV file writer (16-bit PCM, mono, 44.1 kHz)
// =============================================================================
function floatToWav(float32, sampleRate = OFDM.SAMPLE_RATE) {
    const N = float32.length;
    const buf = new ArrayBuffer(44 + N * 2);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + N * 2, true);
    writeStr(8, 'WAVE'); writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);                 // PCM
    view.setUint16(22, 1, true);                 // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, N * 2, true);
    let off = 44;
    for (let i = 0; i < N; i++) {
        let s = Math.max(-1, Math.min(1, float32[i]));
        view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
    }
    return new Blob([buf], { type: 'audio/wav' });
}

// Export for browser
if (typeof window !== 'undefined') {
    window.AcousticOFDM = {
        OFDM, encodeSingleFrame, mixWithAudio, floatToWav,
        generatePN, generateSymbolSyncWaveform,
        // low-level (exposed for debugging / receiver-side reuse)
        crcEncode, convEncode, interleave, dataSyncCode,
        modulateOneSymbol, addGuardInterval,
        makeBEF, convolveFIR,
    };
}
