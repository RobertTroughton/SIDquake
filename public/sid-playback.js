// sid-playback.js - SID playback engine for SIDquake
// Wraps a WASM SID engine with AudioWorkletNode for glitch-free output.
//
// The engine is libsidplayfp + reSIDfp in sidplayfp.wasm - a full C64
// environment (real KERNAL/BASIC ROMs, cycle-exact CPU/CIA/VIC) that correctly
// plays RSID tunes, main-loop/NMI digi players and raster-timed code, with a
// nonlinear 6581 filter.

class SIDPlayback {
    constructor(bufferSize = 4096) {
        this.bufferSize = bufferSize;
        this.audioCtx = null;
        this.workletNode = null;
        this.gainNode = null;
        this.module = null;
        this.api = null;
        this.loaded = false;
        this.playing = false;
        this.volume = SIDPlayback.loadSavedVolume();
        this.speed = 1;
        this.wasmBuffer = null;
        this.wasmBufferPtr = 0;

        // Worklet queue management: keep enough audio buffered that main-thread
        // work (sorting/rendering the browser, layout, GC) can't starve the
        // audio thread. The worklet reports its fill level with each request
        // and we top up to the high-water mark, at most a few chunks per
        // task so the UI stays responsive even at high fast-forward speeds.
        // Not read: the worklet holds the threshold it asks below
        // (LOW_WATER_SAMPLES in sid-worklet-processor.js); this mirrors it.
        this.bufferLowWater = 16384;    // samples (~0.37s @ 44.1kHz)
        this.bufferHighWater = 32768;   // samples (~0.74s): fill target
        this._fillPending = false;
        this._workletBuffered = 0;
        // Sample buffers the worklet has handed back, reused instead of
        // allocating one per chunk; and how much audio it last said it held.
        this._bufferPool = [];
        this._queuedSamples = 0;
        // Length and fast-forward speed of the chunks posted since the last
        // flush, oldest first; enough of them to cover the worklet's queue.
        this._postedChunks = [];
        // The subtune the engine was just initialised on and has rendered
        // nothing of yet, or -1. Selecting it again would only re-initialise
        // the C64 to the state it is already in.
        this._freshSubtune = -1;
        // Whether the output is connected to the destination, and the timer for
        // what runs once a fade to silence ends (see _afterFadeOut).
        this._connected = false;
        this._fadeTimer = null;
        this._afterFade = null;

        // Metadata cache (avoid crossing WASM boundary every frame)
        this._title = '';
        this._author = '';
        this._copyright = '';
        this._subtunes = 0;
        this._startSong = 0;
        this._sidModel = 6581;
        this._headerModel = 6581;
        this._sidCount = 1;
        this._needsFm = false;
        this._isNTSC = false;

        this._loadAddress = 0;
        this._initAddress = 0;
        this._playAddress = 0;
        this._dataSize = 0;

        this._loadCallback = null;

        // Load-race protection: each load claims a generation number and only
        // the most recent one may touch engine state or fire the callback.
        // Loads are additionally serialized through a promise chain so two
        // overlapping loadFromArrayBuffer calls can't interleave.
        this._loadGen = 0;
        this._loadChain = Promise.resolve();
    }

    /** Volume saved from a previous session (default 1.0). */
    static loadSavedVolume() {
        try {
            const v = parseFloat(localStorage.getItem('sidquake-volume'));
            if (!isNaN(v) && v >= 0 && v <= 1) return v;
        } catch (e) { /* no localStorage */ }
        return 1.0;
    }

    /** Lazy-load and instantiate the libsidplayfp module (public/sidplayfp.js). */
    static _loadFPModule() {
        if (!window._sidplayfpModulePromise) {
            window._sidplayfpModulePromise = (async () => {
                if (typeof SIDPlayfpModule !== 'function') {
                    if (window.loadScript) {
                        await window.loadScript('sidplayfp.js');
                    } else {
                        await new Promise((resolve, reject) => {
                            const s = document.createElement('script');
                            s.src = (window.cacheBust || (x => x))('sidplayfp.js');
                            s.onload = resolve;
                            s.onerror = reject;
                            document.head.appendChild(s);
                        });
                    }
                }
                return SIDPlayfpModule();
            })();
        }
        return window._sidplayfpModulePromise;
    }

