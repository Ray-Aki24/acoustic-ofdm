/* ==========================================================================
 * Acoustic OFDM Decoder (Receiver-side library)
 * Based on: 音響OFDM 技術仕様 Ver.1.00 (NTT DOCOMO, 2009)
 *
 * Assumes the OFDM parameters defined in ofdm-encoder.js are available on
 * window.AcousticOFDM.OFDM .
 *
 * Pipeline:
 *   mic input (44.1 kHz)
 *     → BPF  (low-pass ~8 kHz) to isolate OFDM + sync
 *     → symbol-sync   (correlation with PN waveform)  — 5.11
 *     → per-OFDM-frame FFT on the 1024-sample symbol region — 5.13
 *     → extract 37 sub-carrier bins (bin 148..184) per frame
 *     → D-BPSK soft demodulation  (Re[z_n · conj(z_{n-1})]) — 5.13
 *     → data-frame sync  (BCH(31,6) decode of the sync-bin stream) — 5.6
 *     → de-interleave  (π2⁻¹ then π1⁻¹)  — 5.5
 *     → soft-decision Viterbi  (K=6, rate 1/3)  — 5.4
 *     → strip tail  + CRC-7 check                 — 5.4
 *     → bytes → UTF-8 message                     — 5.2
 * ========================================================================== */

