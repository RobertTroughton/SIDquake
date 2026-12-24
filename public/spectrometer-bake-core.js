// spectrometer-bake-core.js - engine-agnostic render + analyse + bake pipeline for
// the baked FFT spectrometer. This is the part that does the work; it has no DOM
// dependency, so the same code runs inside the Web Worker
// (spectrometer-bake-worker.js) and, when Workers are unavailable, directly on the
// page (spectrometer-bake-runner.js falls back to it).
//
// The caller supplies `loadEngine(name)`, which resolves to an initialised
// Emscripten module exposing the audio_* API. Both SID engines expose the same
// surface, so everything below is written against that and never names a module:
//
//   'fp' (default) - libsidplayfp + reSIDfp (sidplayfp.wasm), the same engine that
//                    drives playback. It runs a real C64 with KERNAL/CIA behind it,
//                    so it plays everything.
//   'resid'        - the lightweight reSID core inside sidquake.wasm. Measured ~2.1x
//                    faster end to end (the render is ~90% of a bake), but it has no
//                    C64 environment, so it is NOT equivalent - see below.
//
// Why 'fp' is the default despite being twice as slow. Measured over 40 tunes,
// analysing each on both engines:
//
//   29/40  identical loop verdict and stored length
//    8/40  same verdict, different stored length (they agree on the loop PERIOD but
//          disagree where the intro ends, so one stores more bars than the other -
//          which can cost a level of spectral detail in the export)
//    3/40  different verdict outright (one finds a loop, the other doesn't)
//   plus 2 tunes that render as pure SILENCE through reSID, because their player
//          needs the C64 environment reSID hasn't got
//
// So reSID gets a materially different bake on roughly a quarter of tunes. That is
// too much to inflict by default on output the user can't easily eyeball, so the
// speed is opt-in. The silence case is caught automatically (renderWithFallback).
//
// The two engines' filters differ, so they produce different spectra and therefore
// different baked bars - which is why the engine is part of the cache key below and
// of the analysis the UI shows.

import * as bake from './spectrometer-bake.js';
import { findStateLoop, PREPASS_VERSION } from './loop-prepass.js';
import { LOOP_DETECT_VERSION } from './loop-detect.js';
import { mapMemory } from './memory-map.js';
import { PAL_FRAME_HZ, NTSC_FRAME_HZ } from './analyser-session.js';

// The versions of the loop detection and the register pre-pass a scan result
// came from; ui.js keys stored results (analysis-store.js) on it.
export const ANALYSIS_VERSION = `${LOOP_DETECT_VERSION}.${PREPASS_VERSION}`;

export const DEFAULT_ENGINE = 'fp';
export const ENGINES = ['resid', 'fp'];
export const normalizeEngine = (e) => (ENGINES.includes(e) ? e : DEFAULT_ENGINE);

// Thrown when the caller aborts a render via options.signal (an AbortSignal).
// Named 'AbortError' so callers can tell a user cancel from a genuine failure.
export function abortError() {
    const e = new Error('Analysis cancelled');
    e.name = 'AbortError';
    return e;
}

// The three 32-byte PSID/RSID header strings: name, author, released. They sit
// at a fixed offset in every version of the format and cannot change a single
// sample of the audio.
const HEADER_TEXT_FROM = 0x16;
const HEADER_TEXT_TO = 0x76;   // exclusive

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

// Cheap FNV-1a content hash so a fresh Uint8Array of the same tune still hits.
// The title/author/release strings are skipped: the bytes come from
// createModifiedSID(), so hashing them would throw away a finished render
// every time the title is edited. Everything else in the
// header - load/init/play addresses, song count, speed flags, the v2 chip
// fields - does change the audio, so it stays in.
export function tuneKey(bytes, subtune, sampleRate, maxSeconds, minLoopSeconds, engine) {
    let h = FNV_OFFSET;
    for (let i = 0; i < bytes.length; i++) {
        if (i >= HEADER_TEXT_FROM && i < HEADER_TEXT_TO) continue;
        h ^= bytes[i]; h = Math.imul(h, FNV_PRIME);
    }
    // minLoopSeconds (x10 -> integer) is part of the key: it changes the render's
    // loop early-exit point, so a different threshold must re-render, not reuse.
    // The engine is in the key because the two SID cores render different audio.
    for (const e of [subtune, sampleRate, maxSeconds, bytes.length, Math.round((minLoopSeconds || 2) * 10)]) {
        h ^= (e | 0); h = Math.imul(h, FNV_PRIME);
    }
    for (let i = 0; i < engine.length; i++) { h ^= engine.charCodeAt(i); h = Math.imul(h, FNV_PRIME); }
    return (h >>> 0).toString(16);
}

