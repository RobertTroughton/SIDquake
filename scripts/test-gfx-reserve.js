#!/usr/bin/env node
// test-gfx-reserve.js - graphics a player builds at startup keep their memory.
//
// A player may build graphics below its image at run time (a layout's
// extraGraphics, e.g. a second charset). The exporter only keeps code, the tune
// and the baked data off the graphics it knows about, so for each bar player
// this declares such a block, places the player the way an export does
// (prg-builder previewPlacement, files read from public/) with a tune that
// fills $0900-$48FF and VIC bank $4000 preferred - the first free page for the
// code is then $4900, inside the block - and checks that nothing but the
// graphics lands on it, and that the plan holds a component for it, so the
// placements after it (baked data) avoid it too. No shipped config has
// extraGraphics at present, hence the made-up block.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PUB = path.join(ROOT, 'public');
global.window = {};
global.CompressorManager = class {};
global.PETSCIISanitizer = class {};
global.fetch = async (url) => {
    const file = path.join(PUB, String(url).replace(/^\.?\//, ''));
    const ok = fs.existsSync(file);
    const bytes = ok ? fs.readFileSync(file) : null;
    return {
        ok, statusText: ok ? 'OK' : 'not found',
        json: async () => JSON.parse(bytes.toString('utf8')),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    };
};
require(path.join(PUB, 'prg-builder.js'));

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

(async () => {
    const SID_AT = 0x0900, SID_LEN = 0x4000;
    const sid = new Uint8Array(SID_LEN);
    const prg = path.join(PUB, 'prg');
    let players = 0;
    for (const f of fs.readdirSync(prg).filter(n => n.endsWith('.gfx.json')).sort()) {
        const gfx = JSON.parse(fs.readFileSync(path.join(prg, f), 'utf8'));
        if (!/^Raistlin/.test(gfx.player)) continue;
        const block = { name: 'Graphics: built at startup', addr: '0x4900', len: '0x00F0' };
        for (const variant of gfx.variants) {
            const cfgFile = path.join(prg, variant.toLowerCase() + '.json');
            if (!fs.existsSync(cfgFile)) continue;
            players++;
            const config = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
            for (const layout of Object.values(config.layouts)) layout.extraGraphics = [block];
            const exporter = new window.SIDquakePRGExporter({});
            let result;
            try {
                result = await exporter.previewPlacement(config, SID_AT, sid, 0x4000);
            } catch (e) {
                check(false, `${variant}: placed`, e.message);
                continue;
            }
            const bank = result.plan.gfxBankBase;
            const start = bank + parseInt(block.addr) - 0x4000, end = start + parseInt(block.len);
            const comps = exporter.builder ? result.info.components || [] : [];
            const over = comps.filter(c => c.loadAddress < end && start < c.loadAddress + c.size);
            const intruders = over.filter(c => !/^Graphics/.test(c.name));
            check(intruders.length === 0, `${variant}: nothing but graphics on the block`,
                `$${start.toString(16)}-$${(end - 1).toString(16)}` +
                (intruders.length ? ': ' + intruders.map(c => `${c.name} @$${c.loadAddress.toString(16)}`).join(', ') : ''));
            check(over.some(c => c.name === block.name && c.loadAddress <= start && c.loadAddress + c.size >= end),
                `${variant}: the plan holds the block as a component`);
        }
    }
    check(players > 0, 'at least one player checked');
    console.log(failures ? `\n${failures} failed` : '\nall blocks reserved');
    process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