(function () {
    const OFDM = window.AcousticOFDM.OFDM;

    // ==================================================================
    // FFT (in-place radix-2, forward transform)
    // ==================================================================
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

    // ==================================================================
    // 5.11  Symbol synchronisation — correlation with the M-sequence PN
    //        (mirrors Code14 symbol_sync)
    // Finds the offset (0..FRAME_SAMPLES-1) where a PN cycle starts
    // within one 2032-sample window.
    // ==================================================================
    function findSymbolSyncOffset(samples, startIndex) {
        const F = OFDM.FRAME_SAMPLES;
        const CHIP = OFDM.PN_CHIPWIDTH;
        const CYC  = OFDM.PN_CYCLE;
        const pn   = window.AcousticOFDM.generatePN();

        // Correlate against the PN pattern across 2 frames to accumulate
        const sum = new Float32Array(F);
        const nFrames = 2;
        for (let frm = 0; frm < nFrames; frm++) {
            for (let j = 0; j < F; j++) {
                let acc = 0;
                let n = startIndex + frm * F + j;
                for (let k = 0; k < CYC; k++) {
                    const v = samples[n] || 0;
                    acc += pn[k] ? v : -v;
                    n += CHIP;
                }
                sum[j] += acc;
            }
        }
        // Edge detector: diff of adjacent half-chip groups (matches Code14)
        const tw = CHIP / 2;
        let maxVal = -Infinity, off = 0;
        for (let i = 0; i < F; i++) {
            const next = (i + tw) % F;
            const v = sum[i] - sum[next];
            if (v > maxVal) { maxVal = v; off = i; }
        }
        off = (off + F - (tw / 2)) % F;
        return { offset: Math.round(off), confidence: maxVal };
    }

    // ==================================================================
    // 5.13  OFDM demodulation + D-BPSK soft-decision
    // Given a (31+1)-frame window aligned to symbol-sync, extract:
    //   - sync-bin D-BPSK decisions for 31 symbols (0/1)
    //   - 36×31 = 1116 soft values for data carriers
    // ==================================================================
    function demodulateFrame(samples, startIdx) {
        const F = OFDM.FRAME_SAMPLES;
        const N = OFDM.SYMBOL_SAMPLES;
        const G = OFDM.GUARD_SAMPLES;
        const nBand = OFDM.N_BAND;
        const syncBin = OFDM.SYNC_BIN;

        // Reference phase from the first OFDM symbol (used as D-BPSK ref)
        const re = new Float32Array(N), im = new Float32Array(N);
        for (let i = 0; i < N; i++) re[i] = samples[startIdx + G + i] || 0;
        fft(re, im);
        let rePrevSync = re[syncBin], imPrevSync = im[syncBin];
        const rePrev = new Float32Array(nBand);
        const imPrev = new Float32Array(nBand);
        for (let k = 0; k < nBand; k++) {
            rePrev[k] = re[syncBin + 1 + k];
            imPrev[k] = im[syncBin + 1 + k];
        }

        const syncBits = new Uint8Array(OFDM.N_FRAME);
        const soft     = new Float32Array(OFDM.CODE_LENGTH);
        let pos = 0;

        for (let t = 0; t < OFDM.N_FRAME; t++) {
            const frameStart = startIdx + (t + 1) * F;
            re.fill(0); im.fill(0);
            for (let i = 0; i < N; i++) re[i] = samples[frameStart + G + i] || 0;
            fft(re, im);

            // D-BPSK on sync-bin: decision = Re[z_n · conj(z_{n-1})]
            let valf = rePrevSync * re[syncBin] + imPrevSync * im[syncBin];
            syncBits[t] = valf > 0 ? 1 : 0;
            rePrevSync = re[syncBin];
            imPrevSync = im[syncBin];

            for (let k = 0; k < nBand; k++) {
                const bin = syncBin + 1 + k;
                valf = rePrev[k] * re[bin] + imPrev[k] * im[bin];
                // Soft value: log-magnitude preserving sign (mirrors Code21)
                let sv;
                if (valf > 0) sv = Math.max(-10, Math.log10(valf + 1e-12));
                else          sv = Math.min( 10, -Math.log10(-valf + 1e-12));
                soft[pos + k] = sv;
                rePrev[k] = re[bin];
                imPrev[k] = im[bin];
            }
            pos += nBand;
        }
        return { syncBits, soft };
    }

    // ==================================================================
    // 5.5  De-interleave — inverse of interleave-1 and interleave-2
    //      Operates on soft values (Float32Array).
    // ==================================================================
    function deinterleaveSoft(code) {
        const L = OFDM.CODE_LENGTH;
        // inverse of interleave-2
        const t1 = new Float32Array(L);
        let m = 0, n = 0;
        for (let i = 0; i < L; i++) {
            t1[i] = code[m + n];
            m += OFDM.N_INTERLEAVE;
            if (m >= L) { m = 0; n++; }
        }
        // inverse of interleave-1
        const t2 = new Float32Array(L);
        for (let i = 0; i < L; i++) {
            if (i & 1) t2[i] = t1[L - 1 - (i >> 1)];
            else       t2[i] = t1[i >> 1];
        }
        return t2;
    }

    // ==================================================================
    // 5.4  Soft-decision Viterbi  (K=6, rate 1/3)  — mirrors Code10
    //
    // The encoder in Code9 puts the NEW input bit into registers[0], and then
    // exclusive[k] XORs each register with g[k][.] where g[k][0] multiplies
    // the NEW bit and g[k][K-1] the OLDEST.
    // The decoder here maintains a state of the PREVIOUS (K-1)=5 bits, the
    // new branch bit is the input, and the next state shifts in the new bit.
    // ==================================================================
    function viterbiDecodeSoft(soft) {
        const K = OFDM.CONV_K;
        const R = OFDM.CONV_RATE_INV;
        const NSTATES = 1 << (K - 1);   // 32
        const DATA_LEN = OFDM.DATA_LENGTH;
        const G = OFDM.CONV_G;

        // Pre-compute the R output bits for every (state, input-bit) combo.
        // state holds registers[1..K-1] (the old bits).
        // If the new bit is `b`, then registers[0]=b, registers[i] = state-bit(i-1)
        // Output bit k = XOR_j  registers[j] & G[k][j].
        const outTab = new Uint8Array(NSTATES * 2 * R);
        const nextTab = new Uint8Array(NSTATES * 2);
        for (let s = 0; s < NSTATES; s++) {
            for (let b = 0; b < 2; b++) {
                // registers: [b,  s&1,  (s>>1)&1, (s>>2)&1, (s>>3)&1, (s>>4)&1]
                const regs = [b, s & 1, (s >> 1) & 1, (s >> 2) & 1, (s >> 3) & 1, (s >> 4) & 1];
                for (let k = 0; k < R; k++) {
                    let o = 0;
                    for (let j = 0; j < K; j++) o ^= regs[j] & G[k][j];
                    outTab[(s * 2 + b) * R + k] = o;
                }
                // next state: shift in b at the bottom, drop oldest
                //   new state bits = [b, old-s-bits[0..K-3]] ⇒ (s << 1) | b, masked
                const ns = ((s << 1) | b) & (NSTATES - 1);
                nextTab[s * 2 + b] = ns;
            }
        }

        // DP: path metric per state; path-memory stores the chosen predecessor bit
        const INF = -1e18;
        let pm      = new Float64Array(NSTATES);
        let pmNext  = new Float64Array(NSTATES);
        pm.fill(INF);
        pm[0] = 0;
        // path[i][s] = { prevState, inputBit }  — encoded as  prevState*2 + bit
        const path = new Uint8Array(DATA_LEN * NSTATES);

        for (let i = 0; i < DATA_LEN; i++) {
            pmNext.fill(INF);
            const base = i * R;
            // For every PREVIOUS state s and input b, compute branch metric then
            // update the next state.
            for (let s = 0; s < NSTATES; s++) {
                if (pm[s] === INF) continue;
                for (let b = 0; b < 2; b++) {
                    const oIdx = (s * 2 + b) * R;
                    // branch metric = sum_k  (o_k ? +soft : -soft)
                    let bm = 0;
                    for (let k = 0; k < R; k++) {
                        bm += outTab[oIdx + k] ? soft[base + k] : -soft[base + k];
                    }
                    const ns = nextTab[s * 2 + b];
                    const nm = pm[s] + bm;
                    if (nm > pmNext[ns]) {
                        pmNext[ns] = nm;
                        path[i * NSTATES + ns] = (s << 1) | b;
                    }
                }
            }
            const t = pm; pm = pmNext; pmNext = t;
        }

        // Traceback from the best final state (encoder tail forces state=0)
        let best = 0, bestV = pm[0];
        for (let s = 1; s < NSTATES; s++) if (pm[s] > bestV) { bestV = pm[s]; best = s; }

        const data = new Uint8Array(DATA_LEN);
        let s = best;
        for (let i = DATA_LEN - 1; i >= 0; i--) {
            const p = path[i * NSTATES + s];
            const prev = p >> 1;
            const bit  = p & 1;
            data[i] = bit;
            s = prev;
        }
        return data;
    }

    // ==================================================================
    // 5.4  CRC-7 check (mirrors Code8 crc_decode)
    // ==================================================================
    function crcDecode(data) {
        // Mirrors Code8: copy info part to info[] and crc[], run polynomial
        // division on crc[] (which only has nonzero content in [0..L)), then
        // compare the generated remainder crc[L..L+C) against data[L..L+C).
        const L = OFDM.INFO_LENGTH;
        const C = OFDM.CRC_BITS;
        const crc = new Uint8Array(L + C);
        // initialise: information bits only; CRC region stays zero
        for (let i = 0; i < L; i++) crc[i] = data[i];
        for (let i = 0; i < L; i++) {
            if (crc[i]) for (let j = 0; j <= C; j++) crc[i + j] ^= OFDM.CRC_POLY[j];
        }
        for (let i = L; i < L + C; i++) {
            if ((crc[i] ^ data[i]) !== 0) return false;
        }
        return true;
    }

    // ==================================================================
    // Bits → message
    // ==================================================================
    function bitsToMessage(info) {
        const bytes = new Uint8Array(info.length / 8);
        for (let i = 0; i < bytes.length; i++) {
            let v = 0;
            for (let b = 0; b < 8; b++) v = (v << 1) | info[i * 8 + b];
            bytes[i] = v;
        }
        // trim trailing zeros (padding) from the right — but keep internal zeros
        let end = bytes.length;
        while (end > 0 && bytes[end - 1] === 0) end--;
        try {
            return new TextDecoder('utf-8', { fatal: false })
                .decode(bytes.slice(0, end))
                .replace(/\uFFFD+$/g, '');
        } catch {
            return '';
        }
    }

    // ==================================================================
    // 5.6  Data-frame sync — find cyclic shift of the 31-bit BCH codeword
    //      For a successful lock we need exactly one of the two reference
    //      codewords (single-frame / multi-frame) to be a cyclic shift of
    //      the received stream.
    // ==================================================================
    function findFrameShift(syncBits) {
        const ref = OFDM.BCH_SINGLE;
        const N = 31;
        // Try all 31 rotations; pick the one with fewest Hamming-distance bits
        let bestShift = -1, bestDist = 999;
        for (let shift = 0; shift < N; shift++) {
            let d = 0;
            for (let i = 0; i < N; i++) if (syncBits[i] !== ref[(i + shift) % N]) d++;
            if (d < bestDist) { bestDist = d; bestShift = shift; }
        }
        return { shift: bestShift, distance: bestDist, mode: 'single' };
    }

    // ==================================================================
    // Top-level: try to decode a single data-block starting at an aligned
    // offset in the mic-captured samples. Returns `null` on failure.
    // ==================================================================
    function tryDecodeBlock(samples, blockStart) {
        // Need N_FRAME symbols after the initial reference-phase symbol, i.e.
        // (N_FRAME + 1) frames total, but we accept slightly less if caller
        // passes a tight buffer.
        if (blockStart < 0) return null;
        const needed = (OFDM.N_FRAME + 1) * OFDM.FRAME_SAMPLES;
        if (blockStart + needed > samples.length + OFDM.FRAME_SAMPLES) {
            return null;
        }

        // 1. Frame-by-frame D-BPSK demod
        const { syncBits, soft } = demodulateFrame(samples, blockStart);

        // 2. Find cyclic shift of the BCH sync codeword
        const { shift, distance } = findFrameShift(syncBits);
        if (distance > 7) return { ok: false, reason: `sync Hamming=${distance}` };

        // 3. Re-align the soft stream by the same shift
        //    (spec §5.6: sync codeword and data share the same 31-symbol block)
        const L = OFDM.CODE_LENGTH;
        const aligned = new Float32Array(L);
        for (let i = 0; i < L; i++) {
            aligned[i] = soft[((shift * OFDM.N_BAND) + i) % L];
        }

        // 4. De-interleave (π2⁻¹ then π1⁻¹)
        const deint = deinterleaveSoft(aligned);

        // 5. Soft Viterbi
        const data = viterbiDecodeSoft(deint);

        // 6. CRC check on the first 360+7 = 367 bits (ignore 5 tail bits)
        const crcOk = crcDecode(data);

        // 7. Bits → message
        const msg = bitsToMessage(data.slice(0, OFDM.INFO_LENGTH));

        return { ok: crcOk, message: msg, syncDistance: distance, shift };
    }

    // Public API
    window.AcousticOFDMDecoder = {
        findSymbolSyncOffset,
        demodulateFrame,
        deinterleaveSoft,
        viterbiDecodeSoft,
        crcDecode,
        bitsToMessage,
        findFrameShift,
        tryDecodeBlock,
    };
})();
