# C64 players

The visualisers that run on the C64. How to write a relocatable one is in
[`SIDPlayers/CODE_ONLY_GUIDE.md`](../SIDPlayers/CODE_ONLY_GUIDE.md); the three
ways a bar visualiser gets its bar heights are in
[`SIDPlayers/BAR_HEIGHT_METHODS.md`](../SIDPlayers/BAR_HEIGHT_METHODS.md). The
exporter side is in [`EXPORT.md`](EXPORT.md).

KickAss assembly source for each visualizer type:
- Main file (e.g., `RaistlinBars.asm`)
- Shared includes in `INC/` (lowercase filenames): common.asm, multicallirq.asm, spectrometer.asm, musicplayback.asm, keyboard.asm, stablerastersetup.asm, barstyles.asm
- Binary data: FreqTable.bin, SoundbarSine.bin, character sets
- Compiled by `0-build.bat` using KickAss.jar. `scripts/build-players.sh` runs
  the same player builds on Linux/macOS; `--check` builds to a temp directory and
  diffs against the committed artifacts instead of overwriting them.

Two routines are contracts between the C64 side and the exporter, where a layout
change is easy to get wrong and impossible to eyeball. Both are pinned by tests
that run the real assembled code in the 6510 emulator (`npm test`):
`scripts/test-baked-decoder.js` (baked FFT stream) and
`scripts/test-shadow-replay.js` (shadow-register replay order). See
`SIDPlayers/BAR_HEIGHT_METHODS.md`.

The 6510 emulator those tests use is described in [`CPU_CORES.md`](CPU_CORES.md).

All players share the multi-call IRQ scheduler in `INC/multicallirq.asm`:
music call 0 is raster-driven once per frame at the player's
`MUSIC_SYNC_LINE`; calls 1..N-1 (N = NumCallsPerFrame, up to 8) are CIA1
Timer B driven at FRAME_CYCLES/N so multi-speed tunes play evenly spaced
regardless of the display. Display splits (logo/effect boundaries, border
tricks) are short "urgent" raster IRQs that may briefly interrupt a music
call, flip VIC registers and return - so every visualizer, with or without
a logo, supports multi-speed tunes. Each player defines `MusicFrameHandler`
(frame-call raster event), `MusicCall_Frame`/`MusicCall_Other` (play call
hooks) and `FrameCall` (once-per-frame display work), which keeps all
players structurally alike and is the first step toward mix-and-match
visualizer features.

