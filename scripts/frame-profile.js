#!/usr/bin/env node
/**
 * frame-profile.js - where does a bar player's frame go? Measured in VICE.
 *
 * Boots an exported .prg in VICE, finds where the exporter put the player's
 * code, and breaks on the entry of each profiled routine and on the return
 * address of every `jsr` to it. Each hit records VICE's clock and the beam
 * line, so every routine gets an inclusive cycle cost (nested IRQ work
 * included, as on the real machine) and the line it finished on.
 *
 * The symbol addresses come from assembling the player's CODE_ONLY build at
 * $1000 (as gen-reloc-codeonly.js does) with -vicesymbols and shifting them by
 * the page the code was found at in RAM. Routines entered only by `jmp` (the
 * tail of AnalyseMusic, for one) have no return address: their time ends at
 * the parent's return.
 *
 * Needs VICE (`apt-get install -y vice xvfb`; ROMs from roms/) and java.
 *
 *   node scripts/frame-profile.js export.prg
 *   node scripts/frame-profile.js export.prg --asm=SIDPlayers/RaistlinBars/RaistlinBars.asm \
 *       --define=SPECTROMETER_SHADOW --skip=500 --frames=100
 *
 * --skip is music frames to let go by first (the tune's intro is often quiet),
 * --frames how many to record. Make the .prg with scripts/export-prg.js.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');

const ROOT = path.join(__dirname, '..');
const FRAME_CYCLES = 312 * 63;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const DEFAULT_LABELS = [
    'MusicFrameHandler', 'MusicCall_Frame', 'BackupSIDMemory', 'SIDPlay', 'RestoreSIDMemory',
    'AnalyzeSIDRegisters', 'FrameCall', 'UpdateBars', 'UpdateSprites',
    'UpdateTimer', 'MusicCall_Other', 'RenderBars', 'CommitBarColours'
];

// Main-loop routines: their cost is also reported without the IRQ work that
// interrupted them (the frame handler up to FrameCall's return, and IRQ_ONLY).
const MAIN_LOOP = new Set(['RenderBars', 'CommitBarColours']);
// Routines that run only from an interrupt on their own (not from FrameCall):
// CIA music calls.
const IRQ_ONLY = new Set(['MusicCall_Other']);

/** A line-oriented client for VICE's remote (text) monitor (as vice-play-rate.js). */
class Monitor {
    constructor(sock) { this.sock = sock; this.buf = ''; sock.setEncoding('utf8'); sock.on('data', d => { this.buf += d; }); }
    static async connect(port) {
        for (let i = 0; i < 60; i++) {
            try {
                const s = await new Promise((res, rej) => {
                    const c = net.connect(port, '127.0.0.1');
                    c.once('connect', () => res(c));
                    c.once('error', rej);
                });
                const mon = new Monitor(s);
                await mon.settle();
                return mon;
            } catch (e) { await sleep(500); }
        }
        throw new Error('the remote monitor never came up on port ' + port);
    }
    // Stopping the emulator can print more than one prompt, late on a busy
    // machine; one left over would be taken for the next command's answer.
    async settle() {
        this.sock.write('\n');
        for (let i = 0; i < 100 && !this.buf; i++) await sleep(100);
        for (let seen = -1; seen !== this.buf.length;) { seen = this.buf.length; await sleep(500); }
    }
    async cmd(line, timeoutMs = 5000) {
        this.buf = '';
        this.sock.write(line + '\n');
        const end = Date.now() + timeoutMs;
        for (;;) {
            if (/\(C:\$[0-9a-f]{4}\)/i.test(this.buf)) return this.buf;
            if (Date.now() > end) return this.buf;
            await sleep(2);
        }
    }
}

/** CODE_ONLY build at $1000 / gfx bank 1: the blob and its VICE symbols. */
function assemble(asm, defines) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fprof-'));
    const out = path.join(tmp, 'code.bin');
    const args = ['-jar', path.join(ROOT, 'KickAss.jar'), ':loadAddress=4096', ':sysAddress=4352',
        ':dataAddress=4096', ':gfxBank=1', '-define', 'CODE_ONLY'];
    for (const d of defines) args.push('-define', d);
    args.push(path.join(ROOT, asm), '-binfile', '-vicesymbols', '-symbolfiledir', tmp, '-o', out);
    execFileSync('java', args, { stdio: 'pipe', cwd: ROOT });
    const syms = {};
    const vs = fs.readFileSync(path.join(tmp, path.basename(asm).replace(/\.asm$/, '.vs')), 'utf8');
    for (const m of vs.matchAll(/^al C:([0-9a-f]{4}) \.(\S+)$/gim)) {
        if (!(m[2] in syms)) syms[m[2]] = parseInt(m[1], 16);
    }
    // Data-block jump slots (INC/common.asm): .vars, so not in the symbol file.
    Object.assign(syms, { SIDPlay: 0x1003, BackupSIDMemory: 0x1006, RestoreSIDMemory: 0x1009 });
    return { bin: fs.readFileSync(out), syms };
}

