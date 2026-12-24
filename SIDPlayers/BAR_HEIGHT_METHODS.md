# Bar-height methods for the spectrum visualizers

The bar visualizers (RaistlinBars family, ScrapColumns) can derive their bar
heights three different ways. A visualizer is compiled once per method it
supports, selected by a build flag, and the web app picks the variant at export
(see the build matrix and registry/UI notes below).

A study of another release's bars (per-waveform harmonic spread, volume
scaling, sync-driven flash) against ours is in
[`docs/studies/inflight-visualiser.md`](../docs/studies/inflight-visualiser.md).

| # | Method | Play calls/frame | Extra RAM | Quality | Status |
|---|--------|------------------|-----------|---------|--------|
| a | Modified-memory | 2 (real + analysis peek, backup/restore) | none | good | **shipped** (normal build) |
| b | Shadow-register | 1 (redirected) | small (order table + mirror) | good, cheaper | **shipped** (`SPECTROMETER_SHADOW`) |
| c | Precomputed FFT | 1 | large (codebook + index, ~10-15 KB) | best | **shipped** (`SPECTROMETER_BAKED`) |

## (a) Modified-memory — current normal build

`AnalyseMusic` (INC/musicplayback.asm) plays the tune, then plays a second
"peek" bracketed by `BackupSIDMemory` / `RestoreSIDMemory` (the save/restore
routines the exporter generates from the analyzer's modified-address list) so
the peek advances nothing. The peeked SID registers are mirrored to
`sidRegisterMirror` and `AnalyzeSIDRegisters` (INC/spectrometer.asm) turns
voice frequency + envelope into bar targets. Correct but costs two play calls
plus the per-frame memory save/restore.

### Note envelope on or off (live analysis, methods a and b)

Each live bar player ships a second build with `-define SPECTROMETER_NO_ADSR`
(`*NoEnv-code.bin`, `relocCodeBaseNoEnv` in the config): bars jump to each
note's sustain level and fall at the voice's release rate, with no envelope
and no volume scaling, for less analysis time and fewer redrawn bars. The
"Bar Motion" option picks it: on, off, or automatic. Automatic
(`chooseEnvelope` in `prg-builder.js`, `public/frame-budget.js`) runs the
tune's play routine on the analyser CPU for about 30 seconds, records each
frame's play cycles, and steps a model of the player's frame through them
(interrupt work from `frameBudget` in the config, then the main loop's redraw
in what the VIC leaves of the frame)
to estimate the share of frames that miss a bar redraw with the envelope and
without it. It leaves the envelope out only when it misses more than 15% of
redraws and the lighter build would miss no more than 15%; when both miss more,
something else is the bottleneck and the envelope stays. The `frameBudget`
figures are measured in VICE by `scripts/calibrate-frame-budget.js`, which also
prints the measured rate against the predicted one for each tune.

### How a voice spreads over the bars (live analysis, methods a and b)

The RaistlinBars family runs the ADSR simulation (`SPECTROMETER_ADSR`) with
`SPECTROMETER_ENVELOPE_CURVE` and `SPECTROMETER_VOLUME`.
`SPECTROMETER_HARMONICS` is written and tested but no player defines it: measured in VICE (frame-profile.js, RaistlinBars realtime,
height mode), it added 500-700 analysis cycles a frame and about 300 in
`UpdateBars` on busy tunes, and dropping it took JCH-Crystalline from 0.63 to
0.85 renders a frame. Without it a voice claims its bar and octave ghosts at
1/2 and 1/4; with two or more SIDs the bar at 3/4 and the ghosts a shift
lower. Each addition is its own define:

- `SPECTROMETER_HARMONICS`: a voice claims its fundamental bar and then the
  bars of its waveform's harmonic series (`harmonicTable`), harmonic n at
  log2(n) octaves up at the fundamental's level shifted right by the Fourier
  weight rounded to a power of two (a shift, so no multiply per harmonic):
  triangle odd harmonics weakly, sawtooth all of them, pulse one of three
  series picked by the pulse width's high nibble (square, 25%, thin), noise
  a flat 3/8 over the next 12 bars. With two or more SIDs the fundamental
  is claimed at 3/4 and its series a shift lower, since twice the voices add
  into the same 40 bars. Without it, every waveform casts octave
  ghosts at half and quarter level.
- `SPECTROMETER_VOLUME`: claims are scaled by the chip's `$D418` volume
  nibble through a follower that rises at once and falls one step every 4
  frames, so fades show and a `$D418` digi does not flicker the bars. A chip
  whose mirrored volume has never been non-zero stays at full scale, since the
  analyse build's mirror only sees play-time writes and many tunes set the
  volume once in init.

- `SPECTROMETER_FILTER` (no shipped player defines it; octave ghosts only, not
  `SPECTROMETER_HARMONICS`): a voice routed through the filter in `$D417` loses
  a quarter of a full bar per octave past the cutoff, above it for low-pass,
  below it for high-pass, both sides for band-pass. No mode, or low- and
  high-pass together, has no slope. Resonance is not modelled. The cutoff comes
  from `$D416` alone; the 8580 curve is linear, and the 6581 one is a rough
  curve that has not been checked against a chip. The slope is chosen by eye.
  It adds 50-200 analysis cycles a frame. No player defines it because the
  difference is hard to see, even side by side on a filter-heavy tune.

- `SPECTROMETER_ENVELOPE_CURVE`: decay and release follow the SID's curve
  instead of a straight line. The fall starts at the attack speed of the same
  nibble and halves as the envelope passes 93, 54, 26, 14 and 6 (of 255), read from the attack table. Without it
  a note falls at a constant rate from `releaseRateLo/Hi`, whose times are set
  by hand and run from 1 to 70 frames. The curve drops loud notes sooner and
  lets slow ones ring for as long as the chip does. The lowest sustain height
  (a sixth of a bar) still holds while the gate is on. It adds about 70-80
  analysis cycles a frame.

`scripts/test-spectrum-harmonics.js` checks all four, and the octave ghosts, on
the assembled code.
Measured there for three gated voices at volume 12, one analysis call costs
about 1,300 cycles with octave ghosts and 1,900 (triangle) to 3,100 (noise)
with both additions.

## (c) Precomputed FFT — `SPECTROMETER_BAKED`

The web app renders the tune, FFTs it, and vector-quantizes the 40-bar heights
with **split (product) VQ**: the column is cut into segments (bars/segment) that
are quantized independently, so segments animate on their own instead of the
whole column freezing on one shared codebook shape. It ships a fixed-size
codebook (256 columns × 40 bars, however split) plus one index byte per segment
per keyframe, loop-trimmed. Each segment's codebook starts from a seeded k-means
over the fitted keyframes, which stops early once a pass moves no keyframe to
another entry and leaves no entry empty (`scripts/test-kmeans.js`), and is then
refined against every raster frame (see "Fitting the keyframes"). The exporter picks the segment count per tune —
5×8 for best detail whenever the index fits RAM at the chosen keyframe rate,
dropping to 4/2/1 for long tunes so they animate all the way through. The
player replays it (`DecodeBakedFrame`, reading the segment count/width from the
data block) and drops the whole analysis subsystem (freqtable,
`AnalyzeSIDRegisters`, ADSR sim, register mirror, `barVoiceMap`,
`voiceRelease`). One play call, no bar maths, but needs the data in RAM and can
fail to find a clean loop on very long tunes.

The JS side is five modules: `public/bake-dsp.js` (the FFT analyser, the bar
and fine grids, whitening and the range fit), `public/loop-detect.js` (the
loop and song-end decisions, `detectLoop` and `resolveKeyframes`),
`public/keyframe-fit.js` (the least-squares fit of keyframes and codebooks),
`public/phrase-pack.js` (storing repeated passages once) and
`public/spectrometer-bake.js` (k-means, packing and the stream format the
player decodes, plus the entry points the app imports).

### Which part of the spectrum the bars cover

The span is fitted per tune (`fitRange` in `public/bake-dsp.js`). The
analyser keeps every frame's spectrum on a fine semitone grid (30 Hz–12 kHz,
peak and mean byte per band) next to the fixed 40 bars, and the bake takes the
lowest and highest bands that are alive by the whitening's own rule — busy
level (the 96th percentile over the tune) at least 18% of the busiest band's —
as the span, widened to at least four octaves. Loop detection and the length
measurement always run on the fixed 40–5500 Hz grid, so fitting the span never
moves a loop or a length. Measured over `SID/`, the bass end is 30–60 Hz on
every tune while the top runs from ~3 kHz (filtered leads) to ~6.5 kHz (noise
drums), so the old fixed 5.5 kHz ceiling was leaving up to ten bars dead on
some tunes and clipping others. The fitted span is shown in the Studio's
spectrometer timeline and in the export log. `scripts/test-range-fit.js`
covers it with synthetic audio.