// When a proposed loop may be believed, in seconds of audio rendered. A candidate
// is never taken the moment it appears: detectLoop needs only TWO passes of a
// period to propose it, and two passes is a repeat, not a loop. An A-A-B tune
// (plays a phrase twice, then develops) looks exactly like a loop until B arrives,
// and stopping the render on first sight freezes that mistake, because the detector
// never gets to see the audio that would refute it - Blending_Mode.sid proposes a
// 7.2 s loop at the 15 s poll, has nothing to offer from 20 s on, and turns out to
// repeat every 3 m 31 s once the render has heard two passes of that.
//
// Two requirements, whichever lands later:
//
//   CYCLES passes of the period plus detectLoop's own ~4 s tail window, so the
//   stream holds more of the loop than the detector needed to propose it. Bounded
//   by CAP_SECONDS: a tune that repeats a multi-minute phrase is taken near enough
//   on sight rather than rendering three more passes of it.
//
//   The candidate has to OUTLIVE the audio it took to appear - half as much again,
//   between PERSIST_MIN and PERSIST_MAX. The cycles rule alone is satisfied on
//   first sight for any short period, so nothing actually held a short candidate
//   up to a later poll: Masoka_Tango (Merman) proposed a 7.7 s loop at its 45 s
//   poll, was believed on the spot, and a 177 s tune was measured as 7.7 s long.
//   A riff that only surfaces deep into a tune is exactly the one that needs more
//   music before it can be trusted, so the wait scales with when it turned up.
export function loopConfirmSeconds(loopStartSeconds, period, firstSeen) {
    const CYCLES = 3;
    const TAIL = 4;                 // seconds; matches detectLoop's confirm window
    const CAP_SECONDS = 60;         // most extra audio the cycles rule may ask for
    const PERSIST_MIN = 15, PERSIST_MAX = 90;
    const cycles = Math.min(loopStartSeconds + CYCLES * period + TAIL, firstSeen + CAP_SECONDS);
    const persist = firstSeen + Math.min(PERSIST_MAX, Math.max(PERSIST_MIN, firstSeen * 0.5));
    return Math.max(cycles, persist);
}

const INT16_SCALE = 32768;

// Shortest render we'll accept before calling an engine's attempt at a tune a
// failure. The silence stop needs 15 s of quiet on top of whatever played, so a
// render that ends this early made essentially no music at all.
const DEAD_RENDER_SECONDS = 20;

