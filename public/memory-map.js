// memory-map.js - which RAM a tune uses, found by running it on the 6510
// analyser in sidquake.wasm. The exporter lays the player out around it, and
// the page takes the tune's play rate and chip count from the same run.
//
// This does the job of sid_analyze (wasm/sid_processor.cpp) from JS, on the CPU
// calls that module exports, so it can take one song at a time, yield while it
// works, be cancelled, and run in the bake worker (spectrometer-bake-core.js
// mapMemory). scripts/test-memory-map.js holds the two to the same answers.

import { parseSidHeader } from './psid.js';
import { PLAY_CYCLE_CAP, makeAnalyserApi, playTiming, startTune } from './analyser-session.js';
import { yieldToEventLoop } from './spectrometer-bake.js';

const MEM_EXECUTE = 1 << 0;
const MEM_WRITE = 1 << 2;

// How much music each song is stepped through, in raster frames: ten minutes.
// A multispeed song makes several play calls in each.
export const MAP_FRAMES = 30000;

// Emulated cycles one song may spend in play: every one of those frames, full.
const SONG_CYCLE_BUDGET = MAP_FRAMES * 19656;
// ...and all the songs asked for together, about 20 s of work. Songs run in
// turn, each allowed an equal share of what the ones before it left.
const PLAY_CYCLE_BUDGET = 3e9;
// Init's budgets, as in sid_analyze: overall, and for any one song.
const INIT_CYCLE_BUDGET = 60000000;
const INIT_CYCLES_MAX = 20000000;
// What a play call costs to make besides its own cycles.
const CALL_OVERHEAD_CYCLES = 50;

// Less contiguous RAM than any player's code needs. With no free block this
// big nothing can be exported, however the rest of the run would turn out.
export const MIN_PLAYER_BYTES = 0x0600;
// Where a player's code can go: see findSafeMemoryForRoutines in prg-builder.js.
const CODE_RAM = [[0x0900, 0xD000], [0xE000, 0xFFFA]];

const CHECK_CALLS = 2000;       // play calls between looks at rate and free RAM
const YIELD_MS = 40;

const SID_SLOTS = 48;           // $20-byte slots: 32 in $D400-$D7FF, 16 in $DE00-$DFFF
const slotAddress = (i) => (i < 32 ? 0xD400 + i * 0x20 : 0xDE00 + (i - 32) * 0x20);
// The slot a v3/v4 header's extra SID address names, or -1 for one the PSID
// spec does not allow (even values in $42-$7F and $E0-$FE only).
function headerSlot(address) {
    const b = (address >> 4) & 0xff;
    if (!address || (b & 1) || !((b >= 0x42 && b <= 0x7F) || (b >= 0xE0 && b <= 0xFE))) return -1;
    return address >= 0xDE00 ? 32 + ((address - 0xDE00) >> 5) : (address - 0xD400) >> 5;
}

function hasRoomForPlayer(written, loadAddress, endAddress) {
    for (const [lo, hi] of CODE_RAM) {
        let free = 0;
        for (let a = lo; a < hi; a++) {
            free = written[a] || (a >= loadAddress && a < endAddress) ? 0 : free + 1;
            if (free >= MIN_PLAYER_BYTES) return true;
        }
    }
    return false;
}

/**
 * Run `subtunes` (0-indexed) of a tune and collect what they touch.
 *
 * options: { subtunes = [0], frames = MAP_FRAMES, playCycleBudget, signal }.
 *
 * Returns, over all of those songs together:
 *   modifiedAddresses      every address init or play wrote, ascending
 *   saveRestoreAddresses   the ones to save and restore around an extra play
 *                          call: play's own writes, or all of them when a run
 *                          was cut short and play's may be incomplete
 *   zpAddresses, sidWrites (Map register -> count), codeBytes, dataBytes
 *   sidChipCount, sidChipAddresses
 *   callsPerFrameBySong    { song index: play calls a frame }
 *   numCallsPerFrame       the first listed song's rate
 *   requiredCallsPerFrame  the fastest song's rate
 *   ciaTimerDetected, ciaTimerValue    the first listed song's
 *   maxCycles, longestInitCycles, playCalls
 *   initTimeouts, playTimeouts   songs with a call that never returned
 *   truncatedSongs         songs stopped by the cycle budget
 *   memoryFull             no room is left for any player; the run stopped there
 */
