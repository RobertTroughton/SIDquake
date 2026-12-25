// spectrometer-shadow-detect.js - analysis for the "shadow-register" bar method.
// See SIDPlayers/BAR_HEIGHT_METHODS.md.
//
// The shadow method avoids the double-play: the C64 redirects the play routine's
// $D4xx writes into a shadow buffer, runs play once, then replays the shadow to
// the real SID in a fixed order and reuses those values for the bars. That needs
// two things this module works out (and verifies) offline on the sidquake.wasm
// analyser:
//   1) the per-frame write ORDER, which is baked as the replay order when it is
//      consistent enough to trust and replaced by a safe fallback when it isn't;
//   2) every SID write comes from a patchable STA $D4xx instruction, so
//      repointing them at the shadow page captures 100% of the writes. This is
//      the only check that can disqualify a tune.

import { parseSidHeader } from './psid.js';
import { PAL_FRAME_HZ, PLAY_CYCLE_CAP, makeAnalyserApi, startTune } from './analyser-session.js';

const MEM_WRITE = 1 << 2;
const MEM_OPCODE = 1 << 4;   // the first byte of an executed instruction

const SID_BASE = 0xD400;
const SID_BASE_HI = SID_BASE >> 8;
const VOICE_CONTROL_REGS = [0x04, 0x0B, 0x12];   // one per voice
const MODE_VOLUME_REG = 0x18;
// Voice control register bits.
const CTRL_GATE = 0x01;
const CTRL_TEST = 0x08;
const CTRL_WAVEFORMS = 0xF0;    // triangle, sawtooth, pulse, noise

// How long the shadow scan steps a tune: the song-length scan's whole window,
// 20 minutes. Store sites are found in the code that RUNS, so a site the scan
// never reaches is left unpatched in the export - and every write it makes is
// then replaced by the mirror's stale value when the player replays the mirror.
// Some players only reach a store half a minute or two minutes in. Both passes
// together cost well under a second at this length.
export const SHADOW_SCAN_FRAMES = Math.round(20 * 60 * PAL_FRAME_HZ);

// The header's music placement and speed, with the addresses the caller gives
// (the analyser's view of the tune) taking precedence.
function tuneFrom(sidBytes, { initAddress, playAddress, loadAddress }) {
    const h = parseSidHeader(sidBytes);
    return { musicStart: h.musicStart, speed: h.speed, initAddress, playAddress, loadAddress };
}

// Load the music into CPU RAM (applying byte patches), init the tune, and step
// `frames` play calls with recording on. Returns { orders, timedOut }: the
// per-frame first-write orders (arrays of register offsets 0..) and whether a
// play call ran out of cycles and ended the run early. Null when init never returns.
// Leaves memory-access flags populated.
function loadAndRun(module, api, sidBytes, opts, patches) {
    const { subtune = 0, frames = SHADOW_SCAN_FRAMES, warmup = 8 } = opts;
    const { play } = startTune(module, api, sidBytes, tuneFrom(sidBytes, opts), { subtune, patches });
    if (!play) return null;

    const orders = [];
    let timedOut = false;
    for (let f = 0; f < frames; f++) {
        api.record(1);
        if (play(PLAY_CYCLE_CAP) === 0) { timedOut = true; break; }
        if (f < warmup) continue;
        const len = api.seqLen();
        const seen = new Set(), order = [];
        for (let i = 0; i < len; i++) {
            const reg = api.seqItem(i) - SID_BASE;
            if (reg < 0 || reg >= MAX_SHADOW_CHIPS * CHIP_STRIDE) continue;
            if (!seen.has(reg)) { seen.add(reg); order.push(reg); }
        }
        orders.push(order);
    }
    return { orders, timedOut };
}

function dominantOrder(orders) {
    const counts = new Map();
    for (const o of orders) { if (!o.length) continue; const k = o.join(','); counts.set(k, (counts.get(k) || 0) + 1); }
    let bestKey = '', best = 0, total = 0;
    for (const [k, c] of counts) { total += c; if (c > best) { best = c; bestKey = k; } }
    return { order: bestKey ? bestKey.split(',').map(Number) : [], consistency: total ? best / total : 0, variants: counts.size, frames: total };
}

// Entries in the replay order are offsets from $D400, so chip N's registers are
// $20*N + $00..$18 - the same offsets the C64 uses to index both the mirror page
// and $D400 (see PlayMusicShadow in INC/musicplayback.asm).
const CHIP_STRIDE = 0x20;
const REGS_PER_CHIP = MODE_VOLUME_REG + 1;   // $00-$18
export const MAX_SHADOW_CHIPS = 4; // the mirror page covers $D400-$D478

