// =============================================================
//  Receiver UI controller (mobile)
// =============================================================
(() => {
    const $ = id => document.getElementById(id);
    const listenBtn   = $('listenBtn');
    const statusStrip = $('statusStrip');
    const statusText  = $('statusText');
    const statusCtr   = $('statusCounter');
    const mRms        = $('mRms');
    const mAtt        = $('mAtt');
    const mDec        = $('mDec');
    const inbox       = $('inbox');
    const specCv      = $('specCv'), specCx = specCv.getContext('2d');
    const lvlCv       = $('lvlCv'),  lvlCx  = lvlCv.getContext('2d');

    let rx = null;
    let isListening = false;
    let attempts = 0, successes = 0;
    const levelHistory = new Float32Array(200);
    let levelHead = 0;
    let lastSpectrum = null;

    // -----------------------------------------------------------
    // Setup canvases to match device pixel ratio
    // -----------------------------------------------------------
    function setupCanvas(cv) {
        const dpr = window.devicePixelRatio || 1;
        const rect = cv.getBoundingClientRect();
        cv.width  = Math.round(rect.width  * dpr);
        cv.height = Math.round(rect.height * dpr);
        cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
        return rect;
    }
    let specRect, lvlRect;
    function reflow() {
        specRect = setupCanvas(specCv);
        lvlRect  = setupCanvas(lvlCv);
        drawSpectrum();
        drawLevelHistory();
    }
    window.addEventListener('resize', reflow);
    // initial layout (run after fonts / layout settle)
    requestAnimationFrame(reflow);

    // -----------------------------------------------------------
    // Status / counters
    // -----------------------------------------------------------
    function setStatus(text, klass) {
        statusText.textContent = text;
        statusStrip.className = 'status-strip' + (klass ? ` ${klass}` : '');
    }
    function bump(att, dec) {
        attempts  = att;
        successes = dec;
        statusCtr.textContent = `${dec} / ${att}`;
        mAtt.textContent = att;
        mDec.textContent = dec;
    }

    // -----------------------------------------------------------
    // Inbox rendering
    // -----------------------------------------------------------
    function addMessage(msg, meta = '') {
        // clear the "empty" state if present
        const empty = inbox.querySelector('.empty');
        if (empty) empty.remove();

        const li = document.createElement('li');
        const msgDiv = document.createElement('div');
        msgDiv.className = 'msg';

        // If the payload looks like a URL, make it a clickable link
        const urlMatch = msg.match(/^(https?:\/\/\S+)/i);
        if (urlMatch) {
            const a = document.createElement('a');
            a.href = urlMatch[1];
            a.textContent = msg;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.style.color = 'var(--accent-2)';
            a.style.textDecoration = 'underline';
            msgDiv.appendChild(a);
        } else {
            msgDiv.textContent = msg;
        }

        const metaDiv = document.createElement('div');
        metaDiv.className = 'meta';
        const time = new Date().toLocaleTimeString('ja-JP', { hour12: false });
        metaDiv.innerHTML = `<span>${time}</span><span>${meta}</span>`;

        li.appendChild(msgDiv);
        li.appendChild(metaDiv);
        inbox.prepend(li);

        // Vibrate on successful decode (if supported)
        if (navigator.vibrate) navigator.vibrate([30, 30, 30]);
    }

    // -----------------------------------------------------------
    // Canvas drawing
    // -----------------------------------------------------------
    function drawSpectrum() {
        if (!specRect) return;
        const W = specRect.width, H = specRect.height;
        specCx.clearRect(0, 0, W, H);

        if (!lastSpectrum) {
            specCx.fillStyle = '#3a3428';
            specCx.font = '10px JetBrains Mono, monospace';
            specCx.fillText('waiting for audio…', 10, H / 2);
            return;
        }

        // Show bins 100..300 (≈ 4.3 – 12.9 kHz) so OFDM band (bins 148..184) is centred.
        const N = lastSpectrum.length * 2;   // implied FFT size (we stored N/2 bins)
        const binStart = 100;
        const binEnd   = 300;
        const nBins = binEnd - binStart;
        const barW = W / nBins;

        for (let i = 0; i < nBins; i++) {
            const bin = binStart + i;
            const mag = lastSpectrum[bin] || 0;
            const db  = 20 * Math.log10(mag + 1e-9);
            const h   = Math.max(1, Math.min(H - 2, ((db + 80) / 80) * H));
            // Colour: data band (148..184) in amber, rest dim
            const inBand = bin >= 148 && bin <= 184;
            specCx.fillStyle = inBand ? '#d8a03a' : '#3a3428';
            specCx.fillRect(i * barW, H - h, Math.ceil(barW), h);
        }

        // Band markers
        specCx.strokeStyle = 'rgba(160, 56, 32, 0.7)';
        specCx.lineWidth = 1;
        specCx.setLineDash([3, 3]);
        const xLow  = (148 - binStart) * barW;
        const xHigh = (184 - binStart) * barW;
        specCx.beginPath(); specCx.moveTo(xLow,  0); specCx.lineTo(xLow,  H); specCx.stroke();
        specCx.beginPath(); specCx.moveTo(xHigh, 0); specCx.lineTo(xHigh, H); specCx.stroke();
        specCx.setLineDash([]);

        // Labels
        specCx.fillStyle = '#efe7d8';
        specCx.font = '9px JetBrains Mono, monospace';
        specCx.fillText('6.4k', Math.max(4, xLow - 12), 10);
        specCx.fillText('7.9k', Math.min(W - 26, xHigh + 2), 10);
    }

    function drawLevelHistory() {
        if (!lvlRect) return;
        const W = lvlRect.width, H = lvlRect.height;
        lvlCx.clearRect(0, 0, W, H);

        // baseline
        lvlCx.strokeStyle = '#3a3428';
        lvlCx.beginPath(); lvlCx.moveTo(0, H - 1); lvlCx.lineTo(W, H - 1); lvlCx.stroke();

        // plot
        lvlCx.strokeStyle = '#d8a03a';
        lvlCx.lineWidth = 1.5;
        lvlCx.beginPath();
        const N = levelHistory.length;
        for (let i = 0; i < N; i++) {
            const idx = (levelHead + i) % N;
            const v = Math.min(1, levelHistory[idx] * 4);        // scale for visibility
            const x = (i / (N - 1)) * W;
            const y = H - 1 - v * (H - 2);
            if (i === 0) lvlCx.moveTo(x, y); else lvlCx.lineTo(x, y);
        }
        lvlCx.stroke();
    }

    // -----------------------------------------------------------
    // Receiver callbacks
    // -----------------------------------------------------------
    function onLevel(rms) {
        levelHistory[levelHead] = rms;
        levelHead = (levelHead + 1) % levelHistory.length;
        mRms.textContent = rms > 0.0001
            ? (20 * Math.log10(rms)).toFixed(1) + ' dBFS'
            : '—';
    }
    function onSpectrum(mags) { lastSpectrum = mags; }
    function onStatus(txt, klass) {
        setStatus(txt, klass);
        // Parse counters from status strings that end with "N/M"
        const m = txt.match(/(\d+)\s*\/\s*(\d+)/);
        if (m) bump(parseInt(m[2]), parseInt(m[1]));
    }
    function onMessage(msg, conf) {
        addMessage(msg, `conf ${conf ? conf.toFixed(0) : '—'}`);
    }

    // -----------------------------------------------------------
    // Render loop (keeps canvases smooth even without events)
    // -----------------------------------------------------------
    function tick() {
        drawSpectrum();
        drawLevelHistory();
        requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);

    // -----------------------------------------------------------
    // Button handler
    // -----------------------------------------------------------
    async function startListening() {
        try {
            rx = new window.AcousticOFDMReceiver({
                onLevel, onSpectrum, onStatus, onMessage,
            });
            await rx.start();
            isListening = true;
            listenBtn.classList.add('on');
            listenBtn.innerHTML = 'Tap to stop<span class="jp-label">停止</span>';
            // hide hint once we are listening successfully
            const hint = $('hintBox');
            if (hint) hint.style.display = 'none';
        } catch (err) {
            setStatus(err.message || 'mic error', 'error');
            isListening = false;
            rx = null;
        }
    }
    function stopListening() {
        if (rx) { rx.stop(); rx = null; }
        isListening = false;
        listenBtn.classList.remove('on');
        listenBtn.innerHTML = 'Tap to listen<span class="jp-label">聴く</span>';
        setStatus('stopped — tap to resume', 'off');
    }
    listenBtn.addEventListener('click', () => {
        if (isListening) stopListening();
        else             startListening();
    });

    // Warn iOS users that Safari requires a user gesture to open AudioContext
    if (/iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream) {
        const hint = $('hintBox');
        if (hint) {
            hint.innerHTML += '<br><strong>iOS.</strong> Safari でのみ動作します。Chrome for iOS ではマイク入力が制限されます。';
        }
    }
})();
