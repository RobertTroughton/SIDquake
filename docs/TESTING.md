# Testing

## `npm test`

Pure Node, no browser. The core of it is harnesses that drive the *real
assembled 6502* in the WASM 6510 emulator, covering the places the C64 side and
the exporter must agree byte-for-byte:

- `scripts/test-baked-decoder.js`: baked FFT stream.
- `scripts/test-shadow-replay.js`: shadow-register replay order.
- `scripts/test-piano.js`: the Piano player's note mapping, envelope and key
  drawing, run from the assembled player in both register-mirror layouts.
- `scripts/test-spectrum-harmonics.js`: the live ADSR bar analysis's
  per-waveform harmonic series, the octave ghosts the players use in its place,
  and the `$D418` volume scale, from one voice in the register mirror.
- `scripts/test-frame-budget.js`: `public/frame-budget.js`, the per-frame play
  cycles it reads off the analyser, the redraw rate it steps through them and
  the rule that leaves the note envelope out.
- `scripts/test-timer-layout.js`: calls each assembled player's timer routines
  and diffs memory to check where the play-time clock lands.
- `scripts/test-song-restart.js`: a forced loop and the song keys start from the
  exported song in every player.

The rest:

- `scripts/test-loop-prepass.js`: steps real tunes from `SID/` on the 6510
  analyser and checks the register pre-pass finds HVSC's loop period to the
  frame.
- `scripts/test-range-fit.js`: feeds the bake synthetic tones and checks the
  per-song frequency span it fits.
- `scripts/test-keyframe-fit.js`: the bake's keyframe fit, its drawn heights and
  that it cuts the loop the analysis reported.
- `scripts/test-phrase-pack.js`: storing a baked stream's repeats once, and the
  bake using the room for more detail.
- `scripts/test-kmeans.js`: the bake's k-means stops early with output
  byte-identical to running every pass (`--bench` times both).
- `scripts/test-analyser-edge-cases.js`, `scripts/test-shadow-detect.js`: PSID
  header rules, play-address-0 tunes and the shadow scan, on tunes the tests
  build from a few bytes of 6502 (`scripts/lib/psid-asm.js`).
- `scripts/test-psid-v5.js`: SID format v5 in every header reader and both
  engines: chip layouts, text fields, embedded song lengths, the FM flag.
- `scripts/test-loop-detect.js`, `scripts/test-song-end.js`,
  `scripts/test-bake-cache.js`, `scripts/test-vu-visibility.js`: song length,
  loop and bake decisions (see [`ANALYSIS.md`](ANALYSIS.md)).
- `scripts/test-analysis-version.js`: the loop detection and the pre-pass
  still answer what their version constants pinned, so stored scan results
  are not read back across a change (see [`ANALYSIS.md`](ANALYSIS.md)).
- `scripts/test-logo-fit.js`: the logo placement maths.
- `scripts/test-c64-render.js`, `scripts/test-image-memory.js`: the C64 preview
  matches the export, and converted pictures keep their real memory footprint.
- `scripts/test-memory-map.js`: `memory-map.js` agrees with `sid_analyze`, scales
  its play calls by the tune's rate, keeps what a timed-out init wrote, and stops
  at its budget or when no player could fit.
- `scripts/test-export-placement.js`: real exports keep off RAM the tune writes,
  save and restore only play's writes, refuse a rate the player cannot make, and
  redirect every kept song's SID stores.
- `scripts/test-export-gate.js`: the page maps the songs the export will hold and
  offers methods on the fastest one's rate.
- `scripts/test-gfx-reserve.js`: graphics a player builds at startup
  (`extraGraphics`; a made-up block, since no shipped config has one) are kept
  clear of the tune, code and baked data in an export.
- `scripts/test-bar-renderer.js`: the Raistlin players' renderer
  (`INC/barrender.asm`), assembled and run in the 6510 emulator on random bar
  heights: both screens match a full redraw, colour RAM matches the colour
  table, and no colour is written while the beam is in the spectrum
  (`--cycles` prints the cost).