### Resolution at the bass end

40 log-spaced bars from 30 Hz are about two semitones wide, and the 4096-point
window at 44.1 kHz (10.8 Hz bins, a ±32 Hz main lobe) cannot tell them apart
below ~540 Hz, so a bass note used to light four to six adjacent bars. The fine
grid therefore reads its low bands from longer windows: 186 ms and 371 ms, cut
from the audio decimated 8× (a two-stage boxcar, then every eighth sample), so
a 2048-point FFT on the decimated stream gives a 16384-point window's bins.
Each band takes the shortest window whose main-lobe half-width is no wider
than a bar at its pitch — the 4k window from ~270 Hz up, 186 ms from ~135 Hz,
371 ms below that. Requiring the whole lobe to fit instead (crossovers an
octave up) measured no better over `SID/` with
`scripts/measure-bass-resolution.mjs`: pitch spread 2.48 bars against 2.45,
and more smearing in time. The time smearing of a long window (a note
fading in and out over its length) only reaches the register nothing shorter can resolve. All three
windows are centred on the same instant, which is why a frame is computed
only once the audio reaches ~190 ms past its centre (`FRAME_NEED`). Through
the real pipeline over six `SID/` tunes, bars within 85% of the local peak
among the bottom twelve go from 4.1–6.4 to 2.4–3.9, the decimated windows
match true long FFTs to ~0.1 on the 0–111 scale, and the analysis costs about
half a second more per 45 s of audio (~6% of a bake). The fixed grid the loop
detection measures on stays on the 4k window alone.

