#!/usr/bin/env node
/**
 * test-shadow-detect.js - the offline checks behind the shadow-register bar
 * method and the VU-visibility warning (public/spectrometer-shadow-detect.js),
 * on tunes built here from a few bytes of 6502.
 *
 *   - Store sites are collected from the code the tune runs, so the scan has to
 *     run long enough to reach every one: a site first reached after the scan
 *     stops is left unpatched in the export, and its writes are replaced by
 *     stale mirror values every frame.
 *   - An init that takes more than 2 M cycles (Slanted's does) has to finish
 *     before play is driven, or the scan sees a half-built tune.
 *   - A play address of 0 is the interrupt handler init installed.
 *   - The audio check behind the warning runs init for subtune 0 too.
 *   - Only executed opcodes are store sites: operand bytes that happen to read
 *     8D xx D4 are not.
 *   - The VU check measures its lead-in in raster frames, so a multispeed
 *     tune's several play calls per frame are not each counted as one.
 *   - Music that would run past $FFFF is cut there, as sid_analyze refuses
 *     it, rather than wrapping round into zero page.
 *   - A play call that outruns its cycle budget ends the scan, and a tune whose
 *     scan ended early is not suitable: later stores were never seen.
 *   - An export that keeps every song needs every song's stores redirected.
 *
 * Needs public/sidquake.wasm; no browser. Run with
 * `node scripts/test-shadow-detect.js`.
 */

const fs = require('fs');
const path = require('path');
const { psid, asm } = require('./lib/psid-asm.js');

const ROOT = path.join(__dirname, '..');

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

