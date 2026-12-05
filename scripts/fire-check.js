#!/usr/bin/env node
/**
 * fire-check.js - render a real export of the fire player in VICE and measure
 * the frame.
 *
 * RaistlinMirrorBarsFire draws outside the screen: it opens the top and bottom
 * borders and shows the artist in one and the clock in the other. Both
 * depend on a `$d011` write landing between raster lines 247 and 251 every
 * frame, whatever the tune's play routine is doing at the time. Miss it once
 * and the border closes over the clock for that frame and over the artist for
 * the next. Nothing in `npm test` can see that: the WASM 6510 emulator has no VIC.
 *
 * So this drives the real page to export a .prg, runs it in VICE to a set of
 * frames, and checks each screenshot:
 *
 *   - the artist is in the top border and the clock in the bottom one, each on
 *     its one text line and centred on the screen
 *   - nothing else is drawn in the borders
 *   - the lower half of the screen mirrors the upper half, outside the band
 *     the song name's sprites cover
 *   - the song name is drawn over the fire, in a colour nothing else uses,
 *     and is the same in every frame
 *   - the artist is the same in every frame, and the clock has moved on
 *   - some frame has flames in the rows no bar can reach
 *
 * Needs Playwright and VICE (neither is a dependency):
 *   npm install --no-save playwright
 *   apt-get install -y vice          # x64sc
 *
 *   node scripts/fire-check.js                              # realtime, default tune
 *   node scripts/fire-check.js --method=fft --sid=drax-twine.sid
 *   node scripts/fire-check.js --keep=/tmp/fire             # keep .prg and PNGs
 *   node scripts/fire-check.js --frames=700,701,1300
 *
 * --method (realtime | shadow | fft) picks the bar data the export uses. The
 * default tune is multi-speed, which is the hard case for the border: a second
 * play call lands in the middle of every frame. The shadow method only takes
 * single-speed tunes, so give it --sid.
 *
 * The C64 ROMs VICE needs are the ones committed under roms/.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { exportPRG, renderInVice } = require('./lib/seam-lib.js');

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

// Where things land in the 408x293 picture VICE writes with full borders:
// picture row = raster line - 8, and the 320-pixel screen starts at x = 48.
const SHOT_W = 408, SHOT_H = 293;
const row = (rasterLine) => rasterLine - 8;
const SCREEN_X0 = 48, SCREEN_X1 = SCREEN_X0 + 320;
const SCREEN_TOP = row(51), SCREEN_BOTTOM = row(250);       // the 25-row window, inclusive
const SCREEN_CENTRE = SCREEN_X0 + 160;
// The eight sprites of either band sit at X = 88 + 24n, or 4 further right to
// centre a line with an odd number of columns; sprite X 24 is screen x 0.
const BAND_X0 = SCREEN_X0 + (88 - 24), BAND_X1 = BAND_X0 + 192 + 4;
// A sprite at Y shows on raster lines Y + 1 .. Y + 21, and each band has one
// line of text on its sprites' first 8 rows.
const ARTIST_TOP = row(38 + 1), ARTIST_ROWS = [ARTIST_TOP, ARTIST_TOP + 7];
const CLOCK_TOP = row(254 + 1), CLOCK_ROWS = [CLOCK_TOP, CLOCK_TOP + 7];
// MM:SS, five 8-pixel columns about the centre.
const CLOCK_X0 = SCREEN_CENTRE - 20, CLOCK_X1 = SCREEN_CENTRE + 20;
// The 24 char rows in use: 12 above the centre line, 12 below.
const HALF_TOP = row(55), HALF_LINES = 96;
// Bars stop 9 rows from the centre, so only flames reach the top 3 rows.
const FLAME_ONLY_LINES = 24;
// The song name: sprites at Y = 129, twice their height, across the screen.
const TITLE_TOP = row(129 + 1), TITLE_BOTTOM = TITLE_TOP + 41;

function load(file) {
    const { PNG } = require(path.join(ROOT, 'node_modules', 'pngjs'));
    const img = PNG.sync.read(fs.readFileSync(file));
    // The border colour: the top-left pixel is border in every frame.
    const bg = (img.data[0] << 16) | (img.data[1] << 8) | img.data[2];
    const at = (x, y) => {
        const p = (y * img.width + x) * 4;
        return (img.data[p] << 16) | (img.data[p + 1] << 8) | img.data[p + 2];
    };
    return { w: img.width, h: img.height, at, ink: (x, y) => at(x, y) !== bg };
}

// Count lit pixels in a rectangle (bounds inclusive-exclusive on x, inclusive on y).
function ink(img, x0, x1, y0, y1) {
    let n = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x < x1; x++) if (img.ink(x, y)) n++;
    return n;
}

// Rows of a rectangle that hold any lit pixel.
function litRows(img, x0, x1, y0, y1) {
    let n = 0;
    for (let y = y0; y <= y1; y++) if (ink(img, x0, x1, y, y)) n++;
    return n;
}

// The middle of the lit columns of a rectangle, or null when none is lit.
function inkCentre(img, x0, x1, y0, y1) {
    let lo = -1, hi = -1;
    for (let x = x0; x < x1; x++) {
        if (!ink(img, x, x + 1, y0, y1)) continue;
        if (lo < 0) lo = x;
        hi = x;
    }
    return lo < 0 ? null : (lo + hi + 1) / 2;
}

function sameRegion(a, b, x0, x1, y0, y1) {
    for (let y = y0; y <= y1; y++) for (let x = x0; x < x1; x++) if (a.at(x, y) !== b.at(x, y)) return false;
    return true;
}

function frameReport(img, label) {
    check(litRows(img, BAND_X0, BAND_X1, ARTIST_ROWS[0], ARTIST_ROWS[1]) >= 5,
        label + ': the artist shows in the top border',
        litRows(img, BAND_X0, BAND_X1, ARTIST_ROWS[0], ARTIST_ROWS[1]) + ' of 8 lines lit');
    check(litRows(img, CLOCK_X0, CLOCK_X1, CLOCK_ROWS[0], CLOCK_ROWS[1]) >= 5,
        label + ': the clock shows in the bottom border',
        litRows(img, CLOCK_X0, CLOCK_X1, CLOCK_ROWS[0], CLOCK_ROWS[1]) + ' of 8 lines lit');

    // A glyph has a blank column or two at its side, so the ink of a centred
    // line can sit that far off the centre.
    const artistAt = inkCentre(img, BAND_X0, BAND_X1, ARTIST_ROWS[0], ARTIST_ROWS[1]);
    const clockAt = inkCentre(img, CLOCK_X0, CLOCK_X1, CLOCK_ROWS[0], CLOCK_ROWS[1]);
    check(artistAt !== null && Math.abs(artistAt - SCREEN_CENTRE) <= 2
        && clockAt !== null && Math.abs(clockAt - SCREEN_CENTRE) <= 2,
        label + ': the artist and the clock are centred',
        'ink centred at x = ' + artistAt + ' and ' + clockAt + ', the screen at ' + SCREEN_CENTRE);

    // Everything in the borders that is not one of the two lines.
    const stray =
        ink(img, 0, img.w, 0, ARTIST_ROWS[0] - 1) +
        ink(img, 0, BAND_X0, ARTIST_ROWS[0], ARTIST_ROWS[1]) + ink(img, BAND_X1, img.w, ARTIST_ROWS[0], ARTIST_ROWS[1]) +
        ink(img, 0, img.w, ARTIST_ROWS[1] + 1, SCREEN_TOP - 1) +
        ink(img, 0, SCREEN_X0, SCREEN_TOP, SCREEN_BOTTOM) + ink(img, SCREEN_X1, img.w, SCREEN_TOP, SCREEN_BOTTOM) +
        ink(img, 0, img.w, SCREEN_BOTTOM + 1, CLOCK_ROWS[0] - 1) +
        ink(img, 0, CLOCK_X0, CLOCK_ROWS[0], CLOCK_ROWS[1]) + ink(img, CLOCK_X1, img.w, CLOCK_ROWS[0], CLOCK_ROWS[1]) +
        ink(img, 0, img.w, CLOCK_ROWS[1] + 1, img.h - 1);
    check(stray === 0, label + ': nothing else is drawn in the borders', stray + ' stray pixels');

    // The screen is redrawn while it is being shown, a column at a time, so a
    // frame can show a column's upper cells from before a change and its lower
    // cells from after it. The lines the song name's sprites cover are left
    // out: the text on them is not mirrored.
    let differ = 0;
    for (let k = 0; k < TITLE_TOP - HALF_TOP; k++) {
        for (let x = SCREEN_X0; x < SCREEN_X1; x++) {
            if (img.at(x, HALF_TOP + k) !== img.at(x, HALF_TOP + 2 * HALF_LINES - 1 - k)) differ++;
        }
    }
    const allowed = 3 * 8 * HALF_LINES;                     // three columns' worth
    check(differ <= allowed, label + ': the lower half mirrors the upper half',
        differ + ' pixels differ (up to ' + allowed + ' allowed)');
}

async function main() {
    const args = process.argv.slice(2);
    const opt = (name, fallback) => {
        const a = args.find(x => x.startsWith('--' + name + '='));
        return a ? a.slice(name.length + 3) : fallback;
    };
    const keep = opt('keep', null);
    const dir = keep || fs.mkdtempSync(path.join(os.tmpdir(), 'fire-'));
    fs.mkdirSync(dir, { recursive: true });

    const sid = opt('sid', 'Flex-Lundia.sid');
    const method = opt('method', 'realtime');
    const frames = opt('frames', '700,701,702,950,951,1200,1201,1450').split(',').map(Number);

    console.log('fire-check: ' + sid + ', ' + method);
    const prg = path.join(dir, 'fire.prg');
    fs.writeFileSync(prg, await exportPRG({ sid, visualizer: 'RaistlinMirrorBarsFire', method }));
    console.log('  exported ' + fs.statSync(prg).size + ' bytes');

    const shots = [];
    for (const frame of frames) {
        const png = path.join(dir, 'fire-' + frame + '.png');
        renderInVice(prg, png, frame);
        const img = load(png);
        if (img.w !== SHOT_W || img.h !== SHOT_H) {
            throw new Error('expected a ' + SHOT_W + 'x' + SHOT_H + ' screenshot, got ' + img.w + 'x' + img.h);
        }
        frameReport(img, 'frame ' + frame);
        shots.push(img);
    }

    const first = shots[0], last = shots[shots.length - 1];
    check(shots.every(s => sameRegion(first, s, BAND_X0, BAND_X1, ARTIST_ROWS[0], ARTIST_ROWS[1])),
        'the artist is the same in every frame');

    // The song name is the one thing on the screen that is in a colour of its
    // own and does not move. The fire's hottest colour is also found only on
    // the title band's lines, but its pixels change from frame to frame.
    const elsewhere = new Set();
    for (let y = SCREEN_TOP; y <= SCREEN_BOTTOM; y++) {
        if (y >= TITLE_TOP && y <= TITLE_BOTTOM) continue;
        for (let x = SCREEN_X0; x < SCREEN_X1; x++) for (const s of shots) elsewhere.add(s.at(x, y));
    }
    const candidates = new Set();
    for (let y = TITLE_TOP; y <= TITLE_BOTTOM; y++) {
        for (let x = SCREEN_X0; x < SCREEN_X1; x++) {
            if (!elsewhere.has(first.at(x, y))) candidates.add(first.at(x, y));
        }
    }
    const mask = (s, colour) => {
        let key = '';
        for (let y = TITLE_TOP; y <= TITLE_BOTTOM; y++) {
            for (let x = SCREEN_X0; x < SCREEN_X1; x++) key += s.at(x, y) === colour ? '1' : '0';
        }
        return key;
    };
    let titlePixels = 0;
    for (const colour of candidates) {
        const firstMask = mask(first, colour);
        if (!shots.every(s => mask(s, colour) === firstMask)) continue;
        titlePixels = Math.max(titlePixels, firstMask.split('1').length - 1);
    }
    check(titlePixels >= 200, 'the song name is drawn over the fire and is the same in every frame',
        titlePixels + ' pixels in a colour of their own');
    check(!sameRegion(first, last, CLOCK_X0, CLOCK_X1, CLOCK_ROWS[0], CLOCK_ROWS[1]),
        'the clock moved between frame ' + frames[0] + ' and frame ' + frames[frames.length - 1]);
    const flames = shots.map(s => ink(s, SCREEN_X0, SCREEN_X1, HALF_TOP, HALF_TOP + FLAME_ONLY_LINES - 1));
    check(flames.some(n => n > 0), 'flames reach the rows above the tallest bar in some frame',
        'lit pixels per frame: ' + flames.join(', '));

    if (keep) console.log('\nkept in ' + dir);
    else fs.rmSync(dir, { recursive: true, force: true });

    if (failures) { console.log('\n' + failures + ' check(s) failed'); process.exit(1); }
    console.log('\nAll fire checks passed.');
}

main().catch(e => { console.error(e); process.exit(1); });
