#!/usr/bin/env node
/**
 * calibrate-frame-budget.js - measure the live bar players in VICE and fit the
 * frameBudget figures public/frame-budget.js predicts their redraw rate from.
 *
 * For each player config, method (realtime, shadow), envelope (on, off) and
 * tune it exports a .prg (export-prg's path), runs frame-profile.js on it, and
 * reads off the redraws a frame (RenderBars), the interrupt work and the play
 * calls. The fixed interrupt share (less the realtime method's save and
 * restore, which frame-budget.js adds per tune) is fitted as fixed + perChip *
 * chips, and a redraw's main-loop cycles (renderCycles) is the median measured. Prints
 * the measured rate against the one predicted from the tune's play cycles on
 * the analyser CPU per run, then a frameBudget block per config to paste into
 * public/prg/<config>.json.
 *
 *   node scripts/calibrate-frame-budget.js [--configs=raistlinbars,...] [--tunes=a.sid,b.sid]
 *       [--work=dir] [--jobs=2]
 *
 * Runs are cached in --work (results.json), so an interrupted run resumes.
 * Needs VICE, java and Playwright, as frame-profile.js and export-prg.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFile } = require('child_process');
const { exportPRG } = require('./lib/seam-lib.js');

const ROOT = path.join(__dirname, '..');
const SKIP = 500, FRAMES = 100;

const CONFIGS = {
    raistlinbars: { card: 'RaistlinBars', asm: 'SIDPlayers/RaistlinBars/RaistlinBars.asm' },
    raistlinmirrorbars: { card: 'RaistlinMirrorBars', asm: 'SIDPlayers/RaistlinMirrorBars/RaistlinMirrorBars.asm' },
    raistlinbarswithlogo: { card: 'RaistlinBarsWithLogo', asm: 'SIDPlayers/RaistlinBarsWithLogo/RaistlinBarsWithLogo.asm' },
    raistlinmirrorbarswithlogo: { card: 'RaistlinMirrorBarsWithLogo',
        asm: 'SIDPlayers/RaistlinMirrorBarsWithLogo/RaistlinMirrorBarsWithLogo.asm' },
};
const DEFAULT_TUNES = ['JCH-Crystalline.sid', 'MCH-MontyOnTheRunDnBEdit-2SID.sid', 'psych858o-xtrovert.sid',
    'Blending_Mode.sid', 'magnar-airwolf.sid', 'drax-expand.sid', 'robhubbard-thingonaspring.sid',
    'Phat_Frog_2SID.sid'];

const args = process.argv.slice(2);
const arg = (n, d) => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
const configs = arg('configs', Object.keys(CONFIGS).join(',')).split(',');
const tunes = arg('tunes', DEFAULT_TUNES.join(',')).split(',');
const work = arg('work', path.join(os.tmpdir(), 'frame-budget'));
const jobs = Number(arg('jobs', '2'));
fs.mkdirSync(work, { recursive: true });
const resultsFile = path.join(work, 'results.json');
const results = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, 'utf8')) : {};
const save = () => fs.writeFileSync(resultsFile, JSON.stringify(results, null, 1));

function profile(prg, asm, defines) {
    const a = [path.join(__dirname, 'frame-profile.js'), prg, '--asm=' + asm, `--skip=${SKIP}`, `--frames=${FRAMES}`,
        ...defines.map(d => '--define=' + d)];
    return new Promise((resolve) => execFile('node', a, { cwd: ROOT, timeout: 900000 },
        (err, stdout) => resolve(String(stdout || ''))));
}

// The figures this fit needs from a frame-profile report, or null when the
// profiler did not find the player (a dump taken before it unpacked).
function parse(out) {
    const m = /found at \$[0-9a-f-]+ \((\d+)\/(\d+)/i.exec(out);
    if (!m || Number(m[1]) < 0.7 * Number(m[2])) return null;
    const row = (name) => {
        const r = new RegExp('^' + name + '\\s+([\\d.]+)\\s+(\\d+)\\s+(\\d+)', 'm').exec(out);
        return r ? { calls: Number(r[1]), avg: Number(r[2]) } : null;
    };
    const wo = (name) => Number((new RegExp('^' + name + ' w/o IRQ\\s+(\\d+)', 'm').exec(out) || [0, 0])[1]);
    const irq = Number((/IRQ work: (\d+)/.exec(out) || [0, 0])[1]);
    const render = row('RenderBars'), play = row('SIDPlay');
    if (!render || !play || !irq) return null;
    // A report whose breakpoints did not line up with the build (more than one
    // redraw a frame, dozens of play calls) is not a measurement.
    if (render.calls > 1.05 || play.calls > 16) return null;
    return { rate: render.calls, irq, playCalls: play.calls, playAvg: play.avg,
        mainCycles: wo('ApplySmoothing') + wo('RenderBars') + wo('CommitBarColours') };
}

async function measure(cfg, method, env, tune) {
    const key = [cfg, method, env, tune].join('|');
    if (results[key]) return results[key];
    const prg = path.join(work, key.replace(/[|.]/g, '_') + '.prg');
    const exportIt = async () => {
        const bytes = await exportPRG({ sid: tune, visualizer: CONFIGS[cfg].card, method,
            options: { colorEffect: '0', envelope: env } });
        fs.writeFileSync(prg, bytes);
    };
    // A .prg left in --work by an earlier run was built from the players as
    // they were then; it is exported again if its profile does not match.
    let fresh = !fs.existsSync(prg);
    if (fresh) await exportIt();
    const defines = [...(method === 'shadow' ? ['SPECTROMETER_SHADOW'] : []),
        ...(env === 'off' ? ['SPECTROMETER_NO_ADSR'] : [])];
    for (let attempt = 0; attempt < 3; attempt++) {
        const got = parse(await profile(prg, CONFIGS[cfg].asm, defines));
        if (got) { results[key] = got; save(); console.log(`  ${key}: ${got.rate} redraws/frame`); return got; }
        if (!fresh) { await exportIt(); fresh = true; }
    }
    console.log(`  ${key}: profiler failed three times`);
    return null;
}

(async () => {
    const { playCycleProfile, frameRate, saveRestoreCycles } = await import('../public/frame-budget.js');
    const { parseSidHeader } = await import('../public/psid.js');
    const factory = require(path.join(ROOT, 'public/sidquake.js'));
    const wasmBinary = fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm'));
    const M = await factory({ wasmBinary, print: () => {}, printErr: () => {} });
    // The site's analyser, for the modified addresses a realtime export saves
    // and restores every frame.
    const window = { SIDquakeModule: (o = {}) => factory({ wasmBinary, print: () => {}, printErr: () => {}, ...o }) };
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/sidquake-core.js'), 'utf8'),
        vm.createContext({ window, console }));
    const analyzer = new window.SIDAnalyzer();
    await analyzer.initPromise;

    // The tune's play cycles over the frames frame-profile measured.
    const plays = {};
    for (const t of tunes) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, 'SID', t)));
        const h = parseSidHeader(bytes);
        const chips = 1 + (h.secondSidAddress ? 1 : 0) + (h.thirdSidAddress ? 1 : 0);
        const p = playCycleProfile(M, bytes, { initAddress: h.initAddress, playAddress: h.playAddress,
            loadAddress: h.loadAddress, subtune: Math.max(0, h.startSong - 1), frames: SKIP + FRAMES });
        if (!p) { console.log(`${t}: init did not return, skipped`); continue; }
        await analyzer.loadSID(bytes.buffer);
        const saveRestore = saveRestoreCycles((await analyzer.analyze()).modifiedAddresses);
        plays[t] = { chips, saveRestore, profile: { sum: p.sum.slice(SKIP), first: p.first.slice(SKIP) } };
    }

    const runs = [];
    for (const cfg of configs) for (const method of ['realtime', 'shadow']) for (const env of ['on', 'off'])
        for (const t of Object.keys(plays)) runs.push([cfg, method, env, t]);
    let next = 0;
    await Promise.all(Array.from({ length: jobs }, async () => {
        while (next < runs.length) {
            const r = runs[next++];
            try { await measure(...r); } catch (e) { console.log(`  ${r.join('|')}: ${e.message}`); }
        }
    }));

    const budgets = {};
    for (const cfg of configs) for (const method of ['realtime', 'shadow']) {
        const name = cfg + (method === 'shadow' ? 'shadow' : '');
        budgets[name] = {};
        for (const env of ['on', 'off']) {
            const rows = Object.keys(plays).map(t => ({ t, ...plays[t], m: results[[cfg, method, env, t].join('|')] }))
                .filter(r => r.m && r.m.rate <= 1.05 && r.m.playCalls <= 16);
            if (rows.length < 2) continue;
            // fixed + perChip * chips: least squares on irq minus the play calls
            // and, for realtime, the save and restore (which frameRate adds per
            // tune, as the exporter does).
            const extra = (r) => (method === 'realtime' ? r.saveRestore : 0);
            const xs = rows.map(r => r.chips);
            const ys = rows.map(r => r.m.irq - r.m.playCalls * r.m.playAvg - extra(r));
            const n = xs.length, mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
            const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
            const perChip = sxx ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx : 0;
            const fixed = my - perChip * mx;
            const peek = method === 'realtime' ? 1 : 0;
            // The redraw: the main loop's measured cycles (smoothing and drawing,
            // interrupts excluded), the median over the tunes.
            const mains = rows.map(r => r.m.mainCycles).sort((a, b) => a - b);
            const renderCycles = Math.round(mains[Math.floor(mains.length / 2)] / 100) * 100;
            const model = { fixed: Math.round(fixed), perChip: Math.round(perChip), peek, renderCycles };
            // The cycles a frame leaves the CPU (badlines and sprites take the
            // rest, which frame-profile's interrupt figure does not count): the
            // value whose predictions sit closest to the measured rates, the
            // largest of equals.
            let bestErr = Infinity;
            for (let frameCycles = 19650; frameCycles >= 16000; frameCycles -= 50) {
                const err = rows.reduce((a, r) =>
                    a + (frameRate(r.profile, { ...model, frameCycles }, r.chips, extra(r)) - r.m.rate) ** 2, 0);
                if (err < bestErr - 1e-9) { bestErr = err; model.frameCycles = frameCycles; }
            }
            budgets[name][env] = model;
            console.log(`\n${name} envelope ${env}: ${JSON.stringify(model)}`);
            for (const r of rows) {
                console.log(`  ${r.t.padEnd(36)} measured ${r.m.rate.toFixed(2)}  predicted ` +
                    `${frameRate(r.profile, model, r.chips, extra(r)).toFixed(2)}  (main loop ${r.m.mainCycles})`);
            }
        }
    }
    console.log('\nframeBudget per config:\n' + JSON.stringify(budgets, null, 2));
    fs.writeFileSync(path.join(work, 'budgets.json'), JSON.stringify(budgets, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
