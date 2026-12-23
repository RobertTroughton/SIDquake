# Tune analysis

How SIDquake learns what a tune does before it plays or exports it: the 6510
analyser run (`sid_processor.cpp` over the analysis bus in
`cpu6510_wasm.cpp`), the JS glue that drives it, and the song-length / loop
scan. The spectrometer bar data built from the same machinery is in
[`SIDPlayers/BAR_HEIGHT_METHODS.md`](../SIDPlayers/BAR_HEIGHT_METHODS.md); the
CPU core itself is in [`CPU_CORES.md`](CPU_CORES.md).

## WASM side (`sidquake.wasm`)

**`cpu6510_core.h`** - the 6510 instruction set, templated over a memory bus
- Complete MOS 6510 instruction set (legal + illegal opcodes), decoded once
- The bus supplies the registers plus `fetch`/`read`/`write`/`jumpTarget`/`jam`,
  which is what lets the analysis and playback cores differ without duplicating
  the decoder. See `docs/CPU_CORES.md`.

**`cpu6510_wasm.cpp`** - analysis bus over that core
- The machine is the `Analyser6510` class; the `cpu_*` exports drive one
  default instance
- Memory access tracking (execute/read/write/jump-target flags per address)
- SID register write capture (supports up to 32 SID chips)
- Zero-page write tracking
- CIA timer detection
- Key exports: `cpu_init`, `cpu_step`, `cpu_execute_function`, `cpu_get_*`

**`sid_processor.cpp`** - SID file format handler
- Parses PSID/RSID headers (v1-v4)
- Runs emulation analysis: loads SID, calls init, runs play for N frames
- Extracts: modified addresses, zero-page usage, SID writes, clock type, SID model
- Metadata editing and modified SID export
- Key exports: `sid_init`, `sid_load`, `sid_analyze`, `sid_get_*`, `sid_set_*`

**`opcodes.h`** - Shared opcode table (256 entries with mnemonic, addressing mode, size, cycles)

The analyser counts a SID "chip" per `$20` slot in `$D400-$D7FF` or
`$DE00-$DFFF` that a play routine writes to, in any subtune, plus `$D400`
always and the second and third SID addresses a v3/v4 header declares. Writes
made by init are left out: an init that clears the whole mirror range would
otherwise count as 32 chips. A play routine that does not return, or an init
that times out, is counted too (`sid_get_play_timeouts`,
`sid_get_init_timeouts`): either one means the memory maps are incomplete.
Calls per frame are worked out per subtune from its speed bit and the CIA
timer its init programs (`sid_get_song_calls_per_frame`); the exporter uses the
rate of the subtune it exports, `sid_get_num_calls_per_frame` is the start
song's.

Header rules the analyser applies: an init address of 0 is the load address; a
file claiming 0 songs is analysed as one; a play address of 0 means init hung
the player on an interrupt, so each frame enters the handler it installed as an
interrupt (see "Calling into a tune" in `CPU_CORES.md`), and
`sid_get_resolved_play_address` reports it. The exporter refuses such a tune:
the players JSR the play address, and a handler ending in `RTI` cannot be
called that way. A load that fails any check, including "does not fit in 64K"
(-7), leaves the previously loaded tune intact.

## JS glue

**`sidquake-core.js`** - WASM bridge
- `SIDAnalyzer` class wrapping all WASM calls via `cwrap()`
- Manages WASM heap memory allocation for file transfers
- Provides clean JS API: `loadSID()`, `analyze()`, `updateMetadata()`, `createModifiedSID()`
- `analyze()` wraps `sid_analyze`. The page takes its memory map from
  `memory-map.js` instead; `sid_analyze` is what the goldens and
  `test-memory-map.js` compare against.

**`memory-map.js`** - which RAM the songs in an export use
- `mapMemory()` answers what `sid_analyze` does (modified addresses, play rate,
  SID chips, code and data bytes) from the exported `cpu_*` calls, in the bake
  worker (`mapTuneMemory()` in `spectrometer-bake-runner.js`), so the page stays
  live and a new tune cancels the old one's run.
- `ui.js` `ensureMemoryMap()` maps the chosen song, or every song when all are
  kept, once per choice. An export waits for the map of the current choice.
- Each song runs for ten minutes of raster frames (`MAP_FRAMES`), so a tune that
  plays eight times a frame gets eight times the play calls. A song and the
  whole run each have a cycle budget; songs stopped by it count in
  `truncatedSongs`.
- The run stops with `memoryFull` once no free block could hold the smallest
  player (`MIN_PLAYER_BYTES`), and the page then offers no visualizer.
- `modifiedAddresses` is everything init or play wrote and the layout keeps off
  it. `saveRestoreAddresses` is play's writes only, or everything when a run
  ended early.
- An init that never returns still contributes what it wrote before the cap.
  The Modified Memory row reads "Unknown" when nothing was traced and appends
  "(incomplete)" when any song timed out or was cut short, and an export with
  save/restore logs a console warning.

**`analysis-store.js`**, **`loop-prepass.js`**, **`spectrometer-shadow-detect.js`**
and the `spectrometer-bake*.js` family consume the analyser; the bake is
described in `BAR_HEIGHT_METHODS.md`. The pre-pass and the shadow and VU scans
drive the analyser CPU through **`analyser-session.js`**: `startTune()` sets up
the C64 environment, loads the music with one `cpu_load_memory` call
(`loadMusic()`), dropping any byte that would land past `$FFFF` as
`sid_analyze` refuses such a tune, runs init for the subtune and returns the
play caller and the subtune's play rate. Each play call gets two raster frames
of cycles (`PLAY_CYCLE_CAP`), because a call that waits for a raster line can
start just past it; `sid_analyze` allows 20,000. They read the PSID
header with **`psid.js`** `parseSidHeader()`; `sid-playback.js` is a classic
script and keeps its own reader.

