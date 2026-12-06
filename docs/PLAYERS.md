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

## Mirror bars with fire

`RaistlinMirrorBarsFire` is RaistlinMirrorBars with four additions: flames
above and below the bars, the artist in the top border, the song name in
large text over the fire, and the clock in the bottom border. It
ships in all three bar-data methods.

It is parked: `visualizer-registry.js` marks it `parked`, so the site builds
and carries it but offers no card for it. Open the site with `?parked` in the
address to use it.

**Screen.** One screen buffer of 24 char rows, 12 above the centre line and 12
below. A bar is at most 9 rows tall, so each half keeps 3 rows that only flames
reach. `$d011` YSCROLL is 7, which centres the 24 rows in the window. Colour RAM
is written once at start-up from `fireRowColors` in the data block, one colour
per row, bright at the centre and dark at the outer edge. The block has all 24
rows, so the lower half can have other colours than the upper one. Nothing writes colour
RAM after that: a flame changes shade by rising into the next row.

**Colour blends.** The screen is in extended colour mode, where the top two
bits of a screen code pick one of four background colours for the cell. That
lets a cell dither between two fire colours and not only against black.
Counting rows from the centre line, the fade's six colours c0-c5 sit on rows
0, 1, 2-3, 4-6, 7 and 8-11 (`generateLineGradientFire()` in
`public/color-palettes-data.js` lays them out), and c1, c2 and c4 go in
`$d022`-`$d024`. A cell a bar fills is solid on odd rows and a
dither between two neighbouring colours on even rows (`barCell()`), so a bar
runs from c0 at the centre line to c5 at its top without a hard edge and the
brightest colour only shows as a dither on the centre row. Flames and bar tips
use background 0, the screen colour. The mode leaves 64 chars: 32 flame chars,
the bar chars, and nothing above code 52.

Colour RAM is written once per row, except on the centre row. A bar too short
to fill that row's cell would be a block of c0 on black, so `RenderBars` also
writes the cell's ink from `centreInk`: c1 under a bar that ends in the cell,
c0 under one that fills it. A short bar then ends in the colour the taller bars
beside it blend into, and c0 only ever shows over c1.

**Two fades.** The Lower Half option gives the lower half a fade of its own
(`colorFadeSplit`, `colorFadeLower`; the exporter then fills the lower 12 rows
of `fireRowColors` from it). Colour RAM and `centreInk` / `centreInkLower` are
per half already. The three background colours are per frame, so they change
at the centre line: `TopBorderHandler` writes the upper half's
(`SetUpperBackgrounds`) and `CentreSplitHandler` the lower half's, every
frame, whether or not the fades differ. Only `$d022` is in use on both sides of
the centre line. The blend char is all ink on its two pixel rows nearest that
line, so for four raster lines no cell shows `$d022`, and the write needs no
cycle timing: the event is armed two lines early and waits for
`CENTRE_SPLIT_LINE`. `$d023` and `$d024` are next used several char rows
further down.

**Borders.** `MusicFrameHandler` (raster line 248) clears RSEL so the bottom
border never starts, and moves the eight sprites to the clock band.
`TopBorderHandler` (line 4) sets RSEL again, moves the sprites to the artist
band and redraws the clock when it has changed. With extended colour mode on, the
VIC fills the opened border from byte `$39ff` of the bank, the last row of
char 63, which the charset keeps zero. Both border bands are eight unexpanded
hires sprites side by side, 192 pixels wide, starting at sprite X 88.

**Song name.** `TitleBandHandler` (line 100) turns seven of the sprites into
the title band: hires, expanded both ways, side by side across the screen at
Y 129, so that they straddle the centre line. A font pixel is 2x2 screen pixels
and a line holds 20 glyphs. `DrawTitleSprites` draws the name once at start-up:
on one line when it fits, otherwise on two, broken at the last space that fits
the first line (`WrapTitle`), each line centred to the half glyph. The text has
one colour and no outline, so it has to be a colour the fire does not use; the
default is dark grey (the Title Colour option, `titleColor` in the data
block). `SetClockSprites` puts the sprites' X positions and size back for the
border bands.