A music call that has finished playing leaves its IRQ unmasked, so a split
that comes due during the exit is not held up. Two flags keep music from
nesting into music: `TimerCallActive` is set while a CIA call is in progress,
and a frame call that lands inside one (through an urgent split's `cli`) is
held in `FrameCallPending` and made as that call leaves, so SIDPlay is never
re-entered.

The four Raistlin bar players draw their bars into the hidden one of two
screens and then flip `currentScreenBuffer`. The VIC is handed the new
buffer (`$d018`, and the operand the ECM split or logo split loads) only while
the beam is between the spectrum's bottom and its top: by `BarColourHandler`
(RaistlinBars, RaistlinMirrorBars) or `MusicFrameHandler` (the logo players)
each frame, or by `HandOverBuffer` from the main loop straight after the flip
when the beam is already there. `shownBuffer` records the hand-over, and the
main loop does not start a redraw until it matches `currentScreenBuffer`;
before it waited, a redraw that ended after the frame's hand-over drew the
next one into the buffer still on screen, and the bars broke up under the
beam. `scripts/buffer-race-check.js` stops on every redraw in VICE and fails if
it draws into the buffer the VIC is handed.

The four Raistlin bar players sweep colour RAM from a raster event,
`BarColourSweep`, on the first line below the spectrum (`BAR_COLOUR_LINE`),
before the frame music call at `MUSIC_SYNC_LINE`. RaistlinBarsWithLogo runs it
from the tail of `CurtainArmIRQ`. Colour RAM is shared by the two screen
buffers, so a colour write while the beam is in the bars tears that column. A
bar is written only while the beam is outside the spectrum: from
`BAR_COLOUR_LINE` round the frame to `COLOUR_STOP_LINE`, a few lines above the
spectrum (above the logo split in the logo players). Each bar's check and
writes run masked, so a nested IRQ can't push them onto the bars. A sweep that
meets the beam stops and resumes at that bar next frame. If the event lands
inside a CIA music call it retries `COLOUR_RETRY_LINES` later, and when the
frame call is too close it leaves the sweep to the main loop
(`colourSweepPending`). A sweep still running underneath (held up by a long
frame call) is not nested again (`colourSweepBusy`).
`scripts/bar-colour-timing.js` measures where the colour writes land;
`scripts/frame-profile.js` reports the line each routine ends on.

All four Raistlin bar players draw the two dynamic colour modes (0 Height,
3 Voice Waveform) in extended colour mode and never write colour RAM for them. Their bar chars
are copied inverted into a second charset (`ECM_CHARSET_BANK`, chars 32 up), so
a bar's pixels are 0-bits and take the background register its char code
selects (bits 6-7: `$d021`-`$d024`); colour RAM under the spectrum holds the
screen background, which the 1-bits show. The bar colour is part of the char
code, so it is double-buffered with the bars. `EcmOnHandler` turns ECM on and
loads the four colours two rows above the spectrum (`ECM_ON_LINE`);
`BarColourHandler` turns it off below. Waveform mode gives each waveform family
one register. `UpdateWaveColours` (once a frame, from `FrameCall`, placed at
the end of the code so it moves no table) sets each family's register to the
family's ramp colour at a level that follows the height of its newest note's
bar, so the colours move with the music. The level climbs one step every
`WAVE_RISE_FRAMES` frames (2 in the tall players, 4 in the mirror players,
whose shorter bars reach the top sooner) and falls one a frame, so a fast run
of short notes does not flash the family to the top of its ramp (white in the
default ramps). The analysis (`SPECTROMETER_NEWEST_NOTE`) records that bar in
`newestBar` by family 0-3: the bar of the voice whose gate opened last, or
without the envelope the family's last claim ($ff until the family's first
note, which holds it at level 0). A bar at height zero still shows its base
char, so it is drawn in the register of the dimmest family (`zeroWaveTag`),
which `UpdateWaveColours` holds at that family's darkest ramp colour; without
that, a bar that fell to zero kept the colour of whatever its family played
next. The dimmest family moves only to a strictly lower level, and the
families it moved from stay dark for `ZERO_HOLD_FLIPS` buffer flips, until
both buffers have redrawn their zero bars. Each register is stored once a
frame with its final colour, since the split IRQ can arrive while the routine
runs. The player keeps this state in its data block at $A8-$BA, which the
exporter leaves alone. The logo players also copy register 0 into
`splitD021`, which their split loads into `$d021`.
Height mode uses the height table's
colours when it has four or fewer, otherwise four equal height bands, each in
the colour at its middle. Modes 1 and 2 are static and still use colour RAM.
`RenderBarsTo` draws a changed bar through one of four unrolled chains, one
per selector, each reading a copy of the char map with that selector already
applied (`barCharMapSel*`), so a row costs one load and one store (two in
RaistlinMirrorBars, one per half). In RaistlinMirrorBars ECM goes off in the
first blank row under the spectrum, above the timer, whose colour RAM stays as
it was. RaistlinMirrorBarsWithLogo keeps its ECM chars in the lower half of the
VIC bank (+$0900; the upper half is logo, screens and font), declared to the
exporter as `extraGraphics`. Its logo split (`SpectrometerDisplayIRQ`) turns
ECM on with the char-mode switch and loads `$d022`-`$d024` in the blank row
above the spectrum; `EcmOffHandler` turns it off in the blank row below, above
the title. RaistlinBarsWithLogo does the same (chars at +$0900-$09EF), but
its spectrum has no blank row below: the reflection's last line (234) runs
into the title row (235, a badline). Its `EcmOffHandler` is armed two lines
early, polls for line 234, waits `ECM_OFF_DELAY_NOPS` and makes its three
writes between that line's last pixel and the title row's first fetch;
`scripts/seam-latency.js --watch=ecmoff` measures where they land. The ECM
setting skips the colour sweep at the tail of `CurtainArmIRQ`.
`scripts/bar-screen-check.js` compares both screen buffers in VICE
with what a full redraw would draw. The colour sweep above is not reached in
these players.

## Piano

`SIDPlayers/Piano/Piano.asm`: the RaistlinBarsWithLogo logo split (10 art rows
and a clear row, sprite curtain), then in the 1x2 font the song name and under
it the clock (`INC/timer.asm`, centred, with "/MM:SS" when the length is
known), then a drum bar, a 40-white-key keyboard six rows tall with black keys
the top four (68 keys from a C to the G five octaves and a fifth above), and a
filter bar. It reads the SID through the same register mirror as the bar
players, so it ships two builds: realtime (second play call under
save/restore) and `SPECTROMETER_SHADOW`. No baked variant: an FFT cannot tell
which key a voice is on.

The exporter fits two things per tune (`public/piano-range.js`, via
`processPianoRange` in `prg-builder.js`). It steps the tune on the analyser
and counts what the player would show. The keyboard starts on the C (C1, C2,
C0 or C3, in that order of preference on a tie) that leaves the most strikes
unfolded; it writes the note + 1 to data block `$74`, 0 meaning C1. The drum
bar's low/mid/high split is two noise-frequency high bytes (`$75`/`$76`, 0
meaning `$40`/`$A0`), cut at the two widest gaps between the tune's drum
pitches: tunes pitch their noise anywhere from `$05` to `$FF`.

- Per voice, `AnalyzeSIDRegisters` turns the frequency into a note by binary
  search of a PAL semitone-boundary table and folds it by octaves onto the
  keyboard. Noise is a drum, with a zone from its frequency; the test bit, an
  empty waveform and a zero frequency are silent. It also reads SID 1's filter:
  the cutoff high byte sets the filter bar's width when a voice is routed
  through the filter, coloured by the lowest such voice's waveform. Each
  voice's waveform bits also give its colour: triangle blue, sawtooth red,
  pulse green, two or three together purple. The waveform is the closest the
  SID has to an instrument, so the same sound keeps its colour on any voice.