// Safe fallback replay order: registers descending from $18 down to $00, chips
// ascending. Used verbatim when the tune's per-frame write order isn't consistent
// enough to trust, and to fill in any register the tune never wrote so we always
// replay a full 25 per chip.
function fallbackOrder(numChips) {
    const o = [];
    for (let c = 0; c < numChips; c++) for (let r = MODE_VOLUME_REG; r >= 0x00; r--) o.push(c * CHIP_STRIDE + r);
    return o;
}
const ORDER_CONSISTENCY_MIN = 0.60;

// How much of the redirected page the player's mirror actually covers: chip 3's
// last register, $60 + $18. Matches SIDMIRROR_SIZE in SIDPlayers/INC/common.asm.
const MIRROR_BYTES = (MAX_SHADOW_CHIPS - 1) * CHIP_STRIDE + REGS_PER_CHIP;

const SHADOW_BYTES = 0x200;        // the redirect target: two whole pages

// Two consecutive pages the tune never reads, writes or executes, searched from
// the top of RAM down (below the $D000 I/O block). Returns the first page's high
// byte, or null if the tune leaves no such pair. `touched` marks every address
// any of the songs accessed in pass 1.
function pickShadowPage(touched) {
    for (let page = 0xCE; page >= 0x02; page--) {
        let used = false;
        for (let off = 0; off < SHADOW_BYTES && !used; off++) used = touched[((page << 8) + off) & 0xffff] !== 0;
        if (!used) return page;
    }
    return null;
}

// Turn an observed (partial) dominant order into a full replay order covering all
// 25 registers of every chip the tune uses. Below the consistency floor we ignore
// the observation entirely and use the fallback; above it we keep the observed
// order for the offsets it covers - which preserves the tune's own cross-chip
// interleaving - and append every remaining register in fallback order. We always
// replay all 25 per chip on the C64 so init-only registers (volume, filter) and
// the odd frame that touches an extra register are never dropped.
// Exported so scripts/test-shadow-replay.js can drive the assembled player with
// the exact tables the exporter bakes.
export function buildFullOrder(observed, consistency, numChips) {
    const valid = new Set(fallbackOrder(numChips));
    const seen = new Set();
    const full = [];
    const push = r => { if (valid.has(r) && !seen.has(r)) { seen.add(r); full.push(r); } };
    if (consistency >= ORDER_CONSISTENCY_MIN) for (const r of observed) push(r);
    for (const r of fallbackOrder(numChips)) push(r);
    return full;   // exactly 25 * numChips entries
}