- `scripts/test-bar-motion.js`: `UpdateBars` in the same players, every height
  against every target (`--cycles` prints the cost).
- `scripts/test-resid-engine.js`: the reSID engine the fast song-length scan
  renders with: pitch, play clock, stack, play-address-0 and subtune handling.
- `scripts/test-worklet.js`: the AudioWorklet asks again when a request comes
  back empty, keeps its queue across a pause, and hands spent blocks back.
- `scripts/test-playback.js`: `sid-playback.js` against stubbed Web Audio
  objects: pause, stop, a subtune change and a reload fade out before they cut,
  and the clock counts queued audio at the speed it was rendered at.
- `scripts/test-sidquake-core.js`: starting the page's analyser leaves the
  `SIDquakeModule` factory callable for the other loaders, and `analyze()`
  reports writes to `$FFFF` and zero-page `$FF`.
- `scripts/test-bake-worker.js`: an engine download that failed is tried again
  by the next scan, in the worker and in the page fallback.
- `scripts/test-manifest-escape.js`: header text and file names reach the export
  manifest escaped.
- `scripts/test-zip-writer.js`, `scripts/test-share-shards.js`: the hand-written
  zip layout, and the three copies of the share-meta shard hash agree.
- `scripts/test-render-determinism.js`: a render on either engine depends only
  on the tune, not on what the module played before it.
- `scripts/test-engine-contract.js`: both engines answer the shared `audio_*`
  calls the same way for 1/2/3-SID, multi-song and "either"-model tunes: song
  counts, chips, PAL/NTSC, header and forced chip models.
- `scripts/test-properties.js`: seeded, generated headers corrupted from the
  tunes in `SID/`: nothing throws, the analyser and the reSID engine accept and
  reject the same files, `psid.js` reads every accepted one the same way, and
  `sid_analyze` repeats itself. `--cases=N --seed=S` for a longer sweep.
- `scripts/test-goldens.js`: the whole-tune regression. For a fast tier of
  tunes from `SID/` it compares the `sid_analyze` results, the analyser CPU's
  SID write trace (hashed per block of play calls), hashes of both engines'
  output and, for three of them, of the spectrometer bake (rows, whitened rows,
  loop poll, tune analysis, packed stream) against
  `scripts/goldens/<tune>.json`, and names the field or trace block that moved.
  `npm run test:goldens` runs all of `SID/`, baking every tune (under three
  minutes; CI runs it). A change that is meant to move what the emulation produces
  rewrites the fixtures with `--update` (`--only=<tune>,...` narrows it), and
  its commit says why they moved.

`package.json` holds the authoritative list.

## Browser checks (Playwright, not in `npm test`)

Almost nothing covers the browser UI. The exceptions all need Playwright, which
isn't a dependency (`npm install --no-save playwright`):

| script | covers |
|---|---|
| `scripts/mobile-layout-check.js` | HVSC and Studio modals at phone sizes (fields big enough not to trigger iOS zoom, "Use this tune" at the top, rows left in the listing with a tune playing, the Studio opening itself), and the HVSC embed's Select staying on screen in portrait and landscape |
| `scripts/logo-drop-check.js` | picking a logo lands in the input the exporter reads |
| `scripts/studio-smoke-check.js` | load a SID -> Studio -> background analysis -> export manifest, and the sticky visualizer choice; an export mid-scan leaves the length and loop out, one after the scan includes them; the length notice's style, the Generate nudge, and both going away when another tune loads; the footer's measuring indicator, its "calculated" result and its fade; the bars start on the VU Meter on every visit. Builds the share-meta and split-index files first if they are missing |
| `scripts/device-check.js` | a device matrix from iPhone to 2560px desktop: horizontal scrolling, clipped content, tap target and text sizes, contrast, how many HVSC rows fit |
| `scripts/hvsc-deeplink-check.js` | a `?tune=` link arrives loaded and described, in either index/share-meta order and when the quick play fails; builds its own one-tune mirror |
| `scripts/player-check.js` | a rejected file leaves the previous tune loaded, Load then Play initialises the C64 once, a chip change restarts on that chip, Play after Pause resumes, the clock trails the engine by what is queued, the VU answer stays with its tune, a play-address-0 tune is refused at export |
| `scripts/compression-check.js` | crunching an export keeps the page answering, and gives the same bytes in the worker and on the page |
| `scripts/embed-options-check.js` | every documented embed option reaches the widget: chrome switches, configurable text, palette, root confinement, initial sort and query |