The shadow scan covers every song the export keeps: store sites are pooled, and
the redirect has to hold in each song. A play call that runs out of cycles makes
the tune unsuitable, since later stores were never seen.

The "these bars will be empty" warning (`analyzeVuVisibility`, run by `ui.js`
`checkVuVisibility`) steps the song the export plays (`exportSubtuneIndex()`)
for 1,200 raster frames, and warns when no voice is open the way the live bar
methods look for over an audible lead-in of 3 s or more. A multispeed tune's
play calls are converted to frames with `playTiming()` from `analyser-session.js`,
the same per-subtune speed reading the pre-pass uses.

## Song length and loop detection

Driven from `ui.js`; the results land on the Studio's Song tab.

- Song length (`runTuneAnalysis` → Song tab): the scan measures the tune itself
  (`measureOnly`), so no length is capped by what the spectrometer can store.
  A scan that resolves neither a loop nor an ending gives the C64 a running
  clock with no total, and offers "Keep looking" — the same search with the
  window doubled for that tune
- The scan runs in the background once the Studio opens, and there is no way
  to stop it early and keep a partial answer. Instead, an export pressed while
  it is still running goes ahead without it: no length (running clock, no
  total) and no forced loop, exactly as if nothing had been resolved. The scan
  carries on, and an export after it lands includes both; the Song tab, the
  manifest and the export status say so. The export status uses its louder
  `notice` style for both "exported without the length" and "measuring has
  finished, export again", and the second also makes the Generate button
  pulse until it is pressed; loading another tune or changing the tune choice
  takes both away (`showLengthNotice` / `clearExportStatus` in `ui.js`). Two cases still wait for the scan: the
  baked Spectrometer, whose stream is cut from the scan's own render, and a
  queue run, which has nobody to export again. With no background scan running
  (no Worker), the export measures under
  its overlay as before
- The scan itself (`spectrometer-bake-core.js` `renderAndAnalyze`) runs a
  register pre-pass first (`loop-prepass.js`): the tune's player is stepped on
  the 6510 analyser for the whole window, about a second's work, and the frame
  its SID writes start repeating from and the exact period they repeat with
  come out. The audible loop can only be a divisor of that period, starting no
  later than that intro, so the audio render stops after intro + one period +
  a confirm window and `detectLoop` checks that one lag (its `hint`) instead of
  polling every lag for two passes. Silence shorter than the period is part of
  the tune while a hint stands, which is what lets a loop with a long quiet
  tail (Crystalline, JCH) be found rather than reported as an ending. A hint
  the audio does not confirm is dropped and the old search carries on from
  where the render is; a tune the analyser cannot drive gets no hint at all
- Scan results are stored across reloads (`analysis-store.js`), keyed on the
  tune, the scan options and `ANALYSIS_VERSION` (`spectrometer-bake-core.js`),
  which joins `LOOP_DETECT_VERSION` (`loop-detect.js`) and `PREPASS_VERSION`
  (`loop-prepass.js`). A change that moves what the loop detection or the
  pre-pass answers bumps the matching constant, so older results are not read
  back; `scripts/test-analysis-version.js` hashes both on fixed inputs and
  fails until the constant is bumped and the new hash pinned
- Files holding several tunes (`multiSongExport`): everything that can only
  describe one tune — the song length, the forced loop, the baked spectrometer
  — is off while the export still holds all of them, and the scan does not run
  at all. The Song tab's "Only this tune" (ticked by default for every new
  file) locks the export to the tune chosen there; unticking it keeps every
  tune. Locked, the data block reports one song, which takes the C64's tune
  keys out (`INC/keyboard.asm` reads `NumSongs`), and the measurement,
  the bake and the length all describe that tune. `exportSubtuneIndex()` is
  the one place that says which tune that is

The standalone HVSC song-length scanner that shares this machinery is
documented in [`tools/songlengths/README.md`](../tools/songlengths/README.md).

## Tests

- `scripts/test-loop-prepass.js` steps real tunes from `SID/` on the analyser
  and checks the pre-pass finds HVSC's loop period to the frame.
- `scripts/test-loop-detect.js`, `scripts/test-song-end.js`: which loop period
  `detectLoop` settles on and when `analyzeRows` may call a song ended
  (`loop-detect.js`, `spectrometer-bake.js`), over synthetic bar grids.
- `scripts/test-vu-visibility.js`: the "these bars will be empty" warning does
  not fire on ordinary tunes (real 6510 over `SID/`).
- `scripts/test-analyser-edge-cases.js`: the header rules above, on tunes built
  in the test (`scripts/lib/psid-asm.js`).
- `scripts/test-shadow-detect.js`: the shadow scan reaches late store sites,
  waits out a long init and drives play-address-0 tunes; the VU warning's audio
  check runs init; a multispeed tune's lead-in is measured in frames, not play
  calls; music running past `$FFFF` does not wrap into zero page; a play call
  over the cycle budget ends the VU scan.
- `scripts/test-range-fit.js`, `scripts/test-bake-cache.js`,
  `scripts/test-baked-decoder.js`, `scripts/test-shadow-replay.js`: the bar-data
  methods (see `BAR_HEIGHT_METHODS.md`).