    // Idempotent init: concurrent callers (e.g. the browser's warm-up racing a
    // deep-linked preview) share one promise instead of double-initialising
    // the module/AudioContext/worklet (which left a caller with a half-built
    // instance and a null workletNode).
    init() {
        if (!this._initPromise) {
            this._initPromise = this._doInit().catch((e) => {
                this._initPromise = null;  // allow retry after a failed init
                throw e;
            });
        }
        return this._initPromise;
    }

    async _doInit() {
        if (this.module) return;

        // libsidplayfp engine: a separate, lazily fetched WASM module.
        this.module = await SIDPlayback._loadFPModule();

        this._bindAPI();

        // iOS treats Web Audio as an 'ambient' session, which the ring/silent
        // switch mutes - unlike <audio>/<video>. Asking for 'playback' gets a
        // tune the same treatment as media playback, so the switch no longer
        // silences it. Safari-only so far; elsewhere navigator.audioSession is
        // absent and playback is unaffected.
        try {
            if (navigator.audioSession) navigator.audioSession.type = 'playback';
        } catch (e) { /* ok */ }

        const AC = window.AudioContext || window.webkitAudioContext;
        this.audioCtx = new AC();

        // Surface suspend/resume transitions (autoplay policy) so the player
        // UI can show whether audio is actually flowing rather than intended.
        this.audioCtx.addEventListener('statechange', () => {
            if (this._onAudioState) this._onAudioState(this.audioCtx.state);
        });

        this.api.audio_init(this.audioCtx.sampleRate);

        // A persistent WASM buffer the engine renders int16 samples into.
        this.wasmBufferPtr = this.module._malloc(this.bufferSize * 2);

        await this.audioCtx.audioWorklet.addModule('sid-worklet-processor.js');
        this.workletNode = new AudioWorkletNode(this.audioCtx, 'sid-worklet-processor');

        // Top up the worklet's queue when it runs low (it reports how much
        // it still has buffered so we know how far to fill).
        this.workletNode.port.onmessage = (e) => {
            if (e.data.type === 'need-samples' && this.playing && this.loaded) {
                this._workletBuffered = e.data.buffered || 0;
                this._fillWorkletQueue();
            } else if (e.data.type === 'recycle') {
                this._queuedSamples = e.data.buffered || 0;
                const ab = e.data.buffer;
                if (ab && ab.byteLength === this.bufferSize * 4 && this._bufferPool.length < 16) {
                    this._bufferPool.push(ab);
                }
            }
        };

        this.gainNode = this.audioCtx.createGain();
        this.gainNode.gain.value = this.volume;
        this.workletNode.connect(this.gainNode);

        // Analyser tap for visualizers (reads the live signal; not forwarded to
        // output, so it doesn't affect playback). Updates only while audio is
        // actually flowing (i.e. during play).
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 2048;
        this.analyser.smoothingTimeConstant = 0.6;
        this.gainNode.connect(this.analyser);
    }

    /** AnalyserNode tapping the playback signal (or null before init). */
    getAnalyser() { return this.analyser || null; }

    _bindAPI() {
        const cwrap = this.module.cwrap;
        this.api = {
            audio_init:              cwrap('audio_init', null, ['number']),
            audio_load_sid:          cwrap('audio_load_sid', 'number', ['number', 'number']),
            audio_set_subtune:       cwrap('audio_set_subtune', null, ['number']),
            audio_generate:          cwrap('audio_generate', 'number', ['number', 'number']),
            audio_set_model:         cwrap('audio_set_model', null, ['number']),
            audio_set_sampling_method: cwrap('audio_set_sampling_method', null, ['number']),
            // Fast-forward is only exported by the fp engine; bind when present.
            audio_set_speed:         (typeof this.module._audio_set_speed === 'function')
                                         ? cwrap('audio_set_speed', null, ['number']) : null,
            // Header strings are Latin-1 (ISO 8859-1) per the SID spec - bind
            // as raw pointers and decode with _readLatin1 (cwrap's 'string'
            // assumes UTF-8 and turns e.g. "Søren" into "S�ren").
            audio_get_title:         cwrap('audio_get_title', 'number', []),
            audio_get_author:        cwrap('audio_get_author', 'number', []),
            audio_get_copyright:     cwrap('audio_get_copyright', 'number', []),
            audio_get_subtune_count: cwrap('audio_get_subtune_count', 'number', []),
            audio_get_default_subtune: cwrap('audio_get_default_subtune', 'number', []),
            audio_get_sid_model:     cwrap('audio_get_sid_model', 'number', []),
            audio_get_sid_count:     cwrap('audio_get_sid_count', 'number', []),
            audio_get_play_time:     cwrap('audio_get_play_time', 'number', []),
            audio_get_is_ntsc:       cwrap('audio_get_is_ntsc', 'number', []),
            audio_cleanup:           cwrap('audio_cleanup', null, []),
        };
    }