### Spread and level

The live players' renderer adds 32% and 12% of a bar's height to its first and
second neighbours. On a real spectrum that removes about 60% of the difference
between adjacent bars, so the baked builds draw their heights as stored
(`INC/barrender.asm`) and the bake decides the look (`barHeightGrid` in
`public/bake-dsp.js`): `BAR_SPILL` is the share a bar adds to its neighbours,
`BAR_LEVEL` the gain, set so the average height matches the live renderer's, and
`BAR_CEILING` the height above which the gain eases off. Changing the look needs
no player rebuild. On Xiny-Laxity in VICE a redraw went from about 6,050 cycles
to 4,600; sharper bars move further and change colour more often, which gives a
few hundred of that back. `scripts/capture-prg-frames.js` captures two exports at the same
keyframe in VICE for comparing by eye.

Levels and span are read from the music alone: for a tune that ends, the frames
after its last sound are left out (`outputStore`'s `frames`). Counted in, a long
silence pulls the 96th percentile down to nothing and every bar stands at full
height. `scripts/test-song-end.js` covers it.

### Keyframes and interpolation

Keyframes are stored at 50, 25 or 16.66 Hz (one per 1/2/3 raster frames,
`bakedFrameDivisor`). The player runs one keyframe **ahead** of the display:
`TickBakedFrame` decodes the next keyframe into `bakedNext` as the previous one
becomes the target, and walks each bar from the current keyframe to the next
in equal 8.8 fixed-point steps over the frames in between, landing exactly as
the keyframe becomes current. The step table (delta → step) is built at init
for the export's divisor. Holding a keyframe until the next arrived gave every
bar a sawtooth at the keyframe rate; measured against the 50 Hz analysis over
the `SID/` fixtures, interpolating halves the error at 25 Hz (RMS ~5.5 → ~2.8
on the 0–111 scale) and makes 16.66 Hz keyframes (~4.4) smoother than held
25 Hz ones. `UpdateBars` still eases toward the moving target, so the look of
the rise and the release is unchanged.

That is what makes the segment policy work: the split is chosen from the
keyframe count at the chosen rate, so a two-minute loop that only fits 2×20 at
50 fps gets the full 5×8 split at 25 fps. The Advanced frame-rate setting's
"Best" takes the most slices that fit, at the highest rate that keeps them.
`spectrometer-bake.js` `tweenColumn()` models the walk bit-exactly and
`scripts/test-baked-decoder.js` drives the assembled player frame by frame
against it.

### Fitting the keyframes

Taking every second or third frame as a keyframe gets those frames right and
leaves the ones between to chance: an attack that starts between two keyframes
is lost or smeared. `public/keyframe-fit.js` instead minimises the squared error
over every raster frame the player shows, the walk across the wrap included. It
first solves for the best unquantized keyframes, runs k-means on those, then
alternates two exact steps: the codebook that is best for the current indices (a
least-squares solve, as two entries meet in every walked frame) and each
keyframe's best entry given its neighbours'. The entry a silent keyframe uses is
held at zero. `scripts/measure-bake-fit.mjs` compares the result with sampling and k-means
alone: 4-9% lower rms error on tunes stored at 25 or 16.66 Hz, and no change at
50 Hz, where nothing is interpolated. `scripts/test-keyframe-fit.js` covers it.

A looped stream wraps after exactly the tune's period. The loop is found in
raster frames, and a period P is usually not a whole number of keyframes, so
the bake stores `ceil(P / divisor)` keyframes and the last one lasts only what
is left (`bakedLastKfFrames`, data-block `$75`, 1..divisor; 0 means the divisor).
`TickBakedFrame` holds the last keyframe for that many frames, so the walk
toward the loop keyframe is cut short there and lands a frame or two early.
Rounding the period to whole keyframes instead moved the bars against the music
by up to half a keyframe on every pass: a 101-frame loop at 25 Hz was about 6 s
out after ten minutes, and the clock, which re-syncs on the stream's wrap,
drifted with it.

### Storing repeated passages once

The index streams sit in RAM uncompressed while they play, and a tune repeats
its patterns, so `public/phrase-pack.js` stores each segment as a list of
phrases: a length (1–255 keyframes) and the place its index bytes are read from.
New material goes into a pool, a repeat points back into it. The byte layout is
at the top of that file, and `NextPhrase` in `INC/spectrometer.asm` reads it. A
phrase always starts at the loop keyframe, so a wrap only re-points each segment.

The room this makes goes into detail. Where a tune's length rules out five slices
at 25 Hz, `bakeFromStore` encodes that split as well as the one
`chooseSegments` picked, and ships whichever shows bars nearer the tune's by rms
error. Repeats are first matched exactly; if that does not fit, near repeats are
taken too, at the least squared error that fits, and the codebook is then fitted
again to what is really shown. Silent keyframes only take exact matches. A frame
rate the user fixed is kept and only the slice count can rise; "Best" may also
go up to 25 Hz (`autoRate`). `prg-builder.js` passes the RAM the tune and player
really leave as `freeBytes`, so the stream is packed to that.

How much it gives depends on the tune: rms error is 30% lower on
magnar-wonderland12 (16.66 Hz × 2 slices becomes 25 Hz × 5), 23% on
psych858o-somerengroove, 7% on Xiny-Laxity, about 1% on trident-elysoun, and
nothing on tunes that already had five slices at 25 or 50 Hz. The bake takes
longer where two splits are tried, and the export grows where the budget was not
full. `scripts/test-phrase-pack.js` covers the packer and the choice.

Things measured and not done, for the record: consecutive keyframes take a
different index on 78–94% of keyframes at 25 Hz, so a changed-segment bitmask
would cost more than it saves; a single 256×8 codebook shared by all five
segments (2 KB instead of 10 KB) lands between the 4×10 and 2×20 splits in
error, and a shared 256×4 book with ten segments (1 KB + 10 bytes/keyframe)
matches 5×8 almost exactly but only wins RAM on loops under ~75 s, where RAM
is not the constraint.

## (b) Shadow-register — `SPECTROMETER_SHADOW`

Goal: one play call and no per-frame save/restore, while still getting the
per-register values method (a) needs. Instead of playing twice, redirect the
play routine's SID writes into a shadow buffer, then replay them to the real
SID in a fixed order.

### Emulation side (web app, extends the existing analyzer) — BUILT + verified
Implemented in `public/spectrometer-shadow-detect.js` (`detectWriteOrder`). It
drives the 6510 emulator already in `sidquake.wasm` (via existing exports -
`cpu_execute_function`, `cpu_set_record_writes`, `cpu_get_write_sequence_*`,
`cpu_set_tracking`; no rebuild), captures the order each register is first
written **per frame**, and reports the dominant order + its consistency. Steps:
1. Load the music into CPU RAM, init the tune, then step `play` frame by frame
   with write-recording on.
2. Dominant order = most frequent per-frame first-write signature; consistency =
   its share of frames.
3. Consistency **no longer gates the tune** - it only decides which order we
   bake. `analyzeShadow` always returns a full **25-entry** replay order (a
   permutation of `$00-$18`): when consistency >= 60% we keep the detected order
   and append any registers the tune never wrote in fallback order; below 60% we
   use the fallback order outright (`$18,$17,..,$00` - descending). Measured on
   real tunes: JCH-Crystalline
   and stinsen-diagonality are 100% consistent; axelf (30%), Xiny-Laxity (50%),
   knightrider (76%), dane (87%) vary - all now handled, the low ones via the
   fallback order.

For a multi-SID tune the same detection covers every chip: the recorded offsets
are already relative to `$D400`, so chip N's registers appear as `$20*N + $00-$18`
and go into the same order list, preserving the tune's own cross-chip interleaving.
`analyzeShadow` takes a `numChips` option and returns **25 entries per chip**.

`analyzeShadow()` also finds the **store sites** and **verifies the redirect**:
it scans the executed code (init **and** play) for absolute stores to `$D4xx`
(STA/STX/STY - `8D/9D/99/8E/8C`), then re-runs with every site's high byte
repointed at a shadow page and checks that **zero** writes still reach the real
`$D4xx` (redirect complete). It returns `{ suitable, order, usedFallback,
storeSites, redirectComplete }`. `suitable` is now purely `redirectComplete` -
the *only* thing that blocks shadow is a SID write that doesn't come from a
patchable store (an indirect or self-modifying store address), because then we
can't mask the SID. The exporter patches the site offsets to the chosen shadow
page and bakes the 25-entry `order`.

### Why replay all 25 registers every frame
The mirror is seeded by the **init** routine's redirected stores (volume, filter
setup) as well as each frame's play, so it always holds the tune's full intended
SID state. Replaying only the observed subset dropped init-only registers (the
tune would play at the wrong volume, or silent) and any register an occasional
frame wrote but the dominant frame didn't. So the C64 replays **all 25**
registers from the mirror every frame in the baked order; re-writing an unchanged
register with its own mirror value is harmless, and no write is ever missed.