export async function mapMemory(module, sidBytes, options = {}) {
    const { subtunes = [0], frames = MAP_FRAMES, playCycleBudget = PLAY_CYCLE_BUDGET, signal } = options;
    const h = parseSidHeader(sidBytes);
    if (!h) throw new Error('Not a SID file');
    const api = makeAnalyserApi(module);
    const lastCycles = module.cwrap('cpu_get_last_execution_cycles', 'number', []);
    const chipUsed = module.cwrap('cpu_get_sid_chip_used', 'number', ['number']);
    const clearChips = module.cwrap('cpu_reset_sid_chip_usage', null, []);
    const endAddress = Math.min(0x10000, h.loadAddress + sidBytes.length - h.musicStart);

    const written = new Uint8Array(0x10000);
    const playWritten = new Uint8Array(0x10000);
    const executed = new Uint8Array(0x10000);
    const regWrites = new Uint32Array(0x20);
    const chips = new Uint8Array(SID_SLOTS);
    chips[0] = 1;                                  // every C64 has one at $D400
    for (const a of [h.secondSidAddress, h.thirdSidAddress]) {
        const slot = headerSlot(a);
        if (slot >= 0) chips[slot] = 1;
    }
    const out = {
        callsPerFrameBySong: {}, numCallsPerFrame: 1, requiredCallsPerFrame: 1,
        ciaTimerDetected: false, ciaTimerValue: 0,
        maxCycles: 0, longestInitCycles: 0, playCalls: 0,
        initTimeouts: 0, playTimeouts: 0, truncatedSongs: 0, memoryFull: false,
    };

    // Fold the access flags since the last reset into the totals.
    const collect = (duringPlay) => {
        for (let a = 0; a < 0x10000; a++) {
            const flags = api.access(a);
            if (flags & MEM_WRITE) { written[a] = 1; if (duringPlay) playWritten[a] = 1; }
            if (flags & MEM_EXECUTE) executed[a] = 1;
        }
    };
    const collectSidWrites = () => { for (let r = 0; r < 0x20; r++) regWrites[r] += api.sidWrites(r); };

    let lastYield = performance.now();
    const breathe = async () => {
        if (performance.now() - lastYield > YIELD_MS) {
            await yieldToEventLoop();
            lastYield = performance.now();
        }
        if (signal && signal.aborted) {
            const e = new Error('Analysis cancelled');
            e.name = 'AbortError';
            throw e;
        }
    };

    const initCap = Math.min(INIT_CYCLES_MAX, Math.floor(INIT_CYCLE_BUDGET / subtunes.length));
    let budget = playCycleBudget;
    for (let i = 0; i < subtunes.length && !out.memoryFull; i++) {
        const subtune = subtunes[i];
        await breathe();
        const { play, returned } = startTune(module, api, sidBytes, h, { subtune, isNtsc: h.isNtsc, initCap });
        const initCycles = lastCycles();
        const cia = { written: !!api.ciaWritten(), lo: api.ciaLo(), hi: api.ciaHi() };
        collect(false);
        collectSidWrites();
        out.callsPerFrameBySong[subtune] = 1;
        if (!returned) { out.initTimeouts++; continue; }
        out.longestInitCycles = Math.max(out.longestInitCycles, initCycles);

        // Start play with clean flags, so its writes can be told from init's.
        // Chips are counted from play too: an init that clears the whole
        // $D400-$D7FF mirror range would otherwise read as 32 SIDs.
        api.reset();
        clearChips();

        // The timer as init left it, or as play has set it since.
        const timing = () => {
            const latch = (api.ciaLo() || cia.lo) | ((api.ciaHi() || cia.hi) << 8);
            const t = playTiming({ speed: h.speed, subtune, isNtsc: h.isNtsc,
                ciaWritten: cia.written || !!api.ciaWritten(), latch });
            return { calls: t.callsPerFrame, latch };
        };

        let share = Math.min(SONG_CYCLE_BUDGET, budget / (subtunes.length - i));
        let rate = timing(), spent = 0, call = 0;
        if (!play) out.playTimeouts++;
        for (; play && call < frames * rate.calls; call++) {
            if (call % CHECK_CALLS === 0) {
                await breathe();
                collect(true);
                if (!hasRoomForPlayer(written, h.loadAddress, endAddress)) { out.memoryFull = true; break; }
                rate = timing();
            }
            if (spent >= share) { out.truncatedSongs++; break; }
            if (!play(PLAY_CYCLE_CAP)) { out.playTimeouts++; break; }
            const cycles = lastCycles();
            spent += cycles + CALL_OVERHEAD_CYCLES;
            if (cycles > out.maxCycles) out.maxCycles = cycles;
        }
        budget -= spent;
        out.playCalls += call;

        collect(true);
        collectSidWrites();
        for (let s = 0; s < SID_SLOTS; s++) if (chipUsed(s)) chips[s] = 1;
        rate = timing();
        out.callsPerFrameBySong[subtune] = rate.calls;
        out.requiredCallsPerFrame = Math.max(out.requiredCallsPerFrame, rate.calls);
        if (i === 0) {
            out.numCallsPerFrame = rate.calls;
            out.ciaTimerDetected = ((h.speed >>> Math.min(subtune, 31)) & 1) === 1
                && (cia.written || !!api.ciaWritten()) && rate.latch > 0;
            out.ciaTimerValue = out.ciaTimerDetected ? rate.latch : 0;
        }
    }

    const list = (set, end = 0x10000) => {
        const r = [];
        for (let a = 0; a < end; a++) if (set[a]) r.push(a);
        return r;
    };
    const cutShort = out.initTimeouts || out.playTimeouts || out.truncatedSongs || out.memoryFull;
    let codeBytes = 0;
    for (let a = h.loadAddress; a < endAddress; a++) codeBytes += executed[a];
    const sidChipAddresses = [];
    for (let s = 0; s < SID_SLOTS; s++) if (chips[s]) sidChipAddresses.push(slotAddress(s));
    const sidWrites = new Map();
    regWrites.forEach((n, r) => { if (n) sidWrites.set(r, n); });
    return {
        ...out,
        modifiedAddresses: list(written),
        saveRestoreAddresses: list(cutShort ? written : playWritten),
        zpAddresses: list(written, 0x100),
        sidWrites,
        codeBytes, dataBytes: endAddress - h.loadAddress - codeBytes,
        sidChipCount: sidChipAddresses.length, sidChipAddresses,
    };
}
