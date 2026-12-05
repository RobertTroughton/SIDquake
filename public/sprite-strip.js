// sprite-strip.js - turn a picture into a row of hires C64 sprites.
//
// A player that shows a logo in the border draws it with sprites side by side:
// 24x21 pixels each, one colour per sprite over whatever is behind it. This
// module reduces a picture of exactly that size (count * 24 wide, 21 high) to
// the bytes such a player loads.
//
// No shipped player has such a logo at present (RaistlinMirrorBarsFire had one
// until the artist took its top border), so nothing reaches this module.
//
// What counts as background: transparent pixels when the picture has any,
// otherwise its most common colour. Every other pixel is set, and each sprite
// takes the colour most of its own pixels have.
//
// convert() is pure (RGBA in, bytes out) and runs in Node so it can be
// regression-tested; the caller decodes and sizes the picture.
(function (root, factory) {
    'use strict';
    var api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root && typeof root === 'object') root.SpriteStrip = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
    'use strict';

    var SPRITE_WIDTH = 24, SPRITE_HEIGHT = 21, SPRITE_BYTES = 64;
    var ALPHA_OPAQUE = 128;
    var DEFAULT_COLOUR = 1;

    function palette() {
        var pal = (typeof globalThis !== 'undefined' && globalThis.C64_PALETTE_RGB)
            || (typeof window !== 'undefined' && window.C64_PALETTE_RGB);
        if (!pal) throw new Error('SpriteStrip needs the shared C64 palette (c64-palette.js)');
        return pal;
    }

    function nearestColour(pal, r, g, b) {
        var best = 0, bestDistance = Infinity;
        for (var i = 0; i < pal.length; i++) {
            var dr = r - pal[i][0], dg = g - pal[i][1], db = b - pal[i][2];
            var distance = dr * dr + dg * dg + db * db;
            if (distance < bestDistance) { bestDistance = distance; best = i; }
        }
        return best;
    }

    function mostCommon(counts, fallback) {
        var best = fallback, bestCount = 0;
        for (var i = 0; i < counts.length; i++) {
            if (counts[i] > bestCount) { bestCount = counts[i]; best = i; }
        }
        return best;
    }

    /** Pixel width a strip of `count` sprites needs. */
    function stripWidth(count) { return count * SPRITE_WIDTH; }

    /** Byte length of the blob convert() returns for `count` sprites. */
    function blobSize(count) { return count * SPRITE_BYTES + count; }

    /**
     * rgba: count*24 x 21 pixels, 4 bytes each.
     * Returns count 64-byte sprites, left to right, then one colour per sprite.
     */
    function convert(rgba, width, height, count) {
        if (width !== stripWidth(count) || height !== SPRITE_HEIGHT) {
            throw new Error('Sprite logo must be ' + stripWidth(count) + 'x' + SPRITE_HEIGHT +
                ' pixels, got ' + width + 'x' + height);
        }
        var pal = palette();
        var pixels = width * height;
        var colour = new Int8Array(pixels);      // -1 = transparent
        var totals = new Array(pal.length).fill(0);
        var transparent = 0;
        for (var p = 0; p < pixels; p++) {
            if (rgba[p * 4 + 3] < ALPHA_OPAQUE) { colour[p] = -1; transparent++; continue; }
            colour[p] = nearestColour(pal, rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]);
            totals[colour[p]]++;
        }
        var background = transparent ? -1 : mostCommon(totals, 0);

        var out = new Uint8Array(blobSize(count));
        for (var s = 0; s < count; s++) {
            var counts = new Array(pal.length).fill(0);
            for (var y = 0; y < SPRITE_HEIGHT; y++) {
                for (var x = 0; x < SPRITE_WIDTH; x++) {
                    var c = colour[y * width + s * SPRITE_WIDTH + x];
                    if (c === -1 || c === background) continue;
                    counts[c]++;
                    out[s * SPRITE_BYTES + y * 3 + (x >> 3)] |= 0x80 >> (x & 7);
                }
            }
            out[count * SPRITE_BYTES + s] = mostCommon(counts, DEFAULT_COLOUR);
        }
        return out;
    }

    return {
        SPRITE_WIDTH: SPRITE_WIDTH,
        SPRITE_HEIGHT: SPRITE_HEIGHT,
        SPRITE_BYTES: SPRITE_BYTES,
        stripWidth: stripWidth,
        blobSize: blobSize,
        convert: convert
    };
});