**Border text.** Each border band holds one line of 24 columns of the 1x1
font, on the first 8 rows of its sprites: the artist above the screen (sprite
Y 38) and the `MM:SS` clock below it (Y 254), both the same distance from the
fire, both in the Text Colour. Each is centred on the screen to the half
column. A line with an odd number of columns to spare is drawn half a column
left of centre in its sprites and its band stands 4 pixels further right:
`CentreArtist` works that out for the artist at start-up and adds it to
`nameX`, the X positions `SetNameSprites` writes; for the clock it is a
constant (`CLOCK_X`). An artist longer than 24 characters is cut off.

The clock comes from `INC/timer.asm` built with `TIMER_EXTERNAL_DRAW`:
`DrawTimer` fills `timerChars` and jumps to the player's `TimerPlot`, which
only raises a flag. The redraw itself happens in `TopBorderHandler`, while the
beam is far from the clock band. The song length is not shown.

**Fire.** `heat` holds one value (0-63) per cell of the upper half. A fire step
works on one column. It first writes the seed heat into the cells the bar
covers: `seedTable` by bar height, so a taller bar burns higher, less a random
amount, and 0 for a silent bar. It then walks the cells above the bar, from the
highest one the column's flames have reached (`flameTop`) down to the bar tip.
Each cell takes the weighted mean of the three cells under it (1:2:1), cooled
through `coolTable`, and the matching flame char from `flameCharTable` is
written for the cell and, with `ora`, for its mirror image in the lower half.
Columns are visited in a scattered order (`fireOrder`), so the fire does not
sweep across the screen.

**Wind.** The unrolled fire rows exist three times (`fireRows` macro): the
1:2:1 copy, and two that take a cell from the cell under it and the one to that
cell's left or right (1:3), which moves the heat three quarters of a column
sideways per row. `UpdateWind` runs once a frame and sums two sines of
different periods (`WIND_SPEED_A`, `WIND_SPEED_B`). The sign of the sum picks
the side for that frame, and its size is the chance that a fire step uses the
leaning copy, up to `WIND_STRENGTH` where both sines peak together. Mixing the
copies step by step gives a lean anywhere between none and the full shift, and
the flames sway slowly from side to side without repeating for a long time.

**Budget.** Bars are drawn before flames. `RenderBars` skips a column whose
height did not change and redraws only the tip row when the tip stays in the
same row. The main loop then runs `FIRE_COLUMNS_MINIMUM` fire steps, and up to
`FIRE_COLUMNS_PER_FRAME` in the time left before the next frame. A multi-speed
tune with realtime analysis leaves the least time, so its fire moves slowest;
shadow and FFT exports reach the cap.

**Charset.** The flame set is 16 densities at `FLAME_CHAR`, with the same 16
upside down 16 codes later, so `ora #$10` turns a flame char into its mirror.
The bar chars are part of the player, not a selectable bar style: a bar is the
full width of its column, and its tip char carries flame dither in the pixel
rows above the bar, so bars and flames read as one shape. That dither starts
at `TIP_FLAME_LEVEL` over the bar and loses `TIP_FLAME_FADE` with each pixel
row, so it has thinned out by the cell's edge. The injected 1x1
font sits above the 64 chars the screen can show, at `FONT_ADDRESS`, and is
only read by the CPU.

**FFT heights.** The baked FFT data keeps every band that carries signal near
full height, which fills the screen and leaves the flames no room. The FFT
variant passes each height through `fftHeightCurve` (`FFT_HEIGHT_SCALE`,
`FFT_HEIGHT_GAMMA`) before drawing.

**Live heights.** Realtime and shadow analysis light one bar per voice plus two
octave ghosts, which on its own gives a few thin spikes with nothing between
them. Those variants skip `ApplySmoothing` and run `SpreadBars` in its place,
at about the same cost: one pass left to right and one back, each bar taking
the larger of its own height and `LIVE_SPREAD` times the height the bar before
it passed on. A voice becomes a peak with a slope on each side, and slopes from
neighbouring voices join into one body. `LIVE_HEIGHT_SCALE` then lowers the
result so the flames keep the top rows. Both are tables (`spreadTable`,
`liveHeightScale`), and the drawn heights of every variant end up in
`shownHeights`, which is what `RenderBars` and `FireStep` read.

`scripts/fire-check.js` runs an export in VICE and measures the borders, the
three sprite bands, the mirror and the flames. See
[`TESTING.md`](TESTING.md#raster-splits-vice).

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
covered by two scripts that export a real `.prg` and run it in VICE, and the
fire player's open borders by a third. See
[`TESTING.md`](TESTING.md#raster-splits-vice).