async function main() {
    const factory = require(path.join(ROOT, 'public/sidquake.js'));
    const M = await factory({
        wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')),
        print: () => {}, printErr: () => {},
    });
    const { analyzeShadow, analyzeVuVisibility, soundsDuring } = await import('../public/spectrometer-shadow-detect.js');
    const { fingerprintTune } = await import('../public/loop-prepass.js');

    console.log('a store site first reached 36 s in');
    {
        const code = Uint8Array.from([
            0xa9, 0x00, 0x8d, 0x00, 0x11, 0x8d, 0x01, 0x11, 0x60,   // init: clear the frame counter
            0xee, 0x00, 0x11, 0xd0, 0x03, 0xee, 0x01, 0x11,         // play: INC counter (16-bit)
            0xad, 0x01, 0x11, 0xc9, 0x07, 0xb0, 0x04,               // counter >= $700 (1792 frames)?
            0x8d, 0x00, 0xd4, 0x60,                                 // no: STA $D400
            0x8d, 0x01, 0xd4, 0x60,                                 // yes: STA $D401
        ]);
        const bytes = psid({ play: 0x1009, code });
        const r = analyzeShadow(M, bytes, { initAddress: 0x1000, playAddress: 0x1009, loadAddress: 0x1000, subtune: 0, numChips: 1 });
        check(r.storeSites.length === 2, 'both store sites are found', `${r.storeSites.length}`);
        check(r.suitable && r.leakedWrites === 0, 'and the redirect is complete', `leaked ${r.leakedWrites}`);
    }

    console.log('an init that runs for about 4 M cycles');
    {
        const code = Uint8Array.from([
            0xa9, 0x0c, 0x85, 0xfb,                     // 12 outer passes
            0xa2, 0x00, 0xa0, 0x00,                     // outer: X = Y = 0
            0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xfa,         // inner: 65536 x DEX/BNE
            0xc6, 0xfb, 0xd0, 0xf2,                     // DEC $FB / BNE outer
            0xa9, 0x01, 0x8d, 0x00, 0x11, 0x60,         // init done: flag = 1
            0xad, 0x00, 0x11, 0xf0, 0x03,               // play: only once init finished
            0x8d, 0x00, 0xd4, 0x60,                     //   STA $D400
        ]);
        const bytes = psid({ play: 0x1018, code });
        const r = analyzeShadow(M, bytes, { initAddress: 0x1000, playAddress: 0x1018, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 100 });
        check(r.storeSites.length === 1, 'play runs against the finished init', `${r.storeSites.length} site(s)`);
    }

    console.log('play address 0, handler on $0314');
    {
        const code = asm(0x1000, [
            0xa9, '<irq', 0x8d, 0x14, 0x03, 0xa9, '>irq', 0x8d, 0x15, 0x03, 0x60,
            'irq:', 0x8d, 0x00, 0xd4,           // STA $D400
            0x4c, 0x31, 0xea,                   // JMP $EA31
        ]);
        const bytes = psid({ play: 0, code });
        const r = analyzeShadow(M, bytes, { initAddress: 0x1000, playAddress: 0, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 100 });
        check(r.storeSites.length === 1 && r.storeSites[0] === 0x0d, 'the handler\'s store is found',
            JSON.stringify(r.storeSites));
    }

    console.log('operand bytes that look like a store');
    {
        // play: LDX #$8D / LDY #$D4 / STA $D400 / RTS - the first two operands
        // read 8D A0 D4, the shape of STA $D4A0.
        const code = Uint8Array.from([0x60, 0xa2, 0x8d, 0xa0, 0xd4, 0x8d, 0x00, 0xd4, 0x60]);
        const bytes = psid({ play: 0x1001, code });
        const r = analyzeShadow(M, bytes, { initAddress: 0x1000, playAddress: 0x1001, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 50 });
        check(r.storeSites.length === 1 && r.storeSites[0] === 7, 'only the real store is a site', JSON.stringify(r.storeSites));
    }

    console.log('the audio check runs init for subtune 0');
    {
        // init starts a sawtooth at full volume; play does nothing.
        const code = Uint8Array.from([
            0xa9, 0x0f, 0x8d, 0x18, 0xd4,               // volume 15
            0xa9, 0x10, 0x8d, 0x01, 0xd4,               // frequency hi
            0xa9, 0x00, 0x8d, 0x05, 0xd4,               // attack/decay 0
            0xa9, 0xf0, 0x8d, 0x06, 0xd4,               // sustain 15
            0xa9, 0x21, 0x8d, 0x04, 0xd4,               // sawtooth + gate
            0x60,
            0x60,                                       // play: RTS
        ]);
        const bytes = psid({ play: 0x101a, code });
        check(soundsDuring(M, bytes, 0, 1) === true, 'the tune is heard');
    }

    console.log('a multispeed tune silent for its first 149 play calls');
    {
        // init: CIA timer latch 6551, so play runs every 6552 cycles - three
        // calls a PAL frame. play: gate a pulse from the 150th call on.
        const code = Uint8Array.from([
            0xa9, 0x97, 0x8d, 0x04, 0xdc, 0xa9, 0x19, 0x8d, 0x05, 0xdc, 0x60,
            0xee, 0x00, 0x11, 0xad, 0x00, 0x11, 0xc9, 0x96, 0x90, 0x05,
            0xa9, 0x41, 0x8d, 0x04, 0xd4, 0x60,
        ]);
        const bytes = psid({ play: 0x100b, code });
        bytes[0x15] = 1;                                // speed bit: song 1 is CIA-timed
        const r = analyzeVuVisibility(M, bytes, { initAddress: 0x1000, playAddress: 0x100b, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 300 });
        check(Math.abs(r.leadingSeconds - 149 / 3 / 50.1245) < 0.05, 'the lead-in is ~1 s, not 3',
            `${r.leadingSeconds.toFixed(2)} s`);
        check(r.frames === 300, 'it steps 300 frames, not 300 calls', `${r.frames}`);
    }

    console.log('music loaded at $FFF8 that runs 8 bytes past $FFFF');
    {
        const code = new Uint8Array(16).fill(0xab);
        code[0] = 0x60; code[1] = 0x60;                 // init and play: RTS
        const bytes = psid({ load: 0xfff8, init: 0xfff8, play: 0xfff9, code });
        const opts = { initAddress: 0xfff8, playAddress: 0xfff9, loadAddress: 0xfff8, subtune: 0, numChips: 1, frames: 2 };
        const rd = (a) => M._cpu_read_memory(a);
        analyzeVuVisibility(M, bytes, opts);
        check(rd(0xfff9) === 0x60 && rd(0xffff) === 0xab, 'VU check: the part that fits is loaded');
        check(rd(0x0004) !== 0xab, 'VU check: nothing wraps into zero page', `$0004 = $${rd(0x0004).toString(16)}`);
        analyzeShadow(M, bytes, opts);
        check(rd(0x0004) !== 0xab, 'shadow scan: nothing wraps into zero page', `$0004 = $${rd(0x0004).toString(16)}`);
        fingerprintTune(M, bytes, { maxFrames: 2 });
        check(rd(0xfff9) === 0x60 && rd(0x0004) !== 0xab, 'loop pre-pass: loaded up to $FFFF and no further',
            `$0004 = $${rd(0x0004).toString(16)}`);
    }

    console.log('a play call of about 62,000 cycles');
    {
        const code = Uint8Array.from([
            0x60,                                       // init: RTS
            0xa0, 0x30,                                 // play: 48 passes
            0xa2, 0x00, 0xca, 0xd0, 0xfd,               //   of 256 x DEX/BNE
            0x88, 0xd0, 0xf8,
            0xa9, 0x41, 0x8d, 0x04, 0xd4, 0x60,         //   then gate a pulse
        ]);
        const bytes = psid({ play: 0x1001, code });
        const r = analyzeVuVisibility(M, bytes, { initAddress: 0x1000, playAddress: 0x1001, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 10 });
        check(r.frames === 0, 'the VU check stops at the play budget', `${r.frames} frame(s) ran`);
    }

    console.log('a scan that ends before a store it cannot redirect');
    {
        // play counts its calls. The 20th takes about 62,000 cycles; from the
        // 21st on it also writes $D401 through a zero-page pointer.
        const code = asm(0x1000, [
            0xa9, 0x01, 0x85, 0xfb, 0xa9, 0xd4, 0x85, 0xfc, 0x60,
            'play:', 0xee, 0x00, 0x11, 0x8d, 0x00, 0xd4,
            0xad, 0x00, 0x11, 0xc9, 20, 0xd0, 0x0a,
            0xa0, 0x30, 0xa2, 0x00, 0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xf8,
            0x90, 0x04, 0xa0, 0x00, 0x91, 0xfb, 0x60,
        ]);
        const r = analyzeShadow(M, psid({ play: 0x1009, code }), { initAddress: 0x1000, playAddress: 0x1009, loadAddress: 0x1000, subtune: 0, numChips: 1, frames: 100 });
        check(r.timedOut === true && !r.suitable, 'is not called suitable', `timedOut ${r.timedOut}, suitable ${r.suitable}`);
    }

    console.log('two songs, each with a store of its own');
    {
        // init keeps the song number; play stores to $D400, or $D401 for song 2,
        // and with `indirect` song 2 stores through a pointer instead.
        const tune = (indirect) => psid({ play: 0x100c, songs: 2, code: asm(0x1000, [
            0x8d, 0x00, 0x11, 0xa9, 0x01, 0x85, 0xfb, 0xa9, 0xd4, 0x85, 0xfc, 0x60,
            0xa0, 0x00, 0xad, 0x00, 0x11, 0xd0, 0x04, 0x8d, 0x00, 0xd4, 0x60,
            ...(indirect ? [0x91, 0xfb, 0xea] : [0x8d, 0x01, 0xd4]), 0x60,
        ]) });
        const opts = { initAddress: 0x1000, playAddress: 0x100c, loadAddress: 0x1000, numChips: 1, frames: 50 };
        const one = analyzeShadow(M, tune(false), { ...opts, subtune: 0 });
        const both = analyzeShadow(M, tune(false), { ...opts, subtune: 0, subtunes: [0, 1] });
        check(one.storeSites.length === 1, 'song 1 alone has one site');
        check(both.storeSites.length === 2 && both.suitable, 'both songs have two, all redirected', JSON.stringify(both.storeSites));
        check(analyzeShadow(M, tune(true), { ...opts, subtune: 0 }).suitable, 'a store song 1 never makes does not count against it alone');
        const bad = analyzeShadow(M, tune(true), { ...opts, subtune: 0, subtunes: [0, 1] });
        check(!bad.suitable && bad.leakedWrites > 0, 'but rules out keeping both songs', `leaked ${bad.leakedWrites}`);
    }

    console.log('real files whose songs use different stores');
    for (const [name, songs] of [['robhubbard-humanrace', 5], ['robhubbard-thingonaspring', 17],
        ['martingalway-parallax-multisong', 5], ['charlesdeenen-mrheli-multisong', 5]]) {
        const { parseSidHeader } = await import('../public/psid.js');
        const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, 'SID', name + '.sid')));
        const h = parseSidHeader(bytes);
        const r = analyzeShadow(M, bytes, { ...h, subtune: 0, numChips: 1, frames: 3000,
            subtunes: Array.from({ length: songs }, (_, i) => i) });
        check(r.suitable, name, `leaked ${r.leakedWrites}, ${r.storeSites.length} sites`);
    }

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