// Full shadow analysis. opts.subtunes lists every song the export will let the
// user play (default: opts.subtune alone); the redirect has to hold for all of
// them at once, while the replay order is taken from opts.subtune. Returns:
//   { suitable, consistency, order, storeSites:[offsets in the music image],
//     redirectComplete, leakedWrites, timedOut } .
export function analyzeShadow(module, sidBytes, opts) {
    const api = makeAnalyserApi(module);
    const { loadAddress } = opts;
    const numChips = Math.min(Math.max(opts.numChips || 1, 1), MAX_SHADOW_CHIPS);
    const header = parseSidHeader(sidBytes);
    const musicLen = header.musicEnd - header.musicStart;
    const { subtune = 0 } = opts;
    const subtunes = [subtune, ...(opts.subtunes || []).filter((s) => s !== subtune)];

    // Absolute stores whose high operand byte can be repointed at the shadow:
    // STA abs $8D, STA abs,X $9D, STA abs,Y $99, STX abs $8E, STY abs $8C.
    const STORE_OPS = new Set([0x8D, 0x9D, 0x99, 0x8E, 0x8C]);

    // Pass 1: unpatched runs -> write-order consistency, store sites and the
    // memory the songs touch.
    const sites = new Set();   // offset within the music image of the operand high byte
    const touched = new Uint8Array(0x10000);
    let orders = null, timedOut = false;
    for (const song of subtunes) {
        const run = loadAndRun(module, api, sidBytes, { ...opts, subtune: song });
        if (!run) {
            // Init never returned, so nothing below would describe the tune.
            return {
                suitable: false, initFailed: true, timedOut, consistency: 0, variants: 0,
                order: fallbackOrder(numChips), numChips, usedFallback: true,
                storeSites: [], redirectComplete: false, leakedWrites: 0, overflowWrites: 0,
            };
        }
        if (song === subtune) orders = run.orders;
        if (run.timedOut) timedOut = true;
        // STA $D4xx sites are looked for among EXECUTED opcodes (8D abs / 9D abs,X /
        // 99 abs,Y with high byte $D4). Opcode bytes only, so neither data nor an
        // operand that happens to read like a store matches.
        for (let a = loadAddress; a < loadAddress + musicLen - 2; a++) {
            if (!(api.access(a) & MEM_OPCODE)) continue;
            if (!STORE_OPS.has(api.rd(a))) continue;
            if (api.rd(a + 2) === SID_BASE_HI) sites.add(a + 2 - loadAddress);
        }
        for (let a = 0; a < 0x10000; a++) if (api.access(a)) touched[a] = 1;
    }
    const storeSites = [...sites].sort((a, b) => a - b);
    const ord = dominantOrder(orders);
    // We always produce a full 25-register replay order: the tune's detected
    // order when it's consistent enough, otherwise the safe fallback. Low
    // consistency doesn't disqualify the tune - only an un-redirectable write does (below).
    const usedFallback = !(ord.consistency >= ORDER_CONSISTENCY_MIN && ord.order.length > 0);
    const fullOrder = buildFullOrder(ord.order, ord.consistency, numChips);

    // Simulation shadow page (the exporter picks the real one). It has to be two
    // pages the tune never touches: then every access inside them during pass 2
    // came from the redirect and nothing else, which is what makes the overflow
    // check below trustworthy - and it stops the redirect corrupting the tune's
    // own data, which would make the leak check meaningless.
    const shadowHi = pickShadowPage(touched) ?? 0xCE;

    // Pass 2: patch every site's high byte to the shadow page and re-run; if the
    // redirect is complete, ZERO writes should reach the real $D4xx registers.
    const patches = storeSites.map(off => [loadAddress + off, shadowHi]);
    let leaked = 0, overflowWrites = 0;
    for (const song of subtunes) {
        const run = loadAndRun(module, api, sidBytes, { ...opts, subtune: song }, patches);
        if (!run || run.timedOut) timedOut = true;
        // Write counts are kept per register ($00-$1F), pooled across every chip in
        // $D400-$D7FF - so any chip's leaked write shows up here whatever its address.
        for (let reg = 0; reg < CHIP_STRIDE; reg++) leaked += api.sidWrites(reg);

        // Indexed stores (STA $D4xx,X/Y) can reach past the last register the player's
        // mirror covers - a redirected write beyond MIRROR_BYTES lands on whatever the
        // player put after the mirror (the replay-order table, for a start). Nothing in
        // the leak count catches that, since such a write never touches $D400-$D7FF.
        for (let off = MIRROR_BYTES; off < SHADOW_BYTES; off++) {
            if (api.access(((shadowHi << 8) + off) & 0xffff) & MEM_WRITE) overflowWrites++;
        }
    }
    const redirectComplete = leaked === 0 && overflowWrites === 0;

    return {
        // Shadow is usable as long as every SID write can be redirected, and lands
        // inside the mirror when it is. The per-frame order only decides whether we
        // bake the detected order or the fallback - it never blocks the tune.
        // A scan that ended early may have missed a store, so it proves nothing.
        suitable: redirectComplete && !timedOut,
        timedOut,
        consistency: ord.consistency,
        variants: ord.variants,
        order: fullOrder,       // 25 entries per chip, each an offset from $D400
        numChips,
        usedFallback,
        storeSites,
        redirectComplete,
        leakedWrites: leaked,
        overflowWrites,
    };
}

/**
 * How much of a tune the VU-meter bar methods can actually see.
 *
 * Both live methods claim a bar only for a voice with GATE=1, TEST=0 and a
 * waveform selected - the same test `INC/spectrometer.asm`'s AnalyseSingleVoice
 * applies. Some tunes drive the SID audibly without ever meeting it, so the
 * bars sit empty while the music plays and nothing says why. (The open case is
 * MUSICIANS/M/Mr_Mouse/Downhill_Rocks_Roll_the_Best.sid, whose first ~13.6 s
 * runs with every voice's gate closed.)
 *
 * This is a warning, not a fix: the mechanism producing that audio is not
 * understood yet (see TODO.md). Counting the frames no voice qualifies in at
 * least makes the failure legible before the user exports.
 *
 * A frame with every gate closed is completely ordinary - gates close between
 * notes - so the count alone means nothing: across the tunes in SID/ it runs
 * from 26% to 95% on tunes whose bars are perfectly fine. What matters is a long
 * *leading* stretch, and only when the tune is audible through it. So the lead-in
 * is measured against the rendered audio: a tune that genuinely opens with
 * silence is not a problem, and is not reported as one.
 *
 * @returns {{frames:number, quietFrames:number, leadingQuietFrames:number,
 *            leadingSeconds:number, leadingAudible:boolean, quietFraction:number}}
 */