// Render the tune through the chosen SID engine (far faster than realtime), feeding
// each chunk into an incremental FFT/bake session. Polls for a confident loop and
// STOPS the render the moment one is found - so a tune that loops early costs a
// fraction of the full analysis window. Returns the session's row store + timing
// (never the whole PCM: only the per-frame rows are kept).
async function renderAndAnalyze(sidBytes, loadEngine, options = {}) {
    const { sampleRate, maxSeconds, subtune, numBars, maxHeight, minLoopSeconds, engine, onProgress,
        signal } = options;
    if (signal && signal.aborted) throw abortError();

    const module = await loadEngine(engine);
    const cwrap = module.cwrap;
    const api = {
        init:        cwrap('audio_init', null, ['number']),
        load:        cwrap('audio_load_sid', 'number', ['number', 'number']),
        setSubtune:  cwrap('audio_set_subtune', null, ['number']),
        setSampling: cwrap('audio_set_sampling_method', null, ['number']),
        generate:    cwrap('audio_generate', 'number', ['number', 'number']),
        isNtsc:      cwrap('audio_get_is_ntsc', 'number', []),
        cleanup:     cwrap('audio_cleanup', null, []),
    };

    api.init(sampleRate);
    // Fast sampling (method 0): the bake only reads a 40-bar spectrum up to at
    // most 12 kHz (FIT_MAX), so audio fidelity is irrelevant here.
    try { if (api.setSampling) api.setSampling(0); } catch (e) { /* best-effort */ }
    const sidPtr = module._malloc(sidBytes.length);
    module.HEAPU8.set(sidBytes, sidPtr);
    const loaded = api.load(sidPtr, sidBytes.length);
    if (module._free) module._free(sidPtr);
    if (loaded < 0) throw new Error(`spectrometer bake: audio_load_sid failed (${loaded})`);
    // Always select, subtune 0 (song 1) included: without the call the engine
    // stays on the file's own start song.
    api.setSubtune(subtune || 0);
    // PAL vs NTSC decides the raster grid the bars are baked on (the C64 replays
    // one keyframe per 2 raster frames): PAL 50.1245 Hz, NTSC 59.826 Hz - not a
    // round 50, or the bars drift ~0.2 s per loop.
    const isNtsc = api.isNtsc() ? 1 : 0;
    const frameHz = isNtsc ? NTSC_FRAME_HZ : PAL_FRAME_HZ;

    const session = bake.createBakeSession(sampleRate, { numBars, maxHeight, frameHz, maxSeconds, minLoopSeconds });

    // Register pre-pass (loop-prepass.js): step the tune's player on the 6510
    // analyser for the whole window - about a second - and ask where its state
    // repeats. With an answer the render needs only intro + one period + a
    // confirm window, and detectLoop checks that one lag instead of every lag;
    // without one, or if the audio disagrees at the target, nothing changes. The
    // analyser CPU lives in the resid module, whichever engine renders the audio.
    const HINT_TAIL = 6;      // seconds past intro+period: detectLoop's 4 s window plus slack
    const HINT_SILENCE_MAX = 60;   // longest quiet stretch a pending state loop may excuse
    let hint = null;
    try {
        const pre = findStateLoop(await loadEngine('resid'), sidBytes, {
            subtune: subtune || 0, isNtsc: !!isNtsc,
            maxFrames: Math.floor(maxSeconds * frameHz),
            minLoopFrames: Math.round(minLoopSeconds * frameHz),
            confirmFrames: Math.round(HINT_TAIL * frameHz),
        });
        if (pre) hint = { intro: pre.introFrames, period: pre.periodFrames };
    } catch (e) {
        hint = null;          // the analyser could not drive this tune; search the audio alone
    }
    if (hint) {
        onProgress('Possible loop found — checking it holds', 0,
            { seconds: 0, totalSeconds: maxSeconds, news: 'maybe' });
    }
    // Where the hinted render is first checked against the audio, and how far it
    // may run on while the stretch it would check is silent: a loop can hold a
    // quiet passage before it comes round, and a whole second pass settles it.
    const hintSamples = (frames) => Math.floor(Math.min(maxSeconds, (hint.intro + frames) / frameHz + HINT_TAIL) * sampleRate);
    const hintTarget = hint ? hintSamples(hint.period) : 0;
    const hintLimit = hint ? hintSamples(2 * hint.period) : 0;
    let nextHintTry = hintTarget;

    const CHUNK = 8192;
    const bufPtr = module._malloc(CHUNK * 2);   // int16 samples
    const chunk = new Float32Array(CHUNK);
    const total = Math.floor(maxSeconds * sampleRate);
    // Loop poll interval. A poll costs O(frames analysed so far), so a fixed 15 s
    // grid makes the total polling cost quadratic in the scan length: on a 20-minute
    // scan the last polls each cost more than the 15 s of audio they follow. Letting
    // the interval grow with the stream (1/8 of what's been rendered, capped) keeps
    // polling a roughly constant fraction of the render instead. Short tunes - where
    // almost every early exit happens - are unaffected, because they exit while the
    // interval is still at its 15 s floor.
    const CHECK_MIN = Math.floor(sampleRate * 15);
    const CHECK_MAX = Math.floor(sampleRate * 60);
    const checkInterval = (renderedSamples) =>
        Math.min(CHECK_MAX, Math.max(CHECK_MIN, Math.floor(renderedSamples / 8)));
    let pending = null;                 // { period, firstSeen } of the standing candidate
    // A tune that runs into ~15 s of unbroken silence has ended - stop the
    // render there (the fade-off path then trims the dead tail and wraps the timer
    // at the last musical frame, so the on-screen clock sticks instead of ticking
    // on into nothing). We only start counting once real audio has been heard, so a
    // few silent seconds of intro can never trip it.
    // The swing is measured around the chunk's own middle: a SID can hold a constant
    // level after its last note, which is inaudible but not zero.
    const SILENCE_LEVEL = 0.006;                // a swing under this ~= silence (~-44 dB)
    const SILENCE_STOP = Math.floor(sampleRate * 15);   // tunes in SID/ pause for up to 12 s and play on
    // A tune that has not made a sound YET is a different case from one that has
    // stopped. Without a stop of its own, a render silent from the first sample
    // would burn the whole scan budget, never count as a dead render, and never
    // reach the libsidplayfp rescue. Its threshold is more patient - a tune really
    // can open with a long quiet passage, and if one is cut short the rescue
    // re-scans it on the accurate engine anyway.
    const NEVER_SOUNDED_STOP = Math.floor(sampleRate * 20);
    let rendered = 0, sinceYield = 0, sinceCheck = 0, foundLoop = false;
    let silentRun = 0, sawSignal = false, stoppedOnSilence = false;
    // The Int16 view onto the engine's output buffer is re-derived only when the WASM
    // heap actually moves (a grow detaches the old ArrayBuffer), not once per chunk.
    let view = null, viewBuffer = null;
    // Free the WASM buffer and release the audio engine even if we bail early (a
    // user cancel throws mid-render), so the next analysis starts from a clean slate.
    try {
        while (rendered < total) {
            const want = Math.min(CHUNK, total - rendered);
            const got = api.generate(bufPtr, want);
            if (got <= 0) break;
            if (viewBuffer !== module.HEAPU8.buffer) {
                viewBuffer = module.HEAPU8.buffer;
                view = new Int16Array(viewBuffer, bufPtr, CHUNK);
            }
            let low = 1, high = -1;
            for (let i = 0; i < got; i++) {
                const s = view[i] / INT16_SCALE;
                chunk[i] = s;
                if (s < low) low = s;
                if (s > high) high = s;
            }
            const peak = (high - low) / 2;
            session.feed(chunk.subarray(0, got));
            rendered += got;
            // extra.news marks a progress event that says what the scan FOUND
            // rather than where it has got to: 'maybe' for a candidate loop still
            // being checked, 'found' for something settled. The UI keeps those on
            // their own line instead of letting them flash through the counter.
            //
            // Long-silence early exit. While a state loop is pending, silence shorter than its period is
            // part of the tune - a loop can hold a quiet tail before it comes
            // round - so only silence outlasting the period ends the render.
            // Bounded, so a player that idles through a long silent cycle after
            // the music has stopped cannot hold the render for that whole cycle.
            const silenceStop = (sawSignal ? SILENCE_STOP : NEVER_SOUNDED_STOP)
                + (hint ? Math.ceil(Math.min(HINT_SILENCE_MAX, hint.period / frameHz) * sampleRate) : 0);
            if (peak >= SILENCE_LEVEL) { sawSignal = true; silentRun = 0; }
            else if ((silentRun += got) >= silenceStop) {
                stoppedOnSilence = true;
                onProgress(sawSignal ? 'Silence detected — the tune has ended'
                                     : 'No audio from this engine — rescanning', 1,
                    { seconds: rendered / sampleRate, totalSeconds: maxSeconds,
                      loopFound: sawSignal, news: 'found' });
                break;
            }
            if (hint) {
                // Nothing to poll for until the hinted stretch has been rendered.
                if (rendered >= nextHintTry) {
                    nextHintTry = rendered + sampleRate * 2;
                    const loop = session.tryLoop(hint);
                    const secs = rendered / sampleRate;
                    if (loop) {
                        foundLoop = true;
                        onProgress('Loop found — no need to scan any further', 1,
                            { seconds: secs, totalSeconds: maxSeconds, loopFound: true, news: 'found' });
                        break;
                    }
                    // A silent tail says nothing either way (the confirm window
                    // needs signal): let the render run on, to at most a second
                    // full pass. Anything else means the audio does not repeat
                    // where the player's state does - a timer the analyser does
                    // not model, say - so forget the hint and search the audio
                    // from here on as if there had never been one.
                    const tailSilent = silentRun >= sampleRate * 4;
                    if (!tailSilent || rendered >= hintLimit) {
                        // The audio search that follows may still land on much
                        // the same period at a nearby lag; count that candidate
                        // as standing from here rather than from its next poll.
                        pending = { period: hint.period / frameHz, firstSeen: secs };
                        hint = null;
                        sinceCheck = 0;
                    }
                }
            } else if ((sinceCheck += got) >= checkInterval(rendered)) {
                sinceCheck = 0;
                const loop = session.tryLoop();
                const secs = rendered / sampleRate;
                if (!loop) {
                    // The candidate was refuted by the audio since the last poll (an
                    // A-A-B tune reaching B). Drop it and keep scanning.
                    pending = null;
                } else {
                    const period = Math.max(1, loop.loopEnd - loop.loopStart) / frameHz;
                    if (!pending || Math.abs(period - pending.period) > Math.max(0.1, period * 0.02)) {
                        pending = { period, firstSeen: secs };
                    }
                    const confirmedAt = loopConfirmSeconds(loop.loopStart / frameHz, period, pending.firstSeen);
                    if (secs >= confirmedAt) {
                        foundLoop = true;
                        // Explain the early exit: we found the tune's repeat point, so there's
                        // no need to render the rest - one loop is all the visualization needs.
                        // loopFound lets the UI hold this message on screen for a beat.
                        onProgress('Loop found — no need to scan any further', 1,
                            { seconds: secs, totalSeconds: maxSeconds, loopFound: true, news: 'found' });
                        break;
                    }
                    onProgress('Possible loop found — checking it holds', rendered / total,
                        { seconds: secs, totalSeconds: maxSeconds, news: 'maybe' });
                }
            }
            if ((sinceYield += got) >= sampleRate * 4) {
                sinceYield = 0;
                onProgress('Analysing SID music', rendered / total,
                    { seconds: rendered / sampleRate, totalSeconds: maxSeconds });
                // In the Worker this only exists so an abort message can be delivered
                // between chunks; on the fallback (main-thread) path it is also what
                // keeps the page responsive. See yieldToEventLoop in spectrometer-bake.js.
                await bake.yieldToEventLoop();
                // The user pressed Cancel while we were yielded: stop now (finally
                // cleans up) and let the caller decide what a cancel means.
                if (signal && signal.aborted) throw abortError();
            }
        }
    } finally {
        if (module._free) module._free(bufPtr);
        try { api.cleanup(); } catch (e) { /* best-effort */ }
    }

    // The finished rows are only read from here on, and a render cache slot holds
    // them: give back the slack their doubling growth left (up to half of each).
    const rows = session.rows();
    rows.data = rows.data.slice(0, rows.count * rows.numBars);
    if (rows.fine) rows.fine.data = rows.fine.data.slice(0, rows.fine.count * rows.fine.bands.count * 2);

    return {
        numBars, frameHz, isNtsc, engine,
        rows,
        renderedSeconds: session.fedSeconds(),
        // The state loop the render was stopped on, for the detection that runs
        // over these rows later: they hold one pass of it, not the two the
        // unhinted search would need. Null whenever the render ended any other way.
        loopHint: foundLoop && hint ? hint : null,
        hitCap: !foundLoop && rendered >= total,
        // Nothing usable came out of this engine - see renderWithFallback. Either
        // the tune never made a sound at all, or it went quiet almost immediately.
        deadRender: !sawSignal || (stoppedOnSilence && (rendered / sampleRate) < DEAD_RENDER_SECONDS),
    };
}