/** The page whose RAM matches the blob best (relocated bytes differ; the rest match). */
function findCodePage(ram, bin) {
    let best = { page: -1, score: 0 };
    for (let p = 0; p + bin.length <= 0x10000; p += 0x100) {
        let score = 0;
        for (let i = 0x100; i < bin.length; i++) if (ram[p + i] === bin[i]) score++;
        if (score > best.score) best = { page: p, score };
    }
    return best;
}

/** Every `jsr target` in [lo, hi): its return address. */
function returnSites(ram, lo, hi, target) {
    const out = [];
    for (let a = lo; a + 2 < hi; a++) {
        if (ram[a] === 0x20 && ram[a + 1] === (target & 0xff) && ram[a + 2] === (target >> 8)) out.push(a + 3);
    }
    return out;
}

module.exports = { Monitor, assemble, findCodePage };

if (require.main === module) (async () => {
    const args = process.argv.slice(2);
    const arg = (n, d) => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
    const prg = args.find(a => !a.startsWith('--'));
    if (!prg) { console.error('usage: frame-profile.js export.prg [--asm=..] [--define=..] [--skip=500] [--frames=100]'); process.exit(1); }
    const asm = arg('asm', 'SIDPlayers/RaistlinBars/RaistlinBars.asm');
    const defines = args.filter(a => a.startsWith('--define=')).map(a => a.slice(9));
    const skip = Number(arg('skip', '500')), frames = Number(arg('frames', '100'));
    const labels = arg('labels', DEFAULT_LABELS.join(',')).split(',');

    const { bin, syms } = assemble(asm, defines);
    const port = 6600 + Math.floor(Math.random() * 300);
    const dir = romDir(path.dirname(path.resolve(prg)));
    const viceArgs = ['-default', '-directory', dir + ':/usr/share/vice', '-warp', '-autostart-warp',
        '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    // A caller's timeout kills this process, not the detached VICE group, so take the group down with it.
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        process.exit(1);
    });
    const dump = path.join(os.tmpdir(), 'fprof-ram-' + port + '.bin');
    try {
        await sleep(8000);
        const mon = await Monitor.connect(port);
        await mon.cmd('', 3000);
        await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
        const ram = fs.readFileSync(dump);
        const found = findCodePage(ram, bin);
        const shift = found.page - 0x1000;
        console.log(`player code found at $${found.page.toString(16)} (${found.score}/${bin.length - 0x100} bytes match)`);

        // Breakpoint address -> [label, 'in' | 'out'].
        const where = new Map();
        const codeLo = found.page, codeHi = found.page + bin.length;
        for (const l of labels) {
            if (!(l in syms)) { console.log('  (no symbol ' + l + ')'); continue; }
            const a = syms[l] + shift;
            where.set(a, [l, 'in']);
            for (const r of returnSites(ram, codeLo, codeHi, a)) where.set(r, [l, 'out']);
        }
        const brk = {};
        for (const a of where.keys()) {
            const b = await mon.cmd('break ' + a.toString(16));
            const num = (/BREAK:\s*(\d+)/i.exec(b) || [])[1];
            if (num) brk[num] = a;
        }

        // Skip into the tune on the frame handler alone, then record everything.
        const frameAddr = syms.MusicFrameHandler + shift;
        const frameBrk = Object.keys(brk).find(n => brk[n] === frameAddr);
        for (const n of Object.keys(brk)) if (n !== frameBrk) await mon.cmd('disable ' + n);
        if (skip) { await mon.cmd(`ignore ${frameBrk} ${skip}`); await mon.cmd('x', 900000); }
        for (const n of Object.keys(brk)) await mon.cmd('enable ' + n);

        const events = [];
        let seenFrames = 0, out = await mon.cmd('', 2000);
        for (let guard = 0; guard < 200000; guard++) {
            const hit = /\(Stop on\s+exec ([0-9a-f]{4})\)\s+(\d+)\/\$[0-9a-f]+,\s+(\d+)\//i.exec(out);
            if (hit) {
                const a = parseInt(hit[1], 16);
                const sw = await mon.cmd('sw');
                const clk = Number((/(\d{5,})/.exec(sw.replace(/\(C:\$[0-9a-f]{4}\)/gi, '')) || [0, 0])[1]);
                const [label, kind] = where.get(a) || ['?', '?'];
                events.push({ label, kind, clk, line: Number(hit[2]), cyc: Number(hit[3]) });
                if (label === 'MusicFrameHandler' && ++seenFrames > frames) break;
            }
            out = await mon.cmd('x', 20000);
        }
        await mon.cmd('quit', 2000);
        if (process.env.FPROF_DUMP) for (const e of events.filter(x => x.label === process.env.FPROF_DUMP)) console.log(e.label, e.kind, e.clk, e.line, e.cyc);
        report(events);
    } finally {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        try { fs.unlinkSync(dump); } catch (e) { /* none */ }
    }
})().catch(e => { console.error(e); process.exit(1); });