export function analyzeVuVisibility(module, sidBytes, opts) {
    const api = makeAnalyserApi(module);
    const numChips = Math.min(Math.max(opts.numChips || 1, 1), MAX_SHADOW_CHIPS);
    const frameHz = opts.frameHz || PAL_FRAME_HZ;
    const { subtune = 0, frames = 1500 } = opts;

    // `frames` and every count returned are raster frames; a multispeed tune
    // makes several play calls in each.
    const { play, framesPerCall } = startTune(module, api, sidBytes, tuneFrom(sidBytes, opts), { subtune });
    const calls = Math.max(1, Math.floor(frames / framesPerCall));

    // Control register per voice, per chip. Chips are $20 apart in $D400-$D7FF.
    const controls = [];
    for (let chip = 0; chip < numChips; chip++) {
        const base = SID_BASE + chip * CHIP_STRIDE;
        for (const reg of VOICE_CONTROL_REGS) controls.push(base + reg);
    }

    let ran = 0, quiet = 0, leading = 0, stillLeading = true;
    for (let c = 0; play && c < calls; c++) {
        if (play(PLAY_CYCLE_CAP) === 0) break;
        ran++;
        let audible = false;
        for (const addr of controls) {
            const ctrl = api.rd(addr);
            if ((ctrl & CTRL_GATE) && !(ctrl & CTRL_TEST) && (ctrl & CTRL_WAVEFORMS)) { audible = true; break; }
        }
        if (audible) { stillLeading = false; continue; }
        quiet++;
        if (stillLeading) leading++;
    }

    const leadingSeconds = leading * framesPerCall / frameHz;
    return {
        frames: Math.round(ran * framesPerCall),
        quietFrames: Math.round(quiet * framesPerCall),
        leadingQuietFrames: Math.round(leading * framesPerCall),
        leadingSeconds,
        // Only a lead-in the listener can actually hear is a defect. Rendering
        // it costs a second or two of audio at most, and only when there is a
        // lead-in worth asking about.
        leadingAudible: leadingSeconds >= 1 && soundsDuring(module, sidBytes, subtune, leadingSeconds),
        quietFraction: ran ? quiet / ran : 0,
    };
}

/** Does the tune make a sound in its first `seconds`? Exported for
 *  scripts/test-shadow-detect.js. */
export function soundsDuring(module, sidBytes, subtune, seconds) {
    const SAMPLE_RATE = 22050;          // plenty to tell sound from silence
    const SILENCE = 0.004;              // ~-48 dB, the same floor the bake uses
    const cw = (n, r, a) => module.cwrap(n, r, a);
    const api = {
        init: cw('audio_init', null, ['number']),
        load: cw('audio_load_sid', 'number', ['number', 'number']),
        setSubtune: cw('audio_set_subtune', null, ['number']),
        generate: cw('audio_generate', 'number', ['number', 'number']),
        cleanup: cw('audio_cleanup', null, []),
    };
    let sidPtr = 0, bufPtr = 0;
    try {
        api.init(SAMPLE_RATE);
        sidPtr = module._malloc(sidBytes.length);
        module.HEAPU8.set(sidBytes, sidPtr);
        if (api.load(sidPtr, sidBytes.length) < 0) return true;   // cannot tell: do not warn
        // audio_set_subtune is what runs init, so subtune 0 needs it too.
        api.setSubtune(subtune);
        const CHUNK = 4096;
        bufPtr = module._malloc(CHUNK * 2);
        let left = Math.floor(seconds * SAMPLE_RATE);
        while (left > 0) {
            const want = Math.min(CHUNK, left);
            const got = api.generate(bufPtr, want);
            if (got <= 0) break;
            const view = new Int16Array(module.HEAPU8.buffer, bufPtr, got);
            for (let i = 0; i < got; i++) {
                if (Math.abs(view[i] / 32768) >= SILENCE) return true;
            }
            left -= got;
        }
        return false;
    } catch (e) {
        return true;   // no measurement is not evidence of silence
    } finally {
        if (module._free) { if (bufPtr) module._free(bufPtr); if (sidPtr) module._free(sidPtr); }
        try { api.cleanup(); } catch (e) { /* best-effort */ }
    }
}

// Just the order-consistency check. Dead: nothing calls it; analyzeShadow
// makes the same check as part of the full analysis.
export function detectWriteOrder(module, sidBytes, opts) {
    const api = makeAnalyserApi(module);
    const ord = dominantOrder(loadAndRun(module, api, sidBytes, opts) || []);
    return { ...ord, suitable: ord.consistency >= 0.90 && ord.order.length > 0 };
}
