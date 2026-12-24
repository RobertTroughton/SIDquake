// keyframe-fit.js - chooses the baked spectrometer's keyframes, codebook and
// indices so that what the C64 shows BETWEEN keyframes is as close as it can be
// to the 50 Hz bars, in the least-squares sense.
//
// The player walks each bar linearly from one keyframe to the next (tweenColumn
// in spectrometer-bake.js), so raster frame t shows (1-f)*key[k] + f*key[next].
// Storing the bars of every step-th frame gets those frames right and leaves the
// ones between to chance: an attack that starts between two keyframes is lost or
// smeared. Here every frame counts towards the keyframes on both sides of it.
//
// Pure JS, no DOM/Node dependencies.

// The raster frames a stream shows in one pass and how they weigh on its
// keyframes. The last keyframe lasts `lastFrames` and walks toward the loop
// keyframe. `diag[k]` is keyframe k's total squared weight; `links[k]` lists the
// keyframes it shares frames with and the summed product of the two weights.
export function streamFrames(nk, step, loopStart, lastFrames) {
    const frames = (nk - 1) * step + lastFrames;
    const diag = new Float64Array(nk);
    const links = Array.from({ length: nk }, () => []);
    for (let k = 0; k < nk; k++) {
        const next = k + 1 < nk ? k + 1 : loopStart;
        const len = k + 1 < nk ? step : lastFrames;
        let shared = 0;
        for (let i = 0; i < len; i++) {
            const f = i / step;
            if (next === k) { diag[k] += 1; continue; }
            diag[k] += (1 - f) * (1 - f);
            diag[next] += f * f;
            shared += f * (1 - f);
        }
        if (shared > 0) {
            links[k].push({ k: next, w: shared });
            links[next].push({ k, w: shared });
        }
    }
    return { nk, step, loopStart, frames, diag, links };
}

// The target bars gathered onto the keyframes with the same weights.
function gather(target, numBars, s) {
    const out = new Float64Array(s.nk * numBars);
    for (let t = 0; t < s.frames; t++) {
        const k = Math.floor(t / s.step), f = (t - k * s.step) / s.step;
        const next = k + 1 < s.nk ? k + 1 : s.loopStart;
        const o = t * numBars, a = k * numBars, c = next * numBars;
        for (let b = 0; b < numBars; b++) {
            const v = target[o + b];
            out[a + b] += (1 - f) * v;
            if (f > 0) out[c + b] += f * v;
        }
    }
    return out;
}

// Keyframes for `target` (one column per raster frame, s.frames of them) before
// any quantization to a codebook. Gauss-Seidel: each keyframe's shared weight is
// well under its own, so the sweeps converge fast, and clamping inside the
// sweep lets the neighbours make up for a value the display cannot show.
export function fitKeyframes(target, numBars, s, maxHeight) {
    const SWEEPS = 16;
    const want = gather(target, numBars, s);
    const keys = new Float64Array(s.nk * numBars);
    for (let k = 0; k < s.nk; k++)
        for (let b = 0; b < numBars; b++) keys[k * numBars + b] = target[k * s.step * numBars + b];
    for (let it = 0; it < SWEEPS && s.step > 1; it++) {
        for (let k = 0; k < s.nk; k++) {
            for (let b = 0; b < numBars; b++) {
                let v = want[k * numBars + b];
                for (const l of s.links[k]) v -= l.w * keys[l.k * numBars + b];
                v /= s.diag[k];
                keys[k * numBars + b] = v < 0 ? 0 : v > maxHeight ? maxHeight : v;
            }
        }
    }
    return Uint8Array.from(keys, Math.round);
}

