#!/usr/bin/env node
// test-frame-budget.js - public/frame-budget.js: a tune's play cycles per
// frame read off the analyser CPU, the redraw rate stepped through them, and
// the envelope rule (keep it unless it drops more than 15% of redraws and the
// lighter build would not).
//
// Usage: node scripts/test-frame-budget.js
// Requires public/sidquake.wasm. Exits non-zero on failure.

const fs = require('fs');
const path = require('path');
const { psid } = require('./lib/psid-asm.js');

const ROOT = path.join(__dirname, '..');
const FRAME = 19656;

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

(async () => {
    const { playCycleProfile, frameRate, chooseEnvelope } = await import('../public/frame-budget.js');
    const factory = require(path.join(ROOT, 'public/sidquake.js'));
    const M = await factory({ wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')),
        print: () => {}, printErr: () => {} });

    console.log('play cycles');
    {
        // init: RTS; play: LDX #n / DEX / BNE / RTS, 5 cycles a pass.
        const tune = (n) => psid({ play: 0x1001, code: Uint8Array.from([0x60, 0xa2, n, 0xca, 0xd0, 0xfd, 0x60]) });
        const run = (n) => playCycleProfile(M, tune(n), { initAddress: 0x1000, playAddress: 0x1001,
            loadAddress: 0x1000, frames: 10 });
        const a = run(10), b = run(110);
        check(a.sum.length === 10 && a.callsPerFrame === 1, 'one call a frame, one entry a frame',
            `${a.sum.length} entries, ${a.callsPerFrame} calls`);
        check(b.sum.every((c, i) => c - a.sum[i] === 500), '100 more passes read as 500 more cycles',
            `${a.sum[0]} -> ${b.sum[0]}`);
        check(a.first.every((c, i) => c === a.sum[i]), 'the frame call is the whole frame on a 1x tune');
    }

    console.log('redraw rate');
    {
        const flat = (cycles, n = 100) => ({ sum: new Array(n).fill(cycles), first: new Array(n).fill(cycles) });
        const model = (renderCycles) => ({ fixed: 4000, perChip: 0, peek: 0, renderCycles });
        // Main loop gets FRAME - 4000 - 2000 = 13656 a frame.
        check(frameRate(flat(2000), model(13000)) === 1, 'a redraw that fits a frame runs every frame');
        check(frameRate(flat(2000), model(14000)) === 0.5, 'one that needs a second frame runs every other');
        check(Math.abs(frameRate(flat(2000), model(28000)) - 1 / 3) < 0.01, 'one that needs a third runs every third',
            `${frameRate(flat(2000), model(28000))}`);
        const peek = { ...model(13000), peek: 1 };
        check(frameRate(flat(1000), peek) === 1 && frameRate(flat(2000), peek) === 0.5,
            'the realtime peek plays the frame call twice');
        const chips = { ...model(13000), perChip: 500 };
        check(frameRate(flat(2000), chips, 1) === 1 && frameRate(flat(2000), chips, 2) === 0.5,
            'each chip adds its share');
        check(frameRate(flat(2000), { ...model(13000), frameCycles: FRAME - 1000 }) === 0.5,
            'cycles the VIC takes come off the frame');
        // Every tenth frame heavy: 10 of 100 frames lose their redraw and push
        // the next one along.
        const spiky = flat(2000);
        for (let f = 0; f < 100; f += 10) { spiky.sum[f] = 9000; spiky.first[f] = 9000; }
        const r = frameRate(spiky, model(13000));
        check(r > 0.85 && r < 0.95, 'occasional heavy frames drop some redraws', `${r}`);
        check(frameRate(flat(FRAME), model(1000)) === 0, 'a frame with nothing left never redraws');
    }

    console.log('envelope rule');
    {
        const flat = { sum: new Array(100).fill(2000), first: new Array(100).fill(2000) };
        const m = (renderCycles) => ({ fixed: 4000, perChip: 0, peek: 0, renderCycles });
        const fits = m(13000), halves = m(14000);
        check(chooseEnvelope(flat, { on: fits, off: fits }).on, 'kept when it costs nothing');
        check(!chooseEnvelope(flat, { on: halves, off: fits }).on, 'left out when that brings back full rate');
        check(chooseEnvelope(flat, { on: halves, off: halves }).on, 'kept when leaving it out would not help');
        const r = chooseEnvelope(flat, { on: halves, off: fits });
        check(r.dropOn === 0.5 && r.dropOff === 0, 'reports both drop rates', JSON.stringify(r));
    }

    console.log(failures ? `\n${failures} failure(s)` : '\nall frame budget checks pass');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