### Multi-SID
Only the *high* byte of each `$D4xx` store is repointed, so every chip keeps its
natural offset within the redirected page: SID 1 lands at `mirror + $00`, SID 2 at
`+ $20`, SID 3 at `+ $40`, SID 4 at `+ $60`. Those are the same offsets the replay
uses to index `$D400`, so **one page-aligned mirror covers all four chips** and the
replay loop is unchanged apart from running longer. Cost is 25 more replayed
registers per extra chip (~500 cycles), against a whole extra play call for method
(a). The mirror grows from 100 to 121 bytes in shadow builds
(`SIDMIRROR_CHIP_STRIDE`/`SIDMIRROR_SIZE` in `INC/common.asm`), and the order table
reserves `4*25+1` bytes.

This assumes the chips sit on the `$D400 + $20*N` grid, which is what the C64
players assume everywhere else too (`RestartMusic`, `AnalyseMusic`,
`AnalyzeSIDRegisters`). The exporter checks the analyzer's detected chip addresses
and refuses shadow for anything else. A chip outside the `$D4` page (e.g. `$D500`)
is caught earlier and more cheaply: its stores aren't `$D4xx`, so they never get
redirected and show up as leaked writes.

### PRG baking
- Bake the canonical order table into a small data block the player reads.
- Patch the play routine's SID stores to target the shadow buffer instead of
  $D4xx: rewrite the high byte of every `8D/9D/99 lo D4` operand to the shadow
  page. (Indexed and self-modifying players need care — verify against the
  analyzer's write-site list; if any site can't be safely repointed, fall back
  to (a).)

