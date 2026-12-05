#!/usr/bin/env node
// test-sprite-strip.js - the picture -> sprite row conversion in
// public/sprite-strip.js.
//
// The fire player shows its logo as eight sprites in the top border. A sprite
// has one colour and 24x21 pixels, so what has to hold is: every pixel that is
// not background lands on the right bit of the right sprite, the background is
// taken from transparency (or, failing that, from the most common colour), and
// each sprite reports the colour most of its pixels have.
//
// Usage: node scripts/test-sprite-strip.js   (no dependencies, exits non-zero on failure)

const path = require('path');
const ROOT = path.join(__dirname, '..');
require(path.join(ROOT, 'public', 'c64-palette.js'));   // defines globalThis.C64_PALETTE_RGB
const SpriteStrip = require(path.join(ROOT, 'public', 'sprite-strip.js'));

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

const COUNT = 8, W = SpriteStrip.stripWidth(COUNT), H = SpriteStrip.SPRITE_HEIGHT;
const RGB = globalThis.C64_PALETTE_RGB;

// A strip filled with `bg` (a palette index, or null for transparent).
function strip(bg) {
    const rgba = new Uint8Array(W * H * 4);
    if (bg !== null) for (let p = 0; p < W * H; p++) plot(rgba, p % W, Math.floor(p / W), bg);
    return rgba;
}
function plot(rgba, x, y, colour) {
    const p = (y * W + x) * 4;
    rgba[p] = RGB[colour][0]; rgba[p + 1] = RGB[colour][1]; rgba[p + 2] = RGB[colour][2]; rgba[p + 3] = 255;
}
const bit = (blob, sprite, x, y) => (blob[sprite * 64 + y * 3 + (x >> 3)] >> (7 - (x & 7))) & 1;
const colourOf = (blob, sprite) => blob[COUNT * 64 + sprite];
const setBits = (blob) => {
    let n = 0;
    for (let i = 0; i < COUNT * 64; i++) for (let b = blob[i]; b; b &= b - 1) n++;
    return n;
};

console.log('blob shape');
{
    const blob = SpriteStrip.convert(strip(null), W, H, COUNT);
    check(blob.length === SpriteStrip.blobSize(COUNT), 'eight 64-byte sprites then eight colours', blob.length + ' bytes');
    check(setBits(blob) === 0, 'a fully transparent strip sets no pixel');
}

console.log('pixel placement');
{
    const rgba = strip(null);
    plot(rgba, 0, 0, 1);            // sprite 0, first bit of the first byte
    plot(rgba, 23, 20, 1);          // sprite 0, last bit of the last row
    plot(rgba, 24, 0, 7);           // sprite 1, first pixel
    plot(rgba, 191, 10, 2);         // sprite 7, last column
    const blob = SpriteStrip.convert(rgba, W, H, COUNT);
    check(blob[0] === 0x80, 'x=0,y=0 is bit 7 of byte 0');
    check(blob[62] === 0x01, 'x=23,y=20 is bit 0 of byte 62');
    check(bit(blob, 1, 0, 0) === 1, 'x=24 belongs to the second sprite');
    check(bit(blob, 7, 23, 10) === 1, 'x=191 is the last column of the last sprite');
    check(setBits(blob) === 4, 'nothing else is set', setBits(blob) + ' bits');
    check(blob[63] === 0, 'the 64th byte of a sprite stays clear');
}

console.log('sprite colours');
{
    const rgba = strip(null);
    for (let x = 0; x < 10; x++) plot(rgba, 48 + x, 5, 7);      // sprite 2: mostly yellow
    for (let x = 0; x < 3; x++) plot(rgba, 48 + x, 6, 2);       //           some red
    const blob = SpriteStrip.convert(rgba, W, H, COUNT);
    check(colourOf(blob, 2) === 7, 'a sprite takes the colour most of its pixels have', 'got ' + colourOf(blob, 2));
    check(bit(blob, 2, 0, 6) === 1, 'pixels of the minority colour are still drawn');
    check(colourOf(blob, 0) === 1, 'an empty sprite is white', 'got ' + colourOf(blob, 0));
}

console.log('background');
{
    const rgba = strip(6);          // opaque blue everywhere
    for (let y = 0; y < H; y++) plot(rgba, 30, y, 1);
    const blob = SpriteStrip.convert(rgba, W, H, COUNT);
    check(setBits(blob) === H, 'with no transparency the most common colour is the background', setBits(blob) + ' bits');
    check(colourOf(blob, 1) === 1, 'and the sprite takes the colour of what is left');

    const mixed = strip(null);
    for (let x = 0; x < 24; x++) for (let y = 0; y < H; y++) plot(mixed, x, y, 0);   // an opaque black block
    const blob2 = SpriteStrip.convert(mixed, W, H, COUNT);
    check(setBits(blob2) === 24 * H, 'with transparency present, opaque black is drawn', setBits(blob2) + ' bits');
    check(colourOf(blob2, 0) === 0, 'in black');
}

console.log('nearest colour');
{
    const rgba = strip(null);
    const p = (3 * W + 100) * 4;
    rgba[p] = 250; rgba[p + 1] = 250; rgba[p + 2] = 240; rgba[p + 3] = 255;   // off-white
    const blob = SpriteStrip.convert(rgba, W, H, COUNT);
    check(colourOf(blob, 4) === 1, 'an off-palette colour maps to the nearest C64 colour', 'got ' + colourOf(blob, 4));
}

console.log('size');
{
    let threw = false;
    try { SpriteStrip.convert(new Uint8Array(320 * 200 * 4), 320, 200, COUNT); } catch (e) { threw = /192x21/.test(e.message); }
    check(threw, 'a picture of another size is refused, naming the size wanted');
}

if (failures) { console.log('\n' + failures + ' check(s) failed'); process.exit(1); }
console.log('\nAll sprite-strip checks passed.');