// Render on the requested engine, but fall back to libsidplayfp if the tune comes
// out silent.
//
// The lightweight reSID core has no C64 environment behind it - no KERNAL, no
// accurate CIA timing - so a tune whose player leans on any of that produces
// nothing at all through it, and the bake would silently ship a PRG with dead bars.
// libsidplayfp runs a real C64, so it is the safety net. This costs a wasted ~1.5 s
// render on the tunes where it triggers and nothing at all everywhere else.
async function renderWithFallback(sidBytes, loadEngine, options) {
    const first = await renderAndAnalyze(sidBytes, loadEngine, options);
    if (!first.deadRender || options.engine === 'fp') return first;
    options.onProgress('Tune needs the accurate engine — rescanning', 0,
        { seconds: 0, totalSeconds: options.maxSeconds });
    const second = await renderAndAnalyze(sidBytes, loadEngine, { ...options, engine: 'fp' });
    // If libsidplayfp finds nothing either, the tune really is silent; keep its
    // result so what the UI reports comes from the engine we trust.
    second.engineFallback = 'fp';
    return second;
}

// One bake core = one render cache. The worker owns a single instance, so the
// analyse pass (#2, pricing the fps options) and the later export bake share one
// render of the tune.
export function createBakeCore(loadEngine) {
    // cache.rows : { key, numBars, engine, rows, frameHz, isNtsc, renderedSeconds, hitCap }
    // cache.bakes: Map geometryKey -> bake result, for the rows currently loaded
    //
    // `slots` is a small LRU of finished renders, keyed by tune+geometry. With a
    // single slot, A -> B -> A would re-render A from scratch, and that is the
    // most common thing anyone does while comparing two tunes. Rows are the
    // expensive part (~90% of a bake), so a handful of them is worth the memory:
    // a 12-minute tune at 50 Hz is about 13 MB (40 float bars plus two bytes per
    // fine band per frame), and a slot is trimmed to that when its render ends.
    const MAX_SLOTS = 4;
    const cache = { rows: null, bakes: new Map() };
    const slots = new Map();   // slotKey -> { rows, bakes }

    function remember(slotKey) {
        slots.delete(slotKey);
        slots.set(slotKey, { rows: cache.rows, bakes: cache.bakes });
        while (slots.size > MAX_SLOTS) slots.delete(slots.keys().next().value);
    }

    // Render this tune to FFT rows once (incrementally, stopping as soon as a loop is
    // confirmed) and cache them. Re-render only for a new tune, a different bar count,
    // or a different SID engine. Both the full bake and the loop-only analysis share
    // this - the render is ~90% of the cost, so pricing the fps options and then
    // exporting reuse one render.
    async function ensureRows(sidBytes, options = {}) {
        // A job cancelled before it started must not come back with an answer,
        // and a cache hit would otherwise sail straight past the render's own
        // abort checks and report success.
        if (options.signal && options.signal.aborted) throw abortError();
        const sampleRate = options.sampleRate || 44100;
        const maxSeconds = options.maxSeconds || 720;
        const numBars = options.numBars || 40;
        const maxHeight = options.maxHeight || 111;
        const subtune = options.subtune || 0;
        const minLoopSeconds = options.minLoopSeconds || 2;
        const engine = normalizeEngine(options.engine);
        const onProgress = options.onProgress || (() => {});
        const key = tuneKey(sidBytes, subtune, sampleRate, maxSeconds, minLoopSeconds, engine);
        const slotKey = `${key}|${numBars}`;
        if (!cache.rows || cache.rows.key !== key || cache.rows.numBars !== numBars) {
            const held = slots.get(slotKey);
            if (held) {
                cache.rows = held.rows;
                cache.bakes = held.bakes;
            } else {
                cache.rows = await renderWithFallback(sidBytes, loadEngine, {
                    sampleRate, maxSeconds, subtune, numBars, maxHeight, minLoopSeconds, engine,
                    onProgress, signal: options.signal,
                });
                cache.rows.key = key;
                cache.bakes = new Map();
            }
        }
        remember(slotKey);
        return { numBars, maxHeight };
    }

    return {
        // The RAM a tune uses (memory-map.js), run here so that it shares this
        // core's analyser instance and its place in the worker's queue.
        async mapMemory(sidBytes, options = {}) {
            return mapMemory(await loadEngine('resid'), sidBytes, options);
        },

        // Analysis-only entry point (#2/#3): render + loop detection ONLY - no vector
        // quantization - and return just the timing summary the UI needs (length, loop
        // point, keyframe count) to price the fps options before any PRG is generated.
        // `storedSeconds` is the fps-independent stored duration - pass it to
        // estimateBakeBytes() to price each fps option (#4).
        async analyze(sidBytes, options = {}) {
            await ensureRows(sidBytes, options);
            const r = bake.analyzeRows(cache.rows.rows, {
                numBars: options.numBars, maxHeight: options.maxHeight,
                frameHz: cache.rows.frameHz, framesPerKeyframe: options.framesPerKeyframe,
                minLoopSeconds: options.minLoopSeconds,
                outputMaxSeconds: options.outputMaxSeconds,
                // Measuring the tune rather than pricing a stream to store: see
                // resolveKeyframes. Callers pricing a bake leave this off.
                measureOnly: options.measureOnly,
                analyzedSeconds: cache.rows.renderedSeconds, hitCap: cache.rows.hitCap,
                loopHint: cache.rows.loopHint,
            });
            return {
                looped: r.looped,
                fadedOut: r.fadedOut,
                // The music was still going where the analysis had to stop, so
                // nothing was resolved - neither a loop nor an ending.
                truncated: r.truncated,
                loopStart: r.loopStart,               // keyframes
                numKeyframes: r.numKeyframes,
                lastKeyframeFrames: r.lastKeyframeFrames,   // raster frames; the rest last one keyframe each
                keyframeHz: r.keyframeHz,
                frameHz: cache.rows.frameHz,
                isNtsc: cache.rows.isNtsc || 0,
                engine: cache.rows.engine,
                storedSeconds: r.storedSeconds,                        // intro+loop, or fade-capped
                loopStartSeconds: r.loopStart / r.keyframeHz,          // where the repeat begins
                loopSeconds: (r.numKeyframes - r.loopStart) / r.keyframeHz,
                analyzedSeconds: r.analyzedSeconds,
                cappedAtMaxSeconds: r.cappedAtMaxSeconds,
                // Frame-exact loop / length, for the song-length tool.
                frameHzExact: cache.rows.frameHz,
                loopStartFrames: r.loopStartFrames,
                loopEndFrames: r.loopEndFrames,
                loopFrames: r.loopFrames,
                lengthFrames: r.lengthFrames,
                lengthSeconds: r.lengthSeconds,
                // Set when the requested engine rendered silence and we re-scanned.
                engineFallback: cache.rows.engineFallback || null,
            };
        },

        async renderAndBake(sidBytes, options = {}) {
            const onProgress = options.onProgress || (() => {});
            const { numBars, maxHeight } = await ensureRows(sidBytes, options);

            // Cache the packed bake per geometry AND keyframe rate: the same rendered rows
            // re-bake to different sizes at 50/25/16.66 Hz, so fps must be part of the key.
            // forceLoop rewires a fade-out tune's stream (wrap to keyframe 0 instead of
            // holding dark), so it must be part of the key too or toggling the option
            // between exports would silently reuse the wrong stream.
            const framesPerKeyframe = Math.max(1, Math.round(options.framesPerKeyframe || 2));
            // outputMaxSeconds caps a non-looping tune's stored length, which changes both
            // the keyframe count and the segment split, so it has to key the cache too;
            // so do the free RAM and the leave to pick another rate.
            const geomKey = `${numBars}x${maxHeight}x${framesPerKeyframe}x${options.outputMaxSeconds || 0}` +
                `${options.forceLoop ? '-loop' : ''}${options.autoRate ? '-auto' : ''}x${options.freeBytes || 0}`;
            if (cache.bakes.has(geomKey)) return cache.bakes.get(geomKey);

            const result = await bake.bakeRows(cache.rows.rows, {
                numBars, maxHeight, frameHz: cache.rows.frameHz, framesPerKeyframe,
                outputMaxSeconds: options.outputMaxSeconds,
                minLoopSeconds: options.minLoopSeconds,
                forceLoop: !!options.forceLoop,
                autoRate: !!options.autoRate,
                freeBytes: options.freeBytes,
                analyzedSeconds: cache.rows.renderedSeconds,
                hitCap: cache.rows.hitCap,
                loopHint: cache.rows.loopHint,
                onProgress,
            });
            result.engine = cache.rows.engine;
            cache.bakes.set(geomKey, result);
            return result;
        },
    };
}