To make a `.prg` without the browser UI (for a demo, or to run in VICE):
`node scripts/export-prg.js <tune in SID/> <visualizer id> <out.prg> [method]`,
the same headless export the seam scripts use. `--opt=<id>=<value>` sets an
option control by its element id first, e.g. `--opt=colorEffect=0` for a bar
player's height colour mode; `--logo=<png>` drops a logo on a logo player.
With `--opt=envelope=auto` (the default) on a live bar player it prints the
Bar Motion choice and the estimated dropped redraws with and without the
envelope.

## Raster splits (VICE)

Nothing in `npm test` sees a VIC-II, so the players' raster splits are covered
by two scripts that export a real `.prg` and run it in VICE
(`apt-get install -y vice xvfb`; the C64 ROMs come from `roms/`):

- `scripts/seam-check.js` renders frames and checks the line below the logo's
  sprite curtain holds info text rather than data fetched through the logo's
  pointers.
- `scripts/seam-latency.js` breaks on the split handler's `$d011` write to
  report how many cycles of margin the switch has left (`--watch=curtain` reads
  sprite 0's Y there instead, i.e. whether the curtain that hides the switch was
  up at all).

Both take `--method` (which bar data to export with) and share
`scripts/lib/seam-lib.js`. Run them after touching a logo player's split, with
`scripts/make-test-logo.js`: a shipped gallery logo's artwork stops short of the
band and hides anything that goes wrong at its bottom edge.

## Slow checks to run by hand

- `scripts/vice-play-rate.js <export.prg> --play=XXXX [--skip=N] [--calls=500]`
  when a tune sounds slow in an export: runs it in VICE, breaks on the play
  address and reports play calls per raster frame (2 for a realtime-analysis
  visualiser on a single-speed tune: the play and the peek). Fewer means the
  frame call's overload guard (`INC/multicallirq.asm`) dropped frames.
- `scripts/frame-profile.js <export.prg> [--asm=<player.asm>] [--define=NAME] [--skip=500] [--frames=100]`
  when a bar player renders slowly or its colours tear: runs the export in
  VICE, finds the player code in RAM, breaks on each profiled routine's entry
  and return, and prints per routine its calls a frame, average and maximum
  cycles and the raster line it ended on, plus the IRQ's share of the frame.
  `--asm`/`--define` must match the build the export used (default
  RaistlinBars, realtime); make the export with `scripts/export-prg.js`.
- `scripts/capture-frames.js <export.prg> <outdir> [--asm=..] [--define=..] [--from=5000] [--shots=200] [--step=2]`
  to compare two builds of a bar player by eye: screenshots of the same music
  frames of each export in VICE, ready for a side-by-side GIF (the `ffmpeg`
  line is in its header).
- `scripts/calibrate-frame-budget.js [--configs=..] [--tunes=..] [--work=dir] [--jobs=2]`
  after changing a live bar player's interrupt or redraw cost: profiles every
  bar player, method and envelope setting on a set of tunes from `SID/` (an
  hour or so), prints measured against predicted redraw rates and the
  `frameBudget` blocks for the configs. Runs are cached in `--work`.
- `scripts/buffer-race-check.js <export.prg> [--mirror] [--logo] [--define=NAME] [--renders=300]`
  after changing when a Raistlin bar player draws or swaps its screen buffers:
  stops on every redraw in VICE and fails if it draws into the buffer the VIC
  is handed. Use a heavy tune (about one redraw a frame or fewer).
