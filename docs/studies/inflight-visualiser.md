# Study: the "Inflight entertainment" spectrum bars against ours

The release `Inflight_entertainment_on_the_trip_to_elsewhere.prg` (2026, 11,531
bytes, self-extracting) has a 40-bar spectrum at the bottom of the screen. This
page says how it works and how it compares with the RaistlinBars family
(`SIDPlayers/INC/spectrometer.asm`, ADSR build, which is what ships).

## How this was read

- The PRG was unpacked by running its decruncher in a 6510 core
  (`scripts/prg-study/unpack.py`; entry `$0845`) and disassembled.
- The visualiser was then run frame by frame in the same core, with the tune's
  own player, for 10,500 frames (3.5 minutes): `inflight-frames.py` records the
  bars, per-voice levels, envelope state, colours and SID registers.
- There is no VIC-II in that core. Everything about the screen (the raster
  split, the charsets, the picture below) is read from code and memory, not
  measured in VICE. The picture is a reconstruction; its palette and its use of
  colour RAM are assumptions.

![Simulated frames, drawn with the PRG's own charsets](inflight-bars.png)

Frame 1729 is the white flash, 1732 the flash fading, 1740 the new colour
theme.

## What it does, stage by stage

### 1. It reads the tune's player, not the SID

The visualiser is written for one music player. A table at `$C000` and a block
at `$C250` hold about 30 addresses inside the player at `$1000`, which the
init code patches into the visualiser (`$E27F`-`$E2DE`, `$FA48`-`$FAB1`):
the player's per-voice waveform and gate shadows, its current-note, transpose
and pitch-offset variables, its instrument AD/SR table, the orderlist and
pattern pointers, its tick counter (`$1030`) and a sync byte (`$103F`). It
never reads `$D400`-`$D418`.

So it only works for tunes made in that editor. Ours works for any PSID.

### 2. Note-on detection from the pattern data

`$E582` is a pattern parser. Each time the player's tick counter advances, it
decodes the current row of every channel from the tune's own orderlist and
patterns (durations `$C0+`, notes `$60`-`$BF` plus transpose, instrument and
command bytes `$40`-`$5F`, gate-off/tie `$21`/`$22`) and sets a per-channel
"note started this row" flag (`$EDA3`, 16-row ring). A flag starts the voice's
envelope from zero, with a 2-frame lockout (`$ED61`).

This catches re-struck notes that never drop the gate between samples. Ours
restarts the attack only on a gate rising edge seen in the register mirror, so
a retrigger inside one sample is missed.

### 3. ADSR simulation (`$EB0A`)

| | Inflight | Ours (`SPECTROMETER_ADSR`) |
|---|---|---|
| Where AD/SR come from | the instrument table in the tune data, looked up once per note-on | `$D405`/`$D406` every frame |
| Gate | the player's gate variable | `$D404` bit 0, with TEST and empty waveform treated as off |
| Attack | linear, 255 × 20 / datasheet ms per frame (A=0-2 in one frame) | linear, same datasheet times |
| Decay, release | linear, datasheet decay/release times (6 ms to 24 s) | linear, compressed times: `REL_DIV` 1.05 to 70 frames plus a constant, so R=15 takes about 1.4 s |
| Sustain | nibble × `$11`, so S=0 decays to nothing | `sustainToHeight`: floor of 1/6 of full height at S=0 |
| Master volume | yes: level = envelope × `$D418` volume via a 32×16 table (`$F600`), so volume fades show | no |
| SID-count scaling | three curves (`$FDD7`) map level to 0-15 for one, two or three SIDs | no |

Neither models the SID's exponential decay segments.

### 4. Frequency to bar (`$FC39`)

It rebuilds the 16-bit frequency from the player's state: note number into a
PAL frequency table, plus two 16-bit offsets from player variables (detune and
slide). Whether that always equals what reaches `$D400`/`$D401` was not checked.
It then normalises the value (shift left until bit 15 is set, up to 7 shifts),
and looks up octave × 32 + the next 5 mantissa bits in a 256-byte table
(`$BDB0`).

| | Inflight | Ours |
|---|---|---|
| Range | `$0200`-`$FFFF`, 30 Hz to 3.85 kHz, 7 octaves | `$0100`-`$FFFF`, 15 Hz to 3.85 kHz, 8 octaves |
| Bar width | about 5.7 bars per octave (2.1 semitones) | 5 bars per octave (2.4 semitones) |
| Below range | clamps into bar 0 | clamps into bar 0 |

### 5. Spreading a voice over the bars (`$FAFB`)

This is the part that does more than ours.

Each voice adds a 20-bar kernel into a 60-byte accumulator, scaled by its
level through a 16×16 multiply table (`$BEB0`, saturating at 255). The kernel
has the fundamental spread over five bars (2, 7, 15, 7, 2 out of 15) and then
harmonics at their log positions (+5.7 bars an octave, +9 the 3rd, +11.4 the
4th...). There are seven kernels, chosen per frame by waveform:

| Waveform | Kernel |
|---|---|
| triangle, and triangle combined with saw or pulse | fundamental, weak odd harmonics |
| sawtooth, and saw+pulse | all harmonics, slowly falling |
| pulse | one of five, picked by the pulse width's high nibble: a square (nibble 6-9) has strong odd harmonics and almost no 2nd; the narrowest pulses have a weaker fundamental and flatter harmonics |
| noise | flat level 6 across all 20 bars |
| TEST bit set | nothing |

Ours claims one bar per voice, adds octave ghosts at half and quarter level
(the same for every waveform, and in the wrong places for odd harmonics), and
then blurs neighbours in `ApplySmoothing` (32% of ±1, 12% of ±2). We read the
waveform only to colour bars, and pulse width not at all.

The waveform it reads is the player's instrument waveform variable, not the
live wavetable output. Over the 3.5 minutes simulated, `$D404` held noise
(`$81`) on 371 voice-frames and TEST (`$09`) on 369; the visualiser saw
neither, only triangle and pulse. So in this tune the noise kernel never
fires, and noise-led drums show as their tonal body.

### 6. Bar motion (`$FB7F`)

- Target = accumulator clamped to 48.
- Rise: instant, the same frame.
- Fall: 1 pixel per frame, linear, so a full bar empties in 48 frames.
- No peak hold, no smoothing between bars.

Ours eases up (half the gap + 1 per frame), eases down capped at height/8 + 1
(an exponential-looking tail), and smooths neighbours. Its instant rise is
what makes note starts hit hard; ours reaches three quarters of a full bar in two frames and the top in about six.

### 7. Drawing

- One 40-byte screen row (`$FA08`, screen at `$F800`) is shown as six character
  rows. A raster IRQ chain (`$BAB5`) writes `$D011` and a different `$D018` on
  each row (`$E4`, `$E6`, `$E8`, `$EA`, `$EC`, `$EE`: charsets at `$D000`,
  `$D800`, `$E000`, `$E800`, `$F000`, `$F800`). The memory after `$FA08` is
  code, so only that one row exists. How the VIC is made to repeat the row was
  not confirmed without an emulator.
- Each height 0-48 maps to one character code (`$FE58`), and each of the six
  charsets holds that row's slice of the bar. Updating a bar is one screen
  byte, written only when the height changes: at most 40 writes a frame.
- 48 pixel-exact heights. Ours is 111 high (14 rows) plus the reflection.
- Multicolour characters, bars a full 8 pixels wide with no gap. The colour
  gradient up the bar and the dithered steps between colours (`$55`, `$66`,
  `$99`, `$AA`, `$DD`, `$F7` mixes) are drawn into the charsets, so they cost
  nothing at run time. The colours are only `$D022`, `$D023` and one colour-RAM
  colour for the whole row: no per-bar or per-height colouring.

### 8. The flash

The flash is a sync command written by the composer, not beat detection. The
player stores a value in `$103F` when it plays a particular pattern command
(`$18C3`: `lda $1C61,y : sta $103F`); the visualiser polls and clears it
(`$FA30`). On a sync, a coroutine (`$EBCB`) sets `$D022`/`$D023` to white and
fades through five steps of three frames into the next colour theme (the
theme counter `$E6CA` wraps at 17; tables `$F2D0`-`$F520`). With no sync it changes theme every 1,500 frames.

In this tune the sync first arrives at frame 1728 and then every 192 frames.
The first theme change, at frame 1521, is the 1,500-frame fallback.

### 9. Cost

Measured in the core (CPU cycles only, no badlines, so real time is higher):
the analysis call `$E52C` (pattern parse, envelopes, spectrum, clock text)
averaged 9,300 cycles a frame and peaked at 14,100. Ours was not measured for
this page.

## Summary

Where it does better:

- Waveform-dependent harmonic spread, including pulse width. This is the main
  reason its spectrum looks like an analyser rather than one bar per voice.
- Master volume scales the bars.
- Note-on from the pattern data catches retriggers that hold the gate.
- Instant rise gives sharper transients.
- Dither and gradient live in the charsets, and a bar update is one byte.

Where ours does more:

- Works on any SID; it needs no knowledge of the player, and has shadow and
  baked-FFT builds besides.
- Reads live registers, so wavetable noise drums count.
- Taller bars (111 vs 48), eased motion, neighbour smoothing, reflection,
  styles and four colour modes including per-voice waveform colour.
- One more octave at the bass end.

The flash comes from data the composer put in the tune, which a SID file
does not carry in any standard form.

## Candidates to borrow

1 and 2 are prototyped in the RaistlinBars family (`SPECTROMETER_HARMONICS`,
`SPECTROMETER_VOLUME`; see `SIDPlayers/BAR_HEIGHT_METHODS.md`). The players
keep 2 and leave 1 off for its cost. 3 and 4 are not done.

1. Per-waveform harmonic kernels in place of the octave ghosts, chosen from
   `$D404` (and pulse width from `$D402`/`$D403`) in the register mirror.
2. Scale claims by the `$D418` volume nibble.
3. An option for instant rise on a note start, keeping our eased fall.
4. A beat flash driven by the drum detection the Piano player already does
   (noise onset, falling-pitch kick; see `docs/PLAYERS.md`), since SIDs carry
   no sync byte.

## Re-running

```bash
python3 scripts/prg-study/unpack.py in.prg mem.bin
python3 scripts/prg-study/dis.py mem.bin e000 f000
python3 scripts/prg-study/inflight-frames.py mem.bin frames.json 3000
python3 scripts/prg-study/inflight-render.py mem.bin frames.json out.png 1729,1740
```

They need `sim6510.py` from the c64knowledgebase repository's optimize-6510
plugin: set `SIM6510_DIR`, or keep that repository checked out next to this
one. `unpack.py` and `dis.py` work on any PRG with a BASIC SYS stub; the other
two use addresses specific to this release.