- `UpdatePiano` decides what is a key press. Each voice is idle, watching the
  start of a note, playing a note, or playing a drum.
  - A start: a gate rising, sounding again after a silent sample (a hard
    restart), noise starting, or during a note a different pitch with the gate
    off. The last is for multispeed tunes whose gate opens and closes between
    two of the player's once-a-frame samples (Moonlight Sonata by Thanos B.
    gates for one of its two calls a frame).
  - The start is watched before anything lights, because a note's first
    samples are often not its note: Bitgang (Magnar Harestad) opens every note
    with a frame of noise, GP All Stars' lead with noise and an octave drop,
    and GP All Stars' kicks are a pitch falling fast with no noise at all.
    Noise for a second sample, or noise then silence, is a snare or hi-hat;
    a pitch falling two semitones or more twice running is a kick or tom.
    Either lights the drum bar (its zone from the noise pitch, a kick in the
    low zone), and the pitch after it is ignored until the next start. A pitch
    that holds for a sample is a note, and so is anything still undecided
    after three samples with no noise. A plain note lights one frame after it
    starts, which in the realtime build (its analysis runs a play call ahead
    of the sound) lands it in step. A new note's voice lets go of its other
    keys, fading over 10 frames: one voice is one finger.
  - During a note, a jump of three semitones or more under a held gate is a
    chord tone (an arpeggio). It lights beside the others, which stay lit
    while the gate is held; a revisited key is refreshed without flashing
    again. Smaller steps are a slide or vibrato: not shown, the key stays on
    the note being shown (and keeps its sustain), unless the pitch then rests
    on one note for three samples, a legato note.
- Per key there is a level: a strike sets it full; while the gate is held,
  sustain sets a floor and the decay nibble the fall, after it the release
  nibble (both held to 8..40 frames). On a white key the level picks one of
  four shades of the waveform colour the note was struck with, after two
  frames of its strong colour as a strike flash. A black key takes the darker
  version of the same colour (a pulse note: light green on a white key, green
  on a black one), flashing the white keys' shade first. The drum bar's zones
  have colours of their own (low red, mid orange, high cyan).
- The filter bar grows out from the middle of the screen both ways, a pixel at
  a time (full, partial and empty characters). Its half-width eases towards
  the cutoff's, half the way a frame growing and a quarter shrinking,
  so a cutoff that jumps about frame to frame moves it smoothly; a new colour
  holds for at least 12 frames, because tunes swap which voice and waveform go
  through the filter every frame or two.
- White keys are lit in colour RAM. The black keys are cut-outs in the white-key
  characters, so a lit black key is a 6px Y-expanded sprite (up to eight at
  once); the split IRQ turns the curtain sprites into these once the curtain
  has passed, and `MusicFrameHandler` turns them back in the bottom border.
  The drum bar is characters whose colour RAM is the background when unlit;
  the filter bar's colour RAM holds its colour and its characters its width.
- Nothing in `UpdatePiano` writes to the screen. It runs after the frame's
  music (two play calls in the realtime build, more nesting into it on a
  multispeed tune), and writing colour RAM there tore the keyboard: measured
  in VICE, the old writes landed anywhere from line 49 to 183, the drum bar
  starting at 187, and the split's copy of the black-key sprites at line 136
  could catch them half-updated. It now queues changed white keys, the drum
  zones' and filter bar's colours, the filter bar's characters and the
  black-key sprites; `ApplyPiano`, from the split IRQ once the curtain has
  passed (line 139), writes them in the order the beam will draw them, and
  only when `UpdatePiano` has finished (`pianoReady`) - a frame that is not
  ready keeps the last picture rather than show half of one. The writes now
  land on lines 140-153. `UpdatePiano` also works only on the keys that are
  lit or fading (`activeKeys`), not all 68: 1,900 cycles on average, 4,100 at
  most, against 6,700 and 10,400 before.

`scripts/test-piano.js` (in `npm test`) runs these routines in the 6510
emulator; `scripts/piano-lit-count.js` reports how many keys a tune keeps lit.

## Rules that bite

- `INC/common.asm` holds the **data-block layout**, a contract with
  `prg-builder.js` `generateDataBlock()`: change one, change both.
- Each bar visualiser is compiled once per bar-data method (`<none>` /
  `SPECTROMETER_SHADOW` / `SPECTROMETER_BAKED`). Touching shared `INC/` code
  changes up to three shipped blobs per player; `scripts/build-players.sh
  --check` says which.
- Exports are relocated, so a player's *code* size is not capped by the bank
  layout; only its VIC graphics must fit a 16 KB bank.
- Timing is PAL-only, and `SetupStableRaster` writes the PAL `$DC06` latch
  unconditionally.

## Raster splits

Nothing in `npm test` sees a VIC-II, so the logo players' raster splits are
covered by two scripts that export a real `.prg` and run it in VICE. See
[`TESTING.md`](TESTING.md#raster-splits-vice).