- `scripts/wave-colour-check.js <export.prg> [--mirror] [--logo] [--height] [--define=NAME] [--frames=300]`
  after changing how or when a Raistlin bar player colours its bars: compares
  each bar's colour RAM with the colour of the height it is shown at, once a
  frame in VICE, and fails above 1% (`--limit`) of bar-frames in another
  height's colour. Use an ordinary tune: a very heavy one, or an FFT export in
  Height mode, shows a few percent one frame late. Also prints the share of bar-frames shown in each C64
  colour. `--height` for a Height colour export.
- `scripts/bar-screen-check.js <export.prg> [--mirror] [--logo] [--define=NAME] [--samples=20]`
  after changing RaistlinBars' or (`--mirror`) RaistlinMirrorBars' renderer
  (`--logo` for the WithLogo player): stops the export in VICE between
  renders and checks every bar cell of both screen buffers against the height
  the player recorded for it. Exits non-zero on a wrong cell.
- `scripts/piano-write-timing.js <export.prg>` after changing when the Piano
  player writes its keyboard: runs the export in VICE with watchpoints on the
  keyboard's colour and screen RAM and reports the raster line of each write;
  any on lines 187-250 (while the keyboard is drawn) fails it.
- `scripts/bar-colour-timing.js <export.prg> --rows=FIRST-LAST [--writes=3000] [--wait=25]`
  after changing when a bar player writes colour RAM: watches stores to the
  spectrum's colour rows (text rows FIRST to LAST) in VICE and fails if any
  lands on a raster line those rows are drawn on. Rows: RaistlinBars 5-21,
  RaistlinMirrorBars 5-18, RaistlinBarsWithLogo 12-22,
  RaistlinMirrorBarsWithLogo 12-21. Try a CIA multi-speed tune
  (`psych858o-xtrovert.sid`) as well as a heavy single-speed one.
- `scripts/piano-lit-count.js <tune.sid> [callsPerFrame] [frames]` after
  changing when the Piano player strikes or lifts a key: plays the tune and
  feeds each frame to the assembled player, then reports how many keys are lit
  on average and at most.

- `scripts/native-check/run.sh [--valgrind] [resid|sidplayfp]` builds the
  engines natively under ASan/UBSan or valgrind and checks a render does not
  depend on what played before it; for bugs the WASM heap hides. See its
  README.

- `scripts/build-players.sh --check` after touching `SIDPlayers/`: did any
  shipped binary move?
- `scripts/cpu-crosscheck/run.sh` after touching the 6510 decoder or either bus
  adapter. Needs a C++ toolchain and takes minutes (`run.sh 2000` takes
  seconds; CI runs that). See [`CPU_CORES.md`](CPU_CORES.md).
- `scripts/cpu-crosscheck/singlestep.sh [--sample N]` after touching the 6510
  decoder: Tom Harte's SingleStepTests and Klaus Dormann's functional test,
  downloaded at run time (never committed). Needs `curl` and `g++`; CI runs it.
  See [`scripts/cpu-crosscheck/README.md`](../scripts/cpu-crosscheck/README.md).
- `scripts/bench-bake-analysis.mjs [bake-module] [tune.sid]` after an
  optimisation or refactor of the bake: times the per-frame analysis and
  hashes its output (`hash`), then hashes the whitened rows, the loop poll,
  `analyzeRows` and the packed bake (`bake hash`), so a copy of the old module
  passed as `bake-module` (copied together with `bake-dsp.js`,
  `keyframe-fit.js`, `phrase-pack.js` and `loop-detect.js`, which it imports) shows whether the output stayed
  byte-identical.
- `scripts/measure-bass-resolution.mjs [bake-module] [seconds]` after changing
  the bake's bass windows: pitch spread and time smearing of the bottom bars
  over every tune in `SID/`.
- `scripts/measure-bake-fit.mjs <tune> [tune ...]` after changing the bake's
  compression: rms difference between the bars the C64 shows and the
  uncompressed ones, against plain sampling and k-means, and the error of each
  split the bake tried.
- `scripts/capture-prg-frames.js <export.prg> <outdir> [--keyframe=N] [--frames=N]`
  after changing how the FFT bars look: one VICE screenshot per raster frame from
  a given keyframe, so two exports can be compared at the same moment.