function report(events) {
    // Inclusive cost per call: a routine's 'in' to its next 'out'. A routine with
    // no 'out' (reached by jmp) runs to the next 'out' of anything.
    const cost = {}, endLine = {};
    const add = (l, c, line) => {
        (cost[l] = cost[l] || []).push(c);
        (endLine[l] = endLine[l] || []).push(line);
    };
    // IRQ intervals: frame handler to FrameCall's return; IRQ_ONLY routines.
    const irq = [];
    let irqStart = null;
    for (const e of events) {
        if (e.label === 'MusicFrameHandler' || (e.kind === 'in' && IRQ_ONLY.has(e.label))) irqStart = irqStart || e.clk;
        if ((e.label === 'FrameCall' || IRQ_ONLY.has(e.label)) && e.kind === 'out' && irqStart) {
            irq.push([irqStart, e.clk]); irqStart = null;
        }
    }
    const irqIn = (a, b) => irq.reduce((s, [x, y]) => s + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);
    const own = {};
    const open = [];
    for (const e of events) {
        if (e.label === 'MusicFrameHandler') continue;
        if (e.kind === 'in') { open.push(e); continue; }
        for (let i = open.length - 1; i >= 0; i--) {
            const o = open[i];
            if (o.label === e.label) {
                add(e.label, e.clk - o.clk, e.line);
                if (MAIN_LOOP.has(e.label)) (own[e.label] = own[e.label] || []).push(e.clk - o.clk - irqIn(o.clk, e.clk));
                open.splice(i); break;
            }
            add(o.label, e.clk - o.clk, e.line);
        }
    }
    const frameStarts = events.filter(e => e.label === 'MusicFrameHandler');
    const periods = frameStarts.slice(1).map((e, i) => e.clk - frameStarts[i].clk);
    const nf = periods.length;
    const dropped = periods.reduce((s, p) => s + Math.max(0, Math.round(p / FRAME_CYCLES) - 1), 0);
    console.log(`${nf} frame handler periods; ${dropped} frames without a frame handler call`);
    if (frameStarts.length) console.log(`frame handler fires on line ${frameStarts[0].line}`);
    const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    console.log('\nroutine                 calls/frame   avg cycles   max cycles   ends on line (median, max)');
    for (const l of Object.keys(cost)) {
        const c = cost[l], avg = c.reduce((s, x) => s + x, 0) / c.length;
        const ln = endLine[l];
        console.log(`${l.padEnd(22)} ${(c.length / Math.max(1, nf)).toFixed(2).padStart(10)} ${avg.toFixed(0).padStart(12)} ${String(Math.max(...c)).padStart(12)}   ${pct(ln, 0.5)}, ${Math.max(...ln)}`);
    }
    for (const l of Object.keys(own)) {
        const c = own[l], avg = c.reduce((s, x) => s + x, 0) / c.length;
        console.log(`${(l + ' w/o IRQ').padEnd(22)} ${''.padStart(10)} ${avg.toFixed(0).padStart(12)} ${String(Math.max(...c)).padStart(12)}`);
    }
    const busy = irq.reduce((s, [a, b]) => s + b - a, 0);
    if (nf) console.log(`\nIRQ work: ${(busy / nf).toFixed(0)} cycles a frame of ${FRAME_CYCLES}`);
}