    /** Decode a NUL-terminated Latin-1 string from the WASM heap. */
    _readLatin1(ptr) {
        if (!ptr) return '';
        const heap = this.module.HEAPU8;
        let s = '';
        for (let i = ptr; heap[i]; i++) s += String.fromCharCode(heap[i]);
        return s;
    }

    _generateAndPost() {
        const generated = this.api.audio_generate(this.wasmBufferPtr, this.bufferSize);
        if (generated <= 0) return 0;
        this._freshSubtune = -1;

        // Read samples from WASM heap (use HEAPU8.buffer fresh after WASM call
        // to handle ALLOW_MEMORY_GROWTH buffer detachment)
        const heap = this.module.HEAPU8.buffer;
        const int16View = new Int16Array(heap, this.wasmBufferPtr, generated);

        // Convert int16 to float32 for the worklet, into a buffer it sent back
        // when there is one.
        const ab = this._bufferPool.pop() || new ArrayBuffer(this.bufferSize * 4);
        const floatSamples = new Float32Array(ab, 0, generated);
        for (let i = 0; i < generated; i++) {
            floatSamples[i] = int16View[i] / SIDPlayback.INT16_SCALE;
        }

        this._postedChunks.push({ samples: generated, speed: this.speed || 1 });
        if (this._postedChunks.length > 32) this._postedChunks.shift();

        // Transfer the buffer to the worklet (zero-copy)
        this.workletNode.port.postMessage(
            { type: 'samples', samples: floatSamples },
            [ab]
        );
        return generated;
    }

    // Fill the worklet queue up to the high-water mark, generating at most a
    // few chunks per task and yielding between batches, so heavy generation
    // (e.g. 10x fast-forward) can't lock up the UI.
    _fillWorkletQueue() {
        if (this._fillPending) return;
        const step = () => {
            this._fillPending = false;
            // Nothing is rendered while the old queue fades out: it is about to
            // be flushed, and the engine time spent on it would be lost.
            if (!this.playing || !this.loaded || this._fadeTimer) return;
            for (let i = 0; i < 3 && this._workletBuffered < this.bufferHighWater; i++) {
                const got = this._generateAndPost();
                if (got <= 0) return;
                this._workletBuffered += got;
            }
            if (this._workletBuffered < this.bufferHighWater) {
                this._fillPending = true;
                setTimeout(step, 0);
            }
        };
        step();
    }

    loadFromArrayBuffer(arrayBuffer) {
        return this._enqueueLoad(arrayBuffer, ++this._loadGen);
    }

    /** Serialize loads and drop any that were superseded while queued. */
    _enqueueLoad(arrayBuffer, gen) {
        const run = this._loadChain.then(async () => {
            if (gen !== this._loadGen) return;  // a newer load supersedes this one
            await this._applyLoad(arrayBuffer);
            if (this._loadCallback && gen === this._loadGen) {
                this._loadCallback();
            }
        });
        // Keep the chain alive even when a load fails, so later loads still run.
        this._loadChain = run.catch(() => {});
        return run;
    }