// Solve A X = B in place (A symmetric positive definite, n x n; B n x w).
function solve(A, B, n, w) {
    for (let j = 0; j < n; j++) {
        for (let i = j; i < n; i++) {
            let v = A[i * n + j];
            for (let k = 0; k < j; k++) v -= A[i * n + k] * A[j * n + k];
            A[i * n + j] = i === j ? Math.sqrt(v) : v / A[j * n + j];
        }
    }
    for (let b = 0; b < w; b++) {
        for (let i = 0; i < n; i++) {
            let v = B[i * w + b];
            for (let k = 0; k < i; k++) v -= A[i * n + k] * B[k * w + b];
            B[i * w + b] = v / A[i * n + i];
        }
        for (let i = n - 1; i >= 0; i--) {
            let v = B[i * w + b];
            for (let k = i + 1; k < n; k++) v -= A[k * n + i] * B[k * w + b];
            B[i * w + b] = v / A[i * n + i];
        }
    }
}

// Improve one segment's codebook and labels (from k-means on the fitted
// keyframes) against the frames themselves. Alternates two exact steps, each of
// which can only lower the error: the codebook that is best for the labels (a
// least-squares solve, since two entries meet in every walked frame), and each
// keyframe's best entry given its neighbours'. `target` holds the segment's
// `dim` bars, one column per raster frame; `snap` maps a height onto the grid
// the codebook is stored on. With no `passes` the labels are kept as given and
// only the codebook is fitted. Returns { codebook, labels }.
export async function refineSegment(target, dim, s, start, K, maxHeight, passes, onTick, snap) {
    const RIDGE = 1e-3;             // holds an entry no keyframe uses where it is
    const { nk, diag, links } = s;
    const want = gather(target, dim, s);
    const labels = Uint8Array.from(start.labels);
    let book = Float64Array.from(start.codebook);
    // The entry a dark keyframe uses stays at zero, or silence would leave a
    // pixel or two of bar on screen.
    let dark = -1;
    for (let k = 0; k < nk && dark < 0; k++)
        if (want.subarray(k * dim, k * dim + dim).every((v) => v === 0)) dark = labels[k];

    const refit = () => {
        const A = new Float64Array(K * K), B = new Float64Array(K * dim);
        for (let i = 0; i < K; i++) {
            A[i * K + i] = RIDGE;
            for (let d = 0; d < dim; d++) B[i * dim + d] = RIDGE * book[i * dim + d];
        }
        for (let k = 0; k < nk; k++) {
            const i = labels[k];
            A[i * K + i] += diag[k];
            for (const l of links[k]) A[i * K + labels[l.k]] += l.w;
            for (let d = 0; d < dim; d++) B[i * dim + d] += want[k * dim + d];
        }
        solve(A, B, K, dim);
        book = B.map((v) => (v < 0 ? 0 : v > maxHeight ? maxHeight : v));
        if (dark >= 0) book.fill(0, dark * dim, dark * dim + dim);
    };
    const relabel = () => {
        const q = new Float64Array(dim);
        let changed = false;
        for (let k = 0; k < nk; k++) {
            for (let d = 0; d < dim; d++) {
                let v = want[k * dim + d];
                for (const l of links[k]) v -= l.w * book[labels[l.k] * dim + d];
                q[d] = v / diag[k];
            }
            const nearest = (i) => {
                let e = 0;
                for (let d = 0; d < dim && e < best; d++) { const df = q[d] - book[i * dim + d]; e += df * df; }
                return e;
            };
            let best = Infinity, pick = labels[k];
            best = nearest(pick);
            for (let i = 0; i < K; i++) { const e = nearest(i); if (e < best) { best = e; pick = i; } }
            if (pick !== labels[k]) { labels[k] = pick; changed = true; }
        }
        return changed;
    };

    for (let it = 0; it < passes; it++) {
        if (onTick) await onTick(it / passes);
        refit();
        if (!relabel()) break;
    }
    refit();
    book = book.map((v) => (snap ? snap(Math.round(v)) : Math.round(v)));
    // The labels settle against the heights that ship.
    if (passes) for (let it = 0; it < 3 && relabel(); it++);
    return { codebook: Uint8Array.from(book), labels };
}
