// phrase-pack.js - packs the baked spectrometer's index streams by pointing back
// at passages that have been heard before.
//
// A SID tune repeats its patterns, so a segment's index stream repeats too, note
// for note or nearly. The stream sits in RAM uncompressed while it plays, which
// means a repeat can be played straight from where it was first stored. Each
// segment is a list of phrases, three bytes each: a length (1..255 keyframes) and
// the place its indices are read from. New material is appended to the segment's
// pool; a repeat points into it.
//
// Layout of the packed bytes, offsets counted from the first of them (S segments;
// DecodeBakedFrame in SIDPlayers/INC/spectrometer.asm reads it):
//   S x start lo, S x start hi    each segment's first phrase
//   S x loop lo,  S x loop hi     the phrase that starts at the loop keyframe
//   phrases                       length, offset lo, offset hi; segment by segment
//   pools                         index bytes; segment by segment
//
// Pure JS, no DOM/Node dependencies.

export const PHRASE_BYTES = 3;
const HEADER_BYTES = 4;             // per segment
const MAX_RUN = 255;

// Bytes a packed segment takes, header included.
export const packedSize = (p) => HEADER_BYTES + p.phrases.length * PHRASE_BYTES + p.pool.length;

// Cut one segment's stream of `nk` keyframes into phrases. `labels` is each
// keyframe's best entry. With no `cost`, only exact repeats are used and the
// stream plays back as given. `cost(k, entry)` is how much worse than its best
// entry keyframe k gets by showing `entry`, in units of what one stored byte is
// worth: a repeat that is nearly right is then taken when the bytes it saves
// outweigh it. A phrase always starts at `loopStart`. Returns
// { phrases: [{ from, length }], pool, labels, loopPhrase }, `from` counting
// into the pool and `labels` what is really shown.
export function cutPhrases(labels, nk, loopStart, cost = null) {
    const GIVE_UP = -3;             // a match this far behind its best is not followed further
    const pool = new Uint8Array(nk), shown = new Uint8Array(nk);
    const phrases = [];
    let stored = 0, k = 0, open = null, loopPhrase = 0;
    while (k < nk) {
        if (k === loopStart) { loopPhrase = phrases.length; open = null; }
        const end = Math.min(nk - k, MAX_RUN, k < loopStart ? loopStart - k : nk);
        // Breaking into a run of new material costs this phrase and the one that
        // picks the run up again.
        let best = PHRASE_BYTES * (open ? 2 : 1), from = -1, length = 0;
        for (let p = 0; p < stored; p++) {
            const reach = Math.min(end, stored - p);
            let gain = 0;
            for (let j = 0; j < reach; j++) {
                if (pool[p + j] === labels[k + j]) gain += 1;
                else if (cost) gain += 1 - cost(k + j, pool[p + j]);
                else break;
                if (gain > best) { best = gain; from = p; length = j + 1; }
                else if (gain < GIVE_UP) break;
            }
        }
        if (from >= 0) {
            phrases.push({ from, length });
            shown.set(pool.subarray(from, from + length), k);
            k += length;
            open = null;
            continue;
        }
        if (!open || open.length === MAX_RUN) { open = { from: stored, length: 0 }; phrases.push(open); }
        open.length++;
        pool[stored++] = shown[k] = labels[k];
        k++;
    }
    return { phrases, pool: pool.slice(0, stored), labels: shown, loopPhrase };
}

// The bytes the C64 reads, from every segment's cutPhrases result.
export function packSegments(parts) {
    const S = parts.length;
    const out = new Uint8Array(parts.reduce((n, p) => n + packedSize(p), 0));
    let phraseAt = HEADER_BYTES * S;
    let poolAt = phraseAt + parts.reduce((n, p) => n + p.phrases.length * PHRASE_BYTES, 0);
    parts.forEach((p, s) => {
        const loopAt = phraseAt + p.loopPhrase * PHRASE_BYTES;
        out[s] = phraseAt & 0xFF; out[S + s] = phraseAt >> 8;
        out[2 * S + s] = loopAt & 0xFF; out[3 * S + s] = loopAt >> 8;
        for (const { from, length } of p.phrases) {
            out[phraseAt++] = length;
            out[phraseAt++] = (poolAt + from) & 0xFF;
            out[phraseAt++] = (poolAt + from) >> 8;
        }
        out.set(p.pool, poolAt);
        poolAt += p.pool.length;
    });
    return out;
}