    async _applyLoad(arrayBuffer) {
        await this.init();

        // Stop playback and flush worklet queue before loading new SID
        this.pause();

        // Reset WASM SID state if a tune was already loaded
        if (this.loaded) {
            this.api.audio_cleanup();
            this.loaded = false;
        }

        const data = new Uint8Array(arrayBuffer);

        const ptr = this.module._malloc(data.length);
        this.module.HEAPU8.set(data, ptr);

        const result = this.api.audio_load_sid(ptr, data.length);
        this.module._free(ptr);

        if (result !== 0) {
            throw new Error(`Failed to load SID file (error ${result})`);
        }

        this._parseSIDHeader(data);

        this._title = this._readLatin1(this.api.audio_get_title());
        this._author = this._readLatin1(this.api.audio_get_author());
        this._copyright = this._readLatin1(this.api.audio_get_copyright());
        this._subtunes = this.api.audio_get_subtune_count();
        this._startSong = this.api.audio_get_default_subtune();
        this._sidModel = this.api.audio_get_sid_model();
        this._sidCount = this.api.audio_get_sid_count();
        this._isNTSC = this.api.audio_get_is_ntsc() !== 0;

        // The load initialised the C64 on the tune's start song.
        this._freshSubtune = this._startSong > 0 ? this._startSong - 1 : 0;
        this.loaded = true;
    }

    async loadFromUrl(url) {
        // Claim the generation before fetching so a load started after us
        // (e.g. the user clicked another tune while this one was downloading)
        // wins even if our fetch resolves last.
        const gen = ++this._loadGen;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (gen !== this._loadGen) return;  // superseded while downloading
        return this._enqueueLoad(buffer, gen);
    }

    setSubtune(subtune) {
        if (!this.loaded) return;
        if (subtune === this._freshSubtune) return;
        this.api.audio_set_subtune(subtune);
        this._freshSubtune = subtune;
    }

    play() {
        this._start(true);
    }

    /** Carry on after pause(true): the worklet plays out what it still holds. */
    resume() {
        this._start(false);
    }

