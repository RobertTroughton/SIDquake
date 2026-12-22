// frame-budget.js - how often a live bar player redraws its bars on a given
// tune, worked out before export, so the exporter can leave the note envelope
// (SPECTROMETER_ADSR) out where it would cost the tune its frame rate.
//
// The tune's play routine is run on the analyser CPU in sidquake.wasm for a
// stretch of frames and each frame's play cycles recorded. A player's frame
// then splits into its interrupt work (the play calls, the realtime method's
// second "peek" play of the frame call and its save and restore of the tune's
// memory, and a fixed share for the analysis, bar update, splits and stolen
// cycles) and what is left for the main loop, which smooths and draws the bars
// (renderCycles a redraw). A redraw starts at
// a frame call, and one that runs into a second frame usually ends with the
// beam in the spectrum, where its buffer can't be shown yet, so the next one
// waits for the next frame call and the rate halves: frameRate() steps through
// the frames that way (a little pessimistic for the heaviest tunes). The players' figures (frameBudget in their configs) are
// measured in VICE by scripts/calibrate-frame-budget.js.

import { parseSidHeader } from './psid.js';
import { PLAY_CYCLE_CAP, makeAnalyserApi, startTune } from './analyser-session.js';

const PAL_CYCLES_PER_FRAME = 19656;
// The envelope stays on unless it drops more than this share of frames and
// leaving it out brings the drops back to no more than this.
export const ENVELOPE_MAX_DROP = 0.15;
// About 30 seconds of the tune.
export const BUDGET_SCAN_FRAMES = 1500;
const WARMUP_FRAMES = 25;

// Per-frame play cycles: sum (every call of the frame) and first (the frame
// call, which the realtime method plays twice). Null when init does not return.
export function playCycleProfile(module, sidBytes, { initAddress, playAddress, loadAddress, subtune = 0,
    frames = BUDGET_SCAN_FRAMES } = {}) {
    const api = makeAnalyserApi(module);
    const lastCycles = module.cwrap('cpu_get_last_execution_cycles', 'number', []);
    const h = parseSidHeader(sidBytes);
    const tune = { musicStart: h.musicStart, speed: h.speed, initAddress, playAddress, loadAddress };
    const { play, callsPerFrame } = startTune(module, api, sidBytes, tune, { subtune });
    if (!play) return null;
    api.track(0);
    const sum = [], first = [];
    for (let f = 0; f < WARMUP_FRAMES + frames; f++) {
        let s = 0, c0 = 0;
        for (let c = 0; c < callsPerFrame; c++) {
            const cyc = play(PLAY_CYCLE_CAP) ? lastCycles() : PLAY_CYCLE_CAP;
            if (c === 0) c0 = cyc;
            s += cyc;
        }
        if (f >= WARMUP_FRAMES) { sum.push(s); first.push(c0); }
    }
    return { sum, first, callsPerFrame };
}

// Cycles a frame the realtime method's save and restore routines take for
// these modified addresses (prg-builder generateOptimizedSave/RestoreRoutine):
// LDA zp/abs + STA abs to save, LDA # + STA zp/abs to restore, and the JSR/RTS
// of each.
export function saveRestoreCycles(modifiedAddresses) {
    let cycles = 24;
    for (const a of modifiedAddresses || []) {
        if ((a >= 0x0100 && a <= 0x01ff) || (a >= 0xd000 && a <= 0xdfff)) continue;
        cycles += a < 0x100 ? 3 + 4 + 2 + 3 : 4 + 4 + 2 + 4;
    }
    return cycles;
}

// Share of frames with a bar redraw, for one player build (`model`: fixed,
// perChip, peek, renderCycles and frameCycles, the frame's cycles the CPU
// gets once the VIC has taken its own; see frameBudget in the configs). `extra`: other
// interrupt cycles a frame, the save and restore for a realtime build.
export function frameRate(profile, model, chips = 1, extra = 0) {
    const fixed = model.fixed + model.perChip * Math.max(1, chips) + extra;
    const frame = model.frameCycles || PAL_CYCLES_PER_FRAME;
    const n = profile.sum.length;
    let f = 0, redraws = 0;
    while (f < n) {
        let need = model.renderCycles;
        while (need > 0 && f < n) {
            const irq = fixed + profile.sum[f] + model.peek * profile.first[f];
            need -= Math.max(0, frame - irq);
            f++;
        }
        if (need <= 0) redraws++;
    }
    return n ? redraws / n : 1;
}

// Keep the envelope unless it drops more than ENVELOPE_MAX_DROP of frames and
// the lighter build would not.
export function chooseEnvelope(profile, budget, chips = 1, extra = 0) {
    const rateOn = frameRate(profile, budget.on, chips, extra);
    const rateOff = frameRate(profile, budget.off, chips, extra);
    const dropOn = 1 - rateOn, dropOff = 1 - rateOff;
    const on = !(dropOn > ENVELOPE_MAX_DROP && dropOff <= ENVELOPE_MAX_DROP);
    return { on, dropOn, dropOff };
}
