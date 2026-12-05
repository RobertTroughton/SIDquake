#!/usr/bin/env node
/**
 * make-sprite-logo.js - the default 192x21 logo for the fire player.
 *
 * The fire player (RaistlinMirrorBarsFire) shows its logo as eight sprites in
 * the top border: 192x21 pixels, one colour per 24-pixel-wide sprite, on a
 * transparent background. This writes the picture the app falls back to when
 * no logo is chosen: one letter per sprite, each a 5x7 glyph at three times
 * its size, so a letter fills its sprite's full height.
 *
 *   node scripts/make-sprite-logo.js                       # public/PNG/SpriteLogos/0-default.png
 *   node scripts/make-sprite-logo.js out.png --text=FIREBARS
 *
 * The text is eight characters from the glyphs below; shorter text is centred.
 */

const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const ROOT = path.join(__dirname, '..');
require(path.join(ROOT, 'public', 'c64-palette.js'));
const RGB = globalThis.C64_PALETTE_RGB;

const SPRITES = 8, SPRITE_W = 24, H = 21, SCALE = 3;
const GLYPH_W = 5, GLYPH_H = 7;
// One colour per sprite, left to right.
const COLOURS = [1, 1, 1, 7, 7, 7, 7, 7];

const GLYPHS = {
    A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
    C: ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
    D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
    E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
    F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
    I: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
    K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
    Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
    R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
    S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
    U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
};

const args = process.argv.slice(2);
const textArg = args.find(a => a.startsWith('--text='));
const out = args.find(a => !a.startsWith('--')) || path.join(ROOT, 'public', 'PNG', 'SpriteLogos', '0-default.png');
let text = (textArg ? textArg.slice(7) : 'SIDQUAKE').toUpperCase();
if (text.length > SPRITES) { console.error('at most ' + SPRITES + ' characters'); process.exit(1); }
for (const ch of text) {
    if (!GLYPHS[ch]) { console.error('no glyph for "' + ch + '" (have: ' + Object.keys(GLYPHS).join('') + ')'); process.exit(1); }
}
const pad = SPRITES - text.length;
text = ' '.repeat(Math.floor(pad / 2)) + text + ' '.repeat(pad - Math.floor(pad / 2));

const png = new PNG({ width: SPRITES * SPRITE_W, height: H });   // starts fully transparent
const left = Math.floor((SPRITE_W - GLYPH_W * SCALE) / 2);
for (let s = 0; s < SPRITES; s++) {
    const glyph = GLYPHS[text[s]];
    const rgb = RGB[COLOURS[s]];
    for (let gy = 0; gy < GLYPH_H; gy++) {
        for (let gx = 0; gx < GLYPH_W; gx++) {
            if (glyph[gy][gx] !== '#') continue;
            for (let dy = 0; dy < SCALE; dy++) {
                for (let dx = 0; dx < SCALE; dx++) {
                    const p = ((gy * SCALE + dy) * png.width + s * SPRITE_W + left + gx * SCALE + dx) * 4;
                    png.data[p] = rgb[0]; png.data[p + 1] = rgb[1]; png.data[p + 2] = rgb[2]; png.data[p + 3] = 255;
                }
            }
        }
    }
}

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, PNG.sync.write(png));
console.log('wrote ' + out + ' (' + png.width + 'x' + png.height + ', "' + text + '")');