    _start(flush) {
        if (!this.loaded || !this.workletNode) return;

        // Resume audio context if suspended (browser autoplay policy). If the
        // browser refuses (no user gesture yet - e.g. arriving via a shared
        // ?tune= link), retry on the first interaction so deep-linked tunes
        // start as soon as the user touches the page.
        if (this.audioCtx.state === 'suspended') {
            this.audioCtx.resume().catch(() => {});
            if (!this._resumeHooked) {
                this._resumeHooked = true;
                const tryResume = () => {
                    if (this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
                };
                ['pointerdown', 'keydown', 'touchstart'].forEach((ev) =>
                    document.addEventListener(ev, tryResume, { once: true, capture: true }));
            }
        }

        this.playing = true;

        // A fade-out still running finishes first, then this starts instead of
        // the pause or stop it was leading to.
        if (this._fadeTimer) {
            this._afterFade = () => this._begin(flush);
        } else {
            this._begin(flush);
        }
    }

    _begin(flush) {
        if (!this.playing || !this.loaded || !this.workletNode) return;

        if (flush) {
            // Flush any stale samples and tell worklet to start accepting new ones
            this.workletNode.port.postMessage({ type: 'stop' });
            this.workletNode.port.postMessage({ type: 'start' });

            // Pre-fill the worklet queue so playback starts immediately
            this._workletBuffered = 0;
            this._postedChunks.length = 0;
            this._fillWorkletQueue();
            this._queuedSamples = this._workletBuffered;
        } else {
            // The queue is still there; the worklet asks for more as it drains.
            this.workletNode.port.postMessage({ type: 'start' });
        }

        // Fade in from silence to mask any transition click.
        const now = this.audioCtx.currentTime;
        this.gainNode.gain.cancelScheduledValues(now);
        this.gainNode.gain.setValueAtTime(0, now);
        this.gainNode.gain.linearRampToValueAtTime(this.volume, now + SIDPlayback.FADE_IN_SECONDS);

        // Route through the analyser so it's on the path to the destination and
        // therefore actually fed samples (a dead-end analyser reads silence in
        // some browsers). worklet -> gain -> analyser -> destination.
        (this.analyser || this.gainNode).connect(this.audioCtx.destination);
        this._connected = true;
    }

    // keepQueue: hold on to the audio already queued, for resume().
    pause(keepQueue = false) {
        this.playing = false;
        this._afterFadeOut(() => {
            if (this.workletNode) {
                this.workletNode.port.postMessage({ type: keepQueue ? 'pause' : 'stop' });
            }
            try {
                (this.analyser || this.gainNode).disconnect(this.audioCtx.destination);
            } catch (e) {
                // Already disconnected
            }
            this._connected = false;
        });
    }

    // Ramp the output to silence, then run fn: cutting the queue or the graph
    // mid-waveform clicks. Runs fn at once when nothing is connected. A call
    // during a fade replaces the fn still waiting.
    _afterFadeOut(fn) {
        this._afterFade = fn;
        if (this._fadeTimer) return;
        if (!this._connected || !this.gainNode || !this.audioCtx) {
            this._afterFade = null;
            fn();
            return;
        }
        const now = this.audioCtx.currentTime;
        const gain = this.gainNode.gain;
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(gain.value, now);
        gain.linearRampToValueAtTime(0, now + SIDPlayback.FADE_OUT_SECONDS);
        this._fadeTimer = setTimeout(() => {
            this._fadeTimer = null;
            const next = this._afterFade;
            this._afterFade = null;
            if (next) next();
        }, SIDPlayback.FADE_OUT_SECONDS * 1000);
    }

    // rewind: put the engine back to the start song. Skipped when a new tune is
    // about to replace this one, since that re-initialises the C64 anyway.
    stop(rewind = true) {
        this.pause();
        if (this.loaded && rewind) {
            // Reset to start of current subtune
            this.setSubtune(this._startSong > 0 ? this._startSong - 1 : 0);
        }
    }

    setVolume(vol) {
        this.volume = vol;
        if (this.gainNode) {
            this.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
            this.gainNode.gain.setValueAtTime(vol, this.audioCtx.currentTime);
        }
        try { localStorage.setItem('sidquake-volume', String(vol)); } catch (e) { /* ok */ }
    }

    /**
     * True when sound is actually coming out: playback intended AND the
     * AudioContext is running (not blocked by the autoplay policy).
     */
    isAudible() {
        return this.playing && !!this.audioCtx && this.audioCtx.state === 'running';
    }

    /** Register for AudioContext state changes ('running'/'suspended'/...). */
    setAudioStateCallback(fn) {
        this._onAudioState = fn;
    }

    /** Whether the active engine supports fast-forward (fp engine only). */
    supportsSpeed() {
        return !!(this.api && this.api.audio_set_speed);
    }

    /** Fast-forward multiplier (1 = realtime). */
    setSpeed(mult) {
        this.speed = mult;
        if (this.api && this.api.audio_set_speed) {
            this.api.audio_set_speed(mult);
        }
    }

    getSpeed() { return this.speed; }

    // 6581 or 8580 forces that chip; anything else (0) follows the tune header.
    setModel(model) {
        if (!this.api) return;
        const forced = (model === 6581 || model === 8580) ? model : 0;
        // For the header selection the engine takes 0 and consults the tune
        // itself, per chip on a multi-SID tune.
        this.api.audio_set_model(forced);
        this._sidModel = forced || this._headerModel;
    }

    setSamplingMethod(method) {
        // 0 = fast, 1 = interpolate, 2 = resample
        if (this.api) {
            this.api.audio_set_sampling_method(method);
        }
    }

    setLoadCallback(fn) {
        this._loadCallback = fn;
    }

    _parseSIDHeader(data) {
        const H = SIDPlayback.PSID;
        this._headerModel = 6581;
        this._needsFm = false;
        if (data.length < H.V1_HEADER_SIZE) return;
        const be16 = (o) => (data[o] << 8) | data[o + 1];
        const dataOffset = be16(H.DATA_OFFSET);
        let loadAddr = be16(H.LOAD);
        this._initAddress = be16(H.INIT);
        this._playAddress = be16(H.PLAY);
        const version = be16(H.VERSION);
        const v5Flags = version >= 5 ? be16(H.FLAGS) : 0;
        this._needsFm = (v5Flags & H.FLAG_FM) !== 0;
        const musicData = data.subarray(dataOffset);
        let musicLen = data.length - dataOffset;
        if (v5Flags & H.FLAG_SONG_LENGTHS) musicLen -= be16(H.SONGS) * H.SONG_LENGTH_SIZE;
        if (loadAddr === 0 && musicLen >= 2) {
            loadAddr = musicData[0] | (musicData[1] << 8);
            musicLen -= 2;
        }
        this._loadAddress = loadAddr;
        if (this._initAddress === 0) this._initAddress = loadAddr;
        this._dataSize = musicLen;

        // v2+ flags word: bits 4-5 are the first chip's model (00 unknown,
        // 01 6581, 10 8580, 11 either). Same mapping the engines use - only an
        // explicit 8580 is one; unknown and "either" play as a 6581.
        if (version >= 2 && data.length >= H.FLAGS + 2) {
            const flags = be16(H.FLAGS);
            if (((flags >> H.MODEL_SHIFT) & H.MODEL_MASK) === H.MODEL_8580) this._headerModel = 8580;
        }
    }

    // ---- Metadata getters ----
    getTitle()        { return this._title; }
    getAuthor()       { return this._author; }
    getCopyright()    { return this._copyright; }
    getSubtuneCount() { return this._subtunes; }
    getStartSong()    { return this._startSong; }
    getSIDModel()     { return this._sidModel; }
    getHeaderModel()  { return this._headerModel; }
    getSIDCount()     { return this._sidCount; }
    /** The tune also drives an FM OPL chip, which the engine doesn't emulate. */
    needsFm()         { return this._needsFm; }
    isNTSC()          { return this._isNTSC; }
    getLoadAddress()  { return this._loadAddress; }
    getInitAddress()  { return this._initAddress; }
    getPlayAddress()  { return this._playAddress; }
    getDataSize()     { return this._dataSize; }

    getPlayTime() {
        if (!this.api || !this.loaded) return 0;
        return Math.floor(this.api.audio_get_play_time());
    }

    /** Seconds of the tune heard so far: the engine's time less what is still
     *  queued in the worklet (at the fast-forward rate it was rendered at). */
    getAudibleTime() {
        if (!this.api || !this.loaded || !this.audioCtx) return 0;
        // The queue is the newest audio posted, so walk the chunks back from
        // the last one.
        let left = this._queuedSamples;
        let scaled = 0;
        for (let i = this._postedChunks.length - 1; i >= 0 && left > 0; i--) {
            const n = Math.min(left, this._postedChunks[i].samples);
            scaled += n * this._postedChunks[i].speed;
            left -= n;
        }
        scaled += left * (this.speed || 1);
        const queued = scaled / this.audioCtx.sampleRate;
        return Math.max(0, Math.floor(this.api.audio_get_play_time() - queued));
    }

    cleanup() {
        this.pause();
        if (this.api) {
            this.api.audio_cleanup();
        }
        if (this.wasmBufferPtr && this.module) {
            this.module._free(this.wasmBufferPtr);
            this.wasmBufferPtr = 0;
        }
        this.loaded = false;
    }
}

SIDPlayback.FADE_OUT_SECONDS = 0.015;
SIDPlayback.FADE_IN_SECONDS = 0.085;
SIDPlayback.INT16_SCALE = 32768;

// PSID/RSID header field offsets (big-endian words) and the first chip's
// model field in the v2+ flags word. Class statics, not top-level consts: this is
// a classic script, and those would share the page's global scope.
SIDPlayback.PSID = Object.freeze({
    VERSION: 0x04, DATA_OFFSET: 0x06, LOAD: 0x08, INIT: 0x0A, PLAY: 0x0C,
    SONGS: 0x0E, FLAGS: 0x76, V1_HEADER_SIZE: 0x76,
    FLAG_SONG_LENGTHS: 0x400, FLAG_FM: 0x800, SONG_LENGTH_SIZE: 4,   // v5
    MODEL_SHIFT: 4, MODEL_MASK: 3, MODEL_8580: 2,
});

// Shared singleton: only one AudioContext / SID engine in the page.
var _sharedSIDPlayback = null;

function getSharedSIDPlayback() {
    if (!_sharedSIDPlayback) {
        _sharedSIDPlayback = new SIDPlayback(4096);
    }
    return _sharedSIDPlayback;
}

// ---- Engine credit label ----
// The player UI credits the engine that drives playback.

SIDPlayback.engineCreditHTML = function() {
    return 'Playback by <a href="https://github.com/libsidplayfp/libsidplayfp" target="_blank" rel="noopener">libsidplayfp</a> + reSIDfp';
};

// Rewrite every credit element on the page. Re-run by sid-player.js after it
// builds its own player UI.
function updateSIDEngineCredits() {
    try {
        document.querySelectorAll('.sid-player-credit').forEach((el) => {
            el.innerHTML = SIDPlayback.engineCreditHTML();
        });
    } catch (e) {
        // no DOM (tests) - ignore
    }
}
window.updateSIDEngineCredits = updateSIDEngineCredits;
updateSIDEngineCredits();