### C64 side (`SPECTROMETER_SHADOW` build flag) — BUILT
Per frame (`PlayMusicShadow` in `INC/musicplayback.asm`):
1. `jsr SIDPlay` — writes land in `sidRegisterMirror` (the play routine's `$D4xx`
   stores were repointed there by the exporter; init's were too, at startup).
2. Replay **all 25** registers of every chip to the real SID in the baked order:
   `ldy shadowOrder,x / bmi done / lda sidRegisterMirror,y / sta $D400,y`. The
   table holds 25 entries per chip and ends in `$FF`, so the terminator alone
   bounds the loop to the chips the tune actually uses — a single-SID export
   replays exactly the 25 it used to, at exactly the old cost.
3. `jmp AnalyzeSIDRegisters`, which reads the mirror directly for bar targets.
No second play, no backup/restore.

### Risks / open questions
- SID write **order** matters for hard-restart / gate timing; replaying final
  values in the baked order reproduces audio only when each register is written
  at most once per frame. Multi-write registers within a frame lose intermediate
  values — measure how often that actually happens.
- Patching SID stores in an arbitrary (possibly self-modifying or indexed)
  play routine is the fragile part; a store whose address can't be statically
  repointed shows up as a leaked write and disqualifies the tune (falls back to
  (a) in the UI).
- Only validatable on real hardware / VICE — build in stages, testing each.

## Build matrix

Each supporting visualizer compiles up to three code blobs via flags
(`<none>` = a, `SPECTROMETER_SHADOW` = b, `SPECTROMETER_BAKED` = c), e.g.
`RaistlinBars-code.bin`, `RaistlinBarsShadow-code.bin`, `RaistlinBarsFFT-code.bin`.
Each variant's config JSON lists its binary + the data-block addresses it needs;
the registry/UI exposes the choice. All four bar players (RaistlinBars,
RaistlinBarsWithLogo, RaistlinMirrorBars, RaistlinMirrorBarsWithLogo) ship all
three methods. ScrapColumns and the non-bar visualizers still ship (a) only.

`scripts/build-players.sh` rebuilds every variant; `--check` builds to a temp
directory and diffs against the committed artifacts instead of overwriting them.

## Which one the app picks

In the UI (a) is "VU Meter", (b) "VU Meter (light)" and (c) "Spectrometer"
(`dataSourceName` in `public/visualizer-registry.js`; the Piano's two are
"Standard" and "Light").

Selecting a bar card lands on **(a) modified-memory** (`selectVisualizer` in `public/ui.js`). It works on any tune, needs no
precomputed stream in RAM, keeps every subtune of a multi-song file, and exports
with nothing to render first. Method (c) is one click away on the Method panel,
but it has to render the whole tune and store it, which caps
how much of a non-repeating tune it can show — not something a first export
should opt into silently. A method the user chooses is tried first on the next
tune until the page is reloaded (it is not stored: each visit starts on (a)).
When a method cannot be built for the tune in hand (calls/frame, SID count,
memory) the order is (a), (b), (c).

Method (c) is offered for a file of several tunes only once the Song tab's
"Export just this tune" is ticked: the stream is baked from one subtune, so
until the export is locked to one there is nothing for it to describe. The lock
is also what gives that export a song length and the forced loop — see
`multiSongExport` in `public/ui.js`.
