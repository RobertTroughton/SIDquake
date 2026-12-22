// =============================================================================
//                               RAISTLIN BARS
//                   Advanced SID Music Spectrum Visualizer
// =============================================================================

//; Memory Map

//; On Load
//; VICBANK + $3800-$3FFF : CharSet

//; Real-time
//; VICBANK + $3000-$33FF : Screen 0
//; VICBANK + $3400-$37FF : Screen 1
//; VICBANK + $3800-$3FFF : CharSet

.var LOAD_ADDRESS                   = cmdLineVars.get("loadAddress").asNumber()
.var CODE_ADDRESS                   = cmdLineVars.get("sysAddress").asNumber()
.var DATA_ADDRESS                   = cmdLineVars.get("dataAddress").asNumber()

//; =============================================================================
//; CONFIGURATION CONSTANTS (needed before data block)
//; =============================================================================

.const NUM_FREQUENCY_BARS				= 40

.const TOP_SPECTRUM_HEIGHT				= 11
.const BOTTOM_SPECTRUM_HEIGHT			= 3

//; =============================================================================
//; DATA BLOCK
//; =============================================================================

* = DATA_ADDRESS "Data Block"
    .fill $0D, $00                      // Reserved bytes 0-12
borderColor:
    .byte $00                           // Byte 13 ($0D): Border color
backgroundColor:
    .byte $00                           // Byte 14 ($0E): Background color
    .fill $4C - $0F, $00                // Reserved bytes 15..$4B
bakedLoopEndMin:
    .byte $00                           // $4C: loop-end (= shown length) MM - live timer wraps here
bakedLoopEndSec:
    .byte $00                           // $4D: loop-end SS
bakedLoopEndFrameRem:
    .byte $00                           // $4E: loop-end intra-second frame
bakedLoopFrameRem:
    .byte $00                           // Byte 79 ($4F): loop-point intra-second frame (0..fps-1)
    //; Baked FFT spectrometer config (patched at export; zero = disabled/live):
bakedCodebookPtr:
    .word $0000                         // $50/$51: VQ codebook base address
bakedIndexStart:
    .word $0000                         // $52/$53: index-stream base address
bakedNumKeyframes:
    .word $0000                         // $54/$55: number of keyframes
bakedLoopStart:
    .word $0000                         // $56/$57: keyframe to loop back to at end
bakedNumSegments:
    .byte $00                           // $58: split-VQ segment count (1,2,4,5)
bakedSegWidth:
    .byte $00                           // $59: bars per segment (40 / segments)
bakedFrameDivisor:
    .byte $00                           // $5A: frames per keyframe (1/2/3=50/25/16.66Hz); patched at export
bakedLoopMin:
    .byte $00                           // $5B: loop-point time MM - timer resets here on wrap
bakedLoopSec:
    .byte $00                           // $5C: loop-point time SS
bakedLenMin:
    .byte $00                           // $5D: song length MM (only meaningful when known)
bakedLenSec:
    .byte $00                           // $5E: song length SS
bakedHasLength:
    .byte $00                           // $5F: 1 when a detected loop gives a real length
colorEffectMode:
    .byte $00                           // Byte 96 ($60): Color effect mode (0=Height, 1=LineGradient, 2=RainbowColumns, 3=Waveform)
lineGradientColors:
    .fill TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT, $0b  // From byte 97 ($61): Line gradient colors, one per row
    .fill DATA_ADDRESS + $72 - *, $0b   // (room for up to 17 rows: the fields below stay put)
songNameColor:
    .byte $01                           // $72: Song name text color (default: white)
artistNameColor:
    .byte $0f                           // $73: Artist name text color (default: light grey)
    .fill DATA_ADDRESS + $75 - *, $00
bakedLastKfFrames:
    .byte $00                           // $75: frames the baked stream's last keyframe lasts (0 = bakedFrameDivisor)
    .fill DATA_ADDRESS + $80 - *, $00   // Pad to data-block offset $80
barGradientColors:                      // $80-$A7: per-bar colours (colorEffectMode 2, injected at export)
    .fill NUM_FREQUENCY_BARS, $00
newestBar:                              // $A8-$AB: runtime, see INC/spectrometer.asm; $ff = no note yet
    .fill 4, $ff
newestVoice:                            // $AC-$AF: runtime, see INC/spectrometer.asm
    .fill 4, $00
familyLevel:                            // $B0-$B3: runtime, UpdateWaveColours
    .fill 4, $00
waveRiseNow:                            // $B4: runtime, UpdateWaveColours
    .byte $00
zeroFamily:                             // $B5: runtime, UpdateWaveColours
    .byte $00
zeroWaveTag:                            // $B6: runtime, UpdateWaveColours
    .byte $00
zeroHoldMask:                           // $B7: runtime, UpdateWaveColours
    .byte $00
zeroHold:                               // $B8: runtime, UpdateWaveColours
    .byte $00
zeroSeenBuffer:                         // $B9: runtime, UpdateWaveColours
    .byte $00
zeroDarkMask:                           // $BA: runtime, UpdateWaveColours
    .byte $00
    .fill DATA_ADDRESS + $100 - *, $00  // Fill rest of reserved space

* = CODE_ADDRESS "Main Code"

#if !GFX_DONOR
    jmp Initialize
#endif

//; Graphics VIC bank. Decoupled from the code load address: the code blob can be
//; assembled (and relocated) anywhere, while the VIC assets live in their own
//; bank. The classic single-blob build derives it from the load address; a
//; CODE_ONLY build assembles the code apart from the
//; graphics and pins the bank explicitly, which is what lets the code escape the
//; "packed below the bitmap" ceiling.
#if CODE_ONLY
//; The exporter chooses the graphics bank at placement time; the build just needs
//; a concrete value. Accept a :gfxBank= override so the reloc tooling can shift the
//; graphics bank independently of the code page - two cheap diffs give the whole
//; table: a code-page shift -> code refs, a graphics-bank shift -> gfx refs.
.var GFX_BANK = cmdLineVars.containsKey("gfxBank") ? cmdLineVars.get("gfxBank").asNumber() : 1
#else
.var GFX_BANK = floor(LOAD_ADDRESS / $4000)
#endif
.var VIC_BANK						= GFX_BANK
.var VIC_BANK_ADDRESS               = VIC_BANK * $4000

//; =============================================================================
//; EXTERNAL RESOURCES
//; =============================================================================

.var file_charsetData = LoadBinary("CharSet.map")
.var file_waterSpritesData = LoadBinary("WaterSprites.map")

//; =============================================================================
//; CONFIGURATION CONSTANTS (continued)
//; =============================================================================

.const BAR_INCREASE_RATE				= ceil(TOP_SPECTRUM_HEIGHT * 1.3)
.const BAR_DECREASE_RATE				= ceil(TOP_SPECTRUM_HEIGHT * 0.2)

.const SONG_TITLE_LINE					= 0
.const ARTIST_NAME_LINE					= 23
.const SPECTRUM_START_LINE				= 6
.const REFLECTION_SPRITES_YVAL			= 50 + (SPECTRUM_START_LINE + TOP_SPECTRUM_HEIGHT) * 8 + 3

.eval setSeed(55378008)

.const SCREEN0_BANK						= 12 //; +$3000-$33FF
.const SCREEN1_BANK						= 13 //; +$3400-$37FF
.const CHARSET_BANK						= 7 //; +$3800-$3FFF
.const SPRITE_BASE_INDEX				= $b8 //; +$2E00-$2FFF for water sprites

.const SCREEN0_ADDRESS					= VIC_BANK_ADDRESS + (SCREEN0_BANK * $400)
.const SCREEN1_ADDRESS					= VIC_BANK_ADDRESS + (SCREEN1_BANK * $400)
.const CHARSET_ADDRESS					= VIC_BANK_ADDRESS + (CHARSET_BANK * $800)
.const SPRITES_ADDRESS					= VIC_BANK_ADDRESS + (SPRITE_BASE_INDEX * $40)
.const COLOR_TABLE_ADDRESS				= VIC_BANK_ADDRESS + $2D80 //; +$2D80-$2DFF
.const SPRITE_POINTERS_0				= SCREEN0_ADDRESS + $3F8
.const SPRITE_POINTERS_1				= SCREEN1_ADDRESS + $3F8

.const D018_VALUE_0						= (SCREEN0_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_1						= (SCREEN1_BANK * 16) + (CHARSET_BANK * 2)

//; ECM spectrum (colour modes 0 Height and 3 Voice Waveform). In extended
//; colour mode a char's 0-bits take the background register ($d021-$d024)
//; that its code's top two bits pick, and its 1-bits the colour RAM, so each
//; bar's colour lives in its screen codes: double-buffered with them, and the
//; colour RAM is written once. The bars use inverted copies of the bar chars
//; (224-253) at the same low six bits (32-61) of their own charset; colour RAM
//; is the screen background throughout. ECM goes on in the blank rows above
//; the spectrum (ECM_ON_LINE) and off in those below it (BAR_COLOUR_LINE).
.const ECM_CHARSET_BANK					= 5 //; +$2800-$2FFF; only chars 32-61 ($2900-$29EF)
.const ECM_CHARSET_ADDRESS				= VIC_BANK_ADDRESS + (ECM_CHARSET_BANK * $800)
.const D018_ECM_0						= (SCREEN0_BANK * 16) + (ECM_CHARSET_BANK * 2)
.const D018_ECM_1						= (SCREEN1_BANK * 16) + (ECM_CHARSET_BANK * 2)
.const ECM_ON_LINE						= 50 + (SPECTRUM_START_LINE - 2) * 8 + 1
.const ECM_FIRST_ROW					= SPECTRUM_START_LINE - 2
.const ECM_LAST_ROW						= ARTIST_NAME_LINE - 1

.const MAX_BAR_HEIGHT					= TOP_SPECTRUM_HEIGHT * 8 - 1
.const WATER_REFLECTION_HEIGHT			= BOTTOM_SPECTRUM_HEIGHT * 8
.const MAIN_BAR_OFFSET					= MAX_BAR_HEIGHT - 7
.const REFLECTION_OFFSET				= WATER_REFLECTION_HEIGHT - 7

//; Color table size - matches MAX_BAR_HEIGHT + padding for safety
.const COLOR_TABLE_SIZE					= MAX_BAR_HEIGHT + 9

//; Voice Waveform colour mode: bar height quantized to 8 brightness levels
//; (MAX_BAR_HEIGHT=87 >> 4 = 0..5) within each waveform family's ramp
.const WAVE_LEVEL_SHIFT					= 4

//; heightToColor is a CPU-read lookup that the exporter injects into the graphics
//; bank. Its address is a label so the code resolves it even in a CODE_ONLY build
//; where the graphics bytes are not emitted (a gfx-ref, patched to the chosen bank).
.label heightToColor					= COLOR_TABLE_ADDRESS

//; Elapsed-time timer: in the gap between the title (line 0-1) and the spectrum
//; (from line 5), centred on line 2. 1x2 font, double-buffered. When a song length
//; is known we show "MM:SS/MM:SS" centred (timer col 14, '/' 19, length 20); without
//; one the timer sits centred alone at col 17. The movable timer + "/length" is
//; CODE_ONLY (the shipped export path); the classic full build shows only the
//; centred timer.
.const TIMER_SCREEN0					= SCREEN0_ADDRESS
.const TIMER_SCREEN1					= SCREEN1_ADDRESS
.const TIMER_DOUBLE_HEIGHT				= 1
#if CODE_ONLY
#define TIMER_MOVABLE
.const TIMER_POS						= (2 * 40) + 14     //; with a length: left of "/MM:SS"
.const TIMER_POS_ALONE					= (2 * 40) + 17     //; no length: centred alone
.const SLASH_POS						= (2 * 40) + 19
.const LENGTH_POS						= (2 * 40) + 20
.const TIMER_COLOR						= $0c               //; timer digits: grey (12)
.const LENGTH_COLOR						= $0b               //; length + '/': dark grey (11)
#else
.const TIMER_POS						= (2 * 40) + 17     //; centred
.const TIMER_COLOR						= $0b
#endif

//; =============================================================================
//; INCLUDES
//; =============================================================================

#define INCLUDE_SPACE_FASTFORWARD
//; Song-change keys desync the baked FFT stream (it's baked for one subtune), so
//; the baked build locks to the exported song. Live (realtime/shadow) modes keep
//; full song switching.
#if !SPECTROMETER_BAKED
#define INCLUDE_PLUS_MINUS_SONGCHANGE
#define INCLUDE_09ALPHA_SONGCHANGE
#endif
#define INCLUDE_F1_SHOWRASTERTIMINGBAR
#define INCLUDE_MUSIC_ANALYSIS
//; Bars follow a simulated SID envelope (attack/decay/sustain/release)
//; instead of snapping to the sustain level - see INC/spectrometer.asm.
//; In baked mode the bar heights come from a precomputed FFT stream, so the
//; ADSR simulation and the freqtable it uses are dropped (they also free the
//; room the baked decode tables need in this otherwise-full bank).
#if !SPECTROMETER_BAKED
//; -define SPECTROMETER_NO_ADSR builds the lighter analysis instead (bars snap
//; to each note's sustain level; no envelope or volume): the exporter picks it
//; when the envelope would cost the tune its frame rate (relocCodeBaseNoEnv).
#if !SPECTROMETER_NO_ADSR
#define SPECTROMETER_ADSR
#endif
//; Claims scaled by $D418 volume - see INC/spectrometer.asm. Each claim
//; casts octave ghosts (SPECTROMETER_HARMONICS is left off: its per-waveform
//; series cost more analysis time than it showed).
#define SPECTROMETER_VOLUME
#endif
#define SPECTROMETER_NEWEST_NOTE

//; Raster line for music call 0; the remaining calls are CIA-timer driven
//; (see INC/multicallirq.asm).
.const MUSIC_SYNC_LINE = 250
//; Raster line for the colour RAM sweep: the first line below the spectrum,
//; before the frame music call (which may nest into the sweep).
.const BAR_COLOUR_LINE = 50 + (SPECTRUM_START_LINE + TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT) * 8 + 1
//; HandOverBuffer's window: below the spectrum and above the ECM split, with
//; a few lines' margin for BarColourHandler or the split coming late.
.const HANDOVER_FROM = BAR_COLOUR_LINE + 4
.const HANDOVER_TO = ECM_ON_LINE - 4
.assert "hand-over window", HANDOVER_FROM < 256 && HANDOVER_TO > 55, true
.assert "colour sweep before the music call", BAR_COLOUR_LINE < MUSIC_SYNC_LINE, true
//; Lines a bar's colour may be written on: from BAR_COLOUR_LINE (the first line
//; below the spectrum) round the frame to COLOUR_STOP_LINE, a few lines above
//; its top (one bar's writes take a line or two, more across a badline).
.const COLOUR_STOP_LINE = 50 + SPECTRUM_START_LINE * 8 - 4
//; How far on BarColourSweep tries again when it lands inside a CIA music call.
.const COLOUR_RETRY_LINES = 8

.import source "../INC/common.asm"
.import source "../INC/keyboard.asm"
.import source "../INC/musicplayback.asm"
.import source "../INC/multicallirq.asm"
.import source "../INC/stablerastersetup.asm"
.import source "../INC/spectrometer.asm"
#if !SPECTROMETER_BAKED
.import source "../INC/freqtable.asm"
#endif
.import source "../INC/barstyles.asm"
.import source "../INC/linkedwitheffect.asm"
//; Live players wrap the clock at the loop point (baked players reset on the
//; stream wrap instead) - see INC/timer.asm.
#if CODE_ONLY
#if !SPECTROMETER_BAKED
#define TIMER_LOOP_WRAP
#endif
#endif
.import source "../INC/timer.asm"

//; Graphics-donor build (-define GFX_DONOR): all runtime code is compiled
//; out - the full-bank bin only donates the data block + VIC assets to the
//; relocating exporter, so code size is never capped by the bank layout.
#if !GFX_DONOR


#if CODE_ONLY
//; Static "/MM:SS" song length drawn once at init, just right of the timer: a "/"
//; separator then the length. Only when a detected loop gave a real length
//; (bakedHasLength); otherwise the timer sits centred alone and nothing is drawn
//; here. Same 1x2 digit glyphs as the timer; '/' is screen code 47 (the font maps
//; ASCII 32..63 straight through, so it carries that glyph).
lengthChars: .fill 5, $00
DrawSongLength:
    lda bakedHasLength
    bne !show+
    rts
!show:
    //; '/' separator at SLASH_POS (dark grey, both rows of the 1x2 font)
    lda #47
    sta TIMER_SCREEN0 + SLASH_POS
    sta TIMER_SCREEN1 + SLASH_POS
    ora #TIMER_BOTTOM_OFFSET
    sta TIMER_SCREEN0 + SLASH_POS + 40
    sta TIMER_SCREEN1 + SLASH_POS + 40
    lda #LENGTH_COLOR
    sta $d800 + SLASH_POS
    sta $d800 + SLASH_POS + 40
    lda bakedLenMin
    jsr TimerDiv10
    pha
    txa
    clc
    adc #48
    sta lengthChars + 0
    pla
    clc
    adc #48
    sta lengthChars + 1
    lda #58                             //; ':'
    sta lengthChars + 2
    lda bakedLenSec
    jsr TimerDiv10
    pha
    txa
    clc
    adc #48
    sta lengthChars + 3
    pla
    clc
    adc #48
    sta lengthChars + 4
    ldx #4
!write:
    lda lengthChars, x
    sta TIMER_SCREEN0 + LENGTH_POS, x
    sta TIMER_SCREEN1 + LENGTH_POS, x
    ora #TIMER_BOTTOM_OFFSET
    sta TIMER_SCREEN0 + LENGTH_POS + 40, x
    sta TIMER_SCREEN1 + LENGTH_POS + 40, x
    lda #LENGTH_COLOR
    sta $d800 + LENGTH_POS, x
    sta $d800 + LENGTH_POS + 40, x
    dex
    bpl !write-
    rts
#endif

//; =============================================================================
//; DATA
//; =============================================================================

//; Unaligned on purpose (indexed absolute addressing needs no alignment)
previousHeightsScreen0:     .fill NUM_FREQUENCY_BARS, 255

previousHeightsScreen1:     .fill NUM_FREQUENCY_BARS, 255

previousColors:             .fill NUM_FREQUENCY_BARS, 255

//; ECM selector state (see ECM_CHARSET_BANK). The selectors are kept as
//; barSelEor values: selector ^ $c0.
previousSelScreen0:         .fill NUM_FREQUENCY_BARS, 255
previousSelScreen1:         .fill NUM_FREQUENCY_BARS, 255
//; The selector of the bar RenderBarsTo is drawing.
barSelEor:                  .byte $00
useECM:                     .byte $00
selByWave:                  .byte $00
ecmCount:                   .byte $00
ecmColours:                 .fill 4, $00
heightSel:                  .fill MAX_BAR_HEIGHT + 1, $00
//; barSelEor for background registers 0-3
selEorOf:                   .byte $c0, $80, $40, $00
//; Height bands for palettes with more than four colours
heightBand:                 .fill MAX_BAR_HEIGHT + 1, floor(i * 4 / (MAX_BAR_HEIGHT + 1))

//; =============================================================================
//; INITIALIZATION
//; =============================================================================

Initialize:
	sei

	lda #$35
	sta $01

    jsr RunLinkedWithEffect

    jsr InitKeyboard

	jsr SetupStableRaster
	lda #(63 - VIC_BANK)
	sta $dd00
	lda #VIC_BANK
	sta $dd02
	jsr NMIFix

	jsr InitializeVIC
	//; Bar style character data is injected at build time by the web app
	jsr ClearScreens
	jsr InitializeColors
	jsr DisplaySongInfo
#if TIMER_MOVABLE
	//; Timer centred alone, or shifted left to make room for "/MM:SS" when a length
	//; is known. bakedHasLength is $00 in non-baked builds -> centred alone.
	ldx #$01
	lda bakedHasLength
	beq !setAlone+
	ldx #$00
!setAlone:
	stx timerAlone
#endif
	jsr InitTimer
#if CODE_ONLY
	jsr DrawSongLength
#endif

	ldy #$00
	lda #$00
!loop:
	sta barHeights - 2, y
	sta smoothedHeights - 2, y
	iny
	cpy #NUM_FREQUENCY_BARS + 4
	bne !loop-

#if SPECTROMETER_BAKED
	jsr InitBaked
#endif

	jsr SetupMusic

	jsr InitMultiCallIRQ
	StartRasterEvents(MUSIC_SYNC_LINE, MusicFrameHandler)

	jsr VSync

	lda #$1b
	sta $d011

	cli

MainLoop:
    jsr CheckKeyboard

	lda FastForwardActive
	beq !noFF+

	//; Fast-forward mode: call SIDPlay multiple times from main loop.
	//; The IRQ framework skips its own play calls while this is active.
!ffFrameLoop:
	lda NumCallsPerFrame
	sta FFCallCounter

!ffCallLoop:
	jsr SIDPlay
	inc $d020
	dec FFCallCounter
	bne !ffCallLoop-

	//; Each pass above is one music frame's worth of play calls, so advance
	//; everything that tracks music frames at the same accelerated rate: the
	//; baked stream position (so bars + loop wrap stay in sync with the audio)
	//; and the on-screen clock. The IRQ's FrameCall is skipped during
	//; fast-forward, so this is the only place they'd advance.
#if SPECTROMETER_BAKED
	jsr TickBakedFrame
	lda bakedJustLooped
	beq !noWrap+
	lda #$00
	sta bakedJustLooped
	jsr ResetTimerToLoop
!noWrap:
#endif
#if !SPECTROMETER_BAKED
	jsr CheckMusicLoop          //; forced song loop tracks fast-forwarded frames too
#endif
	jsr UpdateTimer

	jsr CheckSpaceKey
	lda FastForwardActive
	bne !ffFrameLoop-

	lda #$00
	sta $d020
!noFF:

	//; A colour sweep the raster event had to leave (see BarColourSweep): run
	//; it from here once the beam is outside the spectrum.
	lda colourSweepPending
	beq !noSweep+
	lda $d012
	cmp #BAR_COLOUR_LINE - 1
	bcs !sweepNow+
	cmp #COLOUR_STOP_LINE
	bcs !noSweep+
!sweepNow:
	lda #$00
	sta colourSweepPending
	jsr UpdateBarColors
!noSweep:

	lda visualizationUpdateFlag
	beq MainLoop

	jsr ApplySmoothing
	//; Draw only once the VIC has been handed the buffer drawn last: until
	//; then, the one RenderBars would draw into is still on screen.
!handOver:
	lda shownBuffer
	cmp currentScreenBuffer
	beq !ready+
	jsr HandOverBuffer
	jmp !handOver-
!ready:
	jsr RenderBars

	lda currentScreenBuffer
	eor #$01
	sta currentScreenBuffer
	//; Usually the beam is below the spectrum by now: hand the buffer over
	//; at once rather than at the next handler.
	jsr HandOverBuffer

	lda #$00
	sta visualizationUpdateFlag

	jmp MainLoop

//; =============================================================================
//; VIC INITIALIZATION
//; =============================================================================

.const SKIP_REGISTER = $e1

InitializeVIC:
	ldx #VICConfigEnd - VICConfigStart - 1
!loop:
	lda VICConfigStart, x
	cmp #SKIP_REGISTER
	beq !skip+
	sta $d000, x
!skip:
	dex
	bpl !loop-

	//; Load border and background colors from data block
	lda borderColor
	sta $d020
	sta $d027							//; Also set sprite colors to match
	sta $d028
	sta $d029
	sta $d02a
	sta $d02b
	sta $d02c
	sta $d02d
	sta $d02e
	lda backgroundColor
	sta $d021

	rts

//; =============================================================================
//; INTERRUPT HANDLERS (see INC/multicallirq.asm for the shared scheduler)
//; =============================================================================

//; Below the spectrum: swap the double-buffered screen (urgent VIC write),
//; then rewrite the colour RAM of every bar whose colour changed. Colour RAM is
//; shared between the two screen buffers, so it can't be double-buffered away;
//; doing it here, before the frame music call, keeps the writes out of the
//; spectrum area however long the music and analysis take. Interrupts are on
//; again for the sweep, so the music call is never held up by it.
BarColourHandler:
	//; ECM off first ($d021 while blank cells show the colour RAM), then the
	//; screen swap; outside the ECM modes these writes change nothing.
	ldy currentScreenBuffer
	sty shownBuffer
	lda backgroundColor
	sta $d021
	lda D018Values, y
	sta $d018
	lda #$1b
	sta $d011
	//; The ECM split shows the buffer just swapped in.
	lda D018EcmValues, y
	sta EcmD018 + 1

	//; Every dynamic colour mode draws in ECM now, so no colour RAM needs
	//; sweeping: BarColourSweep, UpdateBarColors and the main loop's fallback
	//; are no longer reached.
	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
	jmp ExitIRQ

//; The colour sweep. If this raster event has interrupted a CIA music call,
//; sweeping now would hold that call open, and the frame call could then nest
//; into a play that hasn't finished; so retry a few lines on, and leave this
//; frame's sweep to the main loop once that would run into the frame call.
BarColourSweep:
	//; A sweep still running underneath (held up by a long frame call) carries
	//; on when it's resumed; nesting another would grow the stack every frame.
	lda colourSweepBusy
	bne !leave+
	lda TimerCallActive
	beq !sweep+
	lda $d012
	cmp #BAR_COLOUR_LINE - 1
	bcc !giveUp+
	adc #COLOUR_RETRY_LINES - 1
	cmp #MUSIC_SYNC_LINE - COLOUR_RETRY_LINES
	bcs !giveUp+
	sta $d012
	lda #<BarColourSweep
	sta RasterEventVector + 1
	lda #>BarColourSweep
	sta RasterEventVector + 2
	jmp ExitIRQ
!giveUp:
	lda #$01
	sta colourSweepPending
	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
	jmp ExitIRQ
!sweep:
	inc colourSweepBusy
	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
	cli
	jsr UpdateBarColors
	//; Unmasked to the RTI, so a split due now isn't held up.
	dec colourSweepBusy
	jmp ExitIRQ
!leave:
	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
	jmp ExitIRQ

//; Music call 0, raster-driven once per frame: hand over to the shared
//; scheduler.
MusicFrameHandler:
	lda useECM
	bne !ecm+
	SetNextRasterEvent(BAR_COLOUR_LINE, BarColourHandler)
	jmp MusicFrameCall
!ecm:
	SetNextRasterEvent(ECM_ON_LINE, EcmOnHandler)
	jmp MusicFrameCall

//; Urgent split in the blank rows above the spectrum: ECM on, with the bar
//; charset and the four bar colours. Blank cells show the colour RAM (the
//; background) in either mode, so the writes may land anywhere in these rows;
//; $d021 goes last, once nothing on screen shows it.
EcmOnHandler:
	lda #$5b
	sta $d011
EcmD018:
	lda #D018_ECM_0
	sta $d018
	lda ecmColours + 0
	sta $d021
	lda ecmColours + 1
	sta $d022
	lda ecmColours + 2
	sta $d023
	lda ecmColours + 3
	sta $d024
	SetNextRasterEvent(BAR_COLOUR_LINE, BarColourHandler)
	jmp ExitIRQ

//; The analysis play must stay inside the CIA-masked music section: it runs a
//; throwaway SIDPlay under Backup/RestoreSIDMemory, and a nested real call in
//; that window would have its state changes wiped by the restore.
MusicCall_Frame:
#if SPECTROMETER_BAKED
	//; Baked builds don't analyse the SID live: the frame music call is a plain
	//; play (audio only). Bar targets come from DecodeBakedFrame in FrameCall.
	jmp JustPlayMusic
#elif SPECTROMETER_SHADOW
	//; Shadow method: play once (stores land in the mirror), replay them to the
	//; SID in the baked order, then analyse the mirror (see musicplayback.asm).
	jmp PlayMusicShadow
#else
	jmp PlayMusicWithAnalysis
#endif

MusicCall_Other:
	jmp JustPlayMusic

FrameCall:
	//; (Colour RAM is swept by BarColourHandler, below the spectrum.)
	inc visualizationUpdateFlag
	jsr UpdateWaveColours

	inc frameCounter
	bne !skip+
	inc frame256Counter
!skip:

#if SPECTROMETER_BAKED
	//; Bars are precomputed. TickBakedFrame refreshes the baked targets at the
	//; chosen keyframe rate (every bakedFrameDivisor frames -> 50/25/16.66 Hz);
	//; UpdateBars interpolates/decays the held targets over the in-between frames
	//; so motion stays smooth at the 50 Hz visual rate.
	jsr TickBakedFrame
#endif

	jsr UpdateBars
	jsr UpdateSprites
#if SPECTROMETER_BAKED
	//; On a stream wrap, re-sync the clock to the loop-point time (not 0:00).
	lda bakedJustLooped
	beq !noReset+
	lda #$00
	sta bakedJustLooped
	jsr ResetTimerToLoop
!noReset:
#endif
	jmp UpdateTimer

UpdateBarColors:
#if SPECTROMETER_BAKED
	//; Baked builds have no per-voice waveform data; only mode 0 is dynamic
	lda colorEffectMode
	beq !dynamic+
	rts
#else
	//; Modes 0 (Height) and 3 (Voice Waveform) drive colour RAM dynamically
	lda colorEffectMode
	beq !dynamic+
	cmp #3
	beq !dynamic+
	rts
#endif
!dynamic:

	//; One pass over the bars, starting where the last sweep stopped. A bar is
	//; only written while the beam is outside the spectrum (see BAR_COLOUR_LINE
	//; and COLOUR_STOP_LINE); a sweep that meets the beam stops there and
	//; leaves that bar, and the rest, to the next frame (previousColors is only
	//; updated for a bar actually written), so a column never changes colour
	//; partway down. Lines 256-311 read back as 0-55 in $d012, above the bars.
	ldy colourScanPos
!colorLoop:
	ldx smoothedHeights, y
#if !SPECTROMETER_BAKED
	lda colorEffectMode
	beq !lookup+
	//; Waveform mode: colour = table[family*8 + quantized height]
	txa
	.for (var i = 0; i < WAVE_LEVEL_SHIFT; i++) {
		lsr
	}
	ora barWaveMap, y
	tax
!lookup:
#endif
	lda heightToColor, x
	cmp previousColors, y
	beq !nextBar+

	//; Masked from the check to the last store, so a nested IRQ can't push
	//; the writes past the check onto the spectrum lines.
	sei
	ldx $d012
	cpx #BAR_COLOUR_LINE - 1
	bcs !write+
	cpx #COLOUR_STOP_LINE
	bcs !late+
!write:
	sta previousColors, y
	//; One constant colour for the whole column.
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT; line++) {
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
	cli
!nextBar:
	dey
	bpl !noWrap+
	ldy #NUM_FREQUENCY_BARS - 1
!noWrap:
	cpy colourScanPos
	bne !colorLoop-
	rts
!late:
	cli
	sty colourScanPos
	rts

colourScanPos: .byte 0
colourSweepPending: .byte 0
colourSweepBusy: .byte 0

//; =============================================================================
//; RENDERING
//; =============================================================================

//; Hands the buffer drawn last to the VIC when the beam is between the
//; spectrum's bottom and its top, as BarColourHandler does each frame, so the next
//; draw need not wait for it. Lines 256-311 read as 0-55, above HANDOVER_TO.
HandOverBuffer:
	sei
	lda $d012
	cmp #HANDOVER_TO
	bcc !now+
	cmp #HANDOVER_FROM
	bcc !later+
!now:
	ldy currentScreenBuffer
	sty shownBuffer
	lda D018Values, y
	sta $d018
	lda D018EcmValues, y
	sta EcmD018 + 1
!later:
	cli
	rts

RenderBars:
	//; Colour RAM updates live in UpdateBarColors (called from
	//; BarColourHandler, below the spectrum); here we only draw chars into
	//; the off-screen buffer.
	lda currentScreenBuffer
	beq !renderScreen1+

	jmp RenderToScreen0

!renderScreen1:
	jmp RenderToScreen1

RenderToScreen0:
	RenderBarsTo(SCREEN0_ADDRESS, previousHeightsScreen0, previousSelScreen0, 10)

RenderToScreen1:
	RenderBarsTo(SCREEN1_ADDRESS, previousHeightsScreen1, previousSelScreen1, 20)

//; One screen buffer's bars: each bar whose height or selector changed since
//; this buffer last had it drawn. The selector (selEorOf: $c0, $80, $40, $00
//; for background register 0-3; $00 outside the ECM modes) picks one of four
//; unrolled chains, each reading a copy of the char map with that selector
//; already applied (barCharMapSel*), so a row is one load and one store.
.macro RenderBarsTo(screen, previousHeights, previousSel, reflectionChars) {
	ldy #NUM_FREQUENCY_BARS
!loop:
	dey
	bpl !continue+

	rts
!continue:

	ldx smoothedHeights, y
#if !SPECTROMETER_BAKED
	lda selByWave
	beq !byHeight+
	//; Voice Waveform: the selector is the bar's waveform family (tag << 3);
	//; a bar at zero takes the dimmest family's (zeroWaveTag)
	lda barWaveMap, y
	cpx #$01
	bcs !tag+
	lda zeroWaveTag
!tag:
	asl
	asl
	asl
	eor #$c0
	jmp !gotSel+
!byHeight:
#endif
	//; Height (or no ECM): the selector follows the height
	lda heightSel, x
!gotSel:
	sta barSelEor
	cmp previousSel, y
	bne !draw+
	txa
	cmp previousHeights, y
	beq !loop-
!draw:
	txa
	sta previousHeights, y
	lda barSelEor
	sta previousSel, y
	asl
	bcs !reg01+
	asl
	bcs !reg2+
	jmp !reg3+
!reg01:
	asl
	bcs !reg0+
	jmp !reg1+
!reg2:
	BarChain(screen, barCharMapSel40, reflectionChars)
	jmp !loop-
!reg0:
	BarChain(screen, barCharMapSelC0, reflectionChars)
	jmp !loop-
!reg1:
	BarChain(screen, barCharMapSel80, reflectionChars)
	jmp !loop-
!reg3:
	BarChain(screen, barCharMapSel00, reflectionChars)
	jmp !loop-
}

//; One bar, all rows, from a char map with the selector applied. Adding
//; reflectionChars after the selector is the same as before it: the bar chars'
//; low five bits never carry into bits 6-7.
.macro BarChain(screen, charMap, reflectionChars) {
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		lda charMap - MAIN_BAR_OFFSET + (line * 8), x
		sta screen + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
	txa
	lsr
	lsr
	tax
	clc
	.for (var line = 0; line < BOTTOM_SPECTRUM_HEIGHT; line++) {
		lda charMap - REFLECTION_OFFSET + (line * 8), x
		adc #reflectionChars
		sta screen + ((SPECTRUM_START_LINE + TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT - 1 - line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
}

//; =============================================================================
//; SPRITE ANIMATION
//; =============================================================================

UpdateSprites:
	ldx spriteAnimationIndex

	lda spriteSineTable, x
	.for (var i = 0; i < 8; i++) {
		sta $d000 + (i * 2)
		.if (i != 7) {
			clc
			adc #$30
		}
	}

	ldy #$c0
	lda $d000 + (5 * 2)
	bmi !skip+
	ldy #$e0
!skip:
	sty $d010

	lda frameCounter
	lsr
	lsr
	and #$07
	ora #SPRITE_BASE_INDEX
	.for (var i = 0; i < 8; i++) {
		sta SPRITE_POINTERS_0 + i
		sta SPRITE_POINTERS_1 + i
	}

	clc
	lda spriteAnimationIndex
	adc #$01
	and #$7f
	sta spriteAnimationIndex

	rts

//; =============================================================================
//; UTILITY FUNCTIONS
//; =============================================================================

ClearScreens:
	ldx #$00
	lda #$20
!loop:
	sta SCREEN0_ADDRESS + $000, x
	sta SCREEN0_ADDRESS + $100, x
	sta SCREEN0_ADDRESS + $200, x
	sta SCREEN0_ADDRESS + $300, x
	sta SCREEN1_ADDRESS + $000, x
	sta SCREEN1_ADDRESS + $100, x
	sta SCREEN1_ADDRESS + $200, x
	sta SCREEN1_ADDRESS + $300, x
	sta $d800 + $000, x
	sta $d800 + $100, x
	sta $d800 + $200, x
	sta $d800 + $300, x
	inx
	bne !loop-
	rts

DisplaySongInfo:
	ldy #31

!loop:

	lda SongName, y
	sta SCREEN0_ADDRESS + (SONG_TITLE_LINE * 40) + 4, y
	sta SCREEN1_ADDRESS + (SONG_TITLE_LINE * 40) + 4, y
	ora #$80
	sta SCREEN0_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 4, y
	sta SCREEN1_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 4, y
	lda songNameColor
	sta $d800 + ((SONG_TITLE_LINE + 0) * 40) + 4, y
	sta $d800 + ((SONG_TITLE_LINE + 1) * 40) + 4, y

	//; The artist field is 32 bytes ($30-$4F) but its last 4 bytes ($4C-$4F)
	//; are reused by the baked loop-end time. Draw only the first 28 artist
	//; chars so those time bytes aren't rendered as trailing glyphs ("@90H").
	cpy #28
	bcs !skipArtist+
	lda ArtistName, y
	sta SCREEN0_ADDRESS + (ARTIST_NAME_LINE * 40) + 4, y
	sta SCREEN1_ADDRESS + (ARTIST_NAME_LINE * 40) + 4, y
	ora #$80
	sta SCREEN0_ADDRESS + ((ARTIST_NAME_LINE + 1) * 40) + 4, y
	sta SCREEN1_ADDRESS + ((ARTIST_NAME_LINE + 1) * 40) + 4, y
	lda artistNameColor
	sta $d800 + ((ARTIST_NAME_LINE + 0) * 40) + 4, y
	sta $d800 + ((ARTIST_NAME_LINE + 1) * 40) + 4, y
!skipArtist:

	dey
	bpl !loop-

	rts

//; InitializeColors - Set up color RAM for static color effect modes
InitializeColors:
	//; Modes 0 (Height) and 3 (Voice Waveform) = dynamic, drawn in ECM
	lda colorEffectMode
	beq !ecm+
	cmp #3
	beq !ecm+

	cmp #2
	bne !rowModes+
	jmp !columnMode+
!ecm:
	jmp InitializeECM

!rowModes:
	//; Mode 1 (Fixed Gradient) - per-row colours
	ldx #NUM_FREQUENCY_BARS - 1
!barLoop:
	//; Set colors for each line of the spectrum
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		lda lineGradientColors + line
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	//; Reflection lines: same colour as the water-line row (injected constant),
	//; no darkening - the sparse dither is what makes the reflection read faint.
	.for (var line = 0; line < BOTTOM_SPECTRUM_HEIGHT; line++) {
		lda lineGradientColors + TOP_SPECTRUM_HEIGHT + line
		sta $d800 + ((SPECTRUM_START_LINE + TOP_SPECTRUM_HEIGHT + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !barLoop-
	rts

!columnMode:
	//; Mode 2 (Rainbow Columns): one fixed colour per bar column, water
	//; reflection included (no darker hue - the dither dims it).
	ldx #NUM_FREQUENCY_BARS - 1
!colLoop:
	lda barGradientColors, x
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT; line++) {
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !colLoop-
	rts

//; ECM setup for the dynamic colour modes (see ECM_CHARSET_BANK).
InitializeECM:
	lda #$01
	sta useECM

	//; Inverted bar chars: the bar pixels become 0-bits, which show the
	//; background register the code picks.
	ldx #$00
!copy:
	lda CHARSET_ADDRESS + (224 * 8), x
	eor #$ff
	sta ECM_CHARSET_ADDRESS + (32 * 8), x
	inx
	cpx #BAR_STYLE_SIZE_WATER
	bne !copy-

	//; Colour RAM from the blank rows above the spectrum to those below it:
	//; the screen background, which the 1-bits show.
	lda backgroundColor
	ldx #39
!fill:
	.for (var row = ECM_FIRST_ROW; row <= ECM_LAST_ROW; row++) {
		sta $d800 + (row * 40), x
	}
	dex
	bpl !fill-

#if !SPECTROMETER_BAKED
	lda colorEffectMode
	cmp #3
	bne !byHeight+
	//; Voice Waveform: one register per waveform family, in the colour of the
	//; family's middle level (the top level of every default ramp is white).
	inc selByWave
	.for (var f = 0; f < 4; f++) {
		lda heightToColor + (f * 8) + (((MAX_BAR_HEIGHT >> WAVE_LEVEL_SHIFT) + 1) / 2)
		sta ecmColours + f
	}
	rts
!byHeight:
#endif
	//; Height: the height table's colours in order of first appearance, one
	//; register each, when there are no more than four.
	ldy #$00
!height:
	lda heightToColor, y
	ldx #$00
!find:
	cpx ecmCount
	beq !new+
	cmp ecmColours, x
	beq !found+
	inx
	bne !find-
!new:
	cpx #4
	beq !bands+
	sta ecmColours, x
	inc ecmCount
!found:
	lda selEorOf, x
	sta heightSel, y
	iny
	cpy #MAX_BAR_HEIGHT + 1
	bne !height-
	rts

	//; More than four: four equal height bands, each in the colour at its
	//; middle.
!bands:
	.for (var b = 0; b < 4; b++) {
		lda heightToColor + floor((2 * b + 1) * (MAX_BAR_HEIGHT + 1) / 8)
		sta ecmColours + b
	}
	ldy #MAX_BAR_HEIGHT
!band:
	ldx heightBand, y
	lda selEorOf, x
	sta heightSel, y
	dey
	bpl !band-
	rts

SetupMusic:
	ldy #24
	lda #$00
!loop:
	sta $d400, y
	dey
	bpl !loop-

    lda SongNumber
	tax
	tay
	jmp SIDInit

//; =============================================================================
//; DATA SECTION - VIC Configuration
//; =============================================================================

VICConfigStart:
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 0 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 1 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 2 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 3 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 4 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 5 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 6 X,Y
	.byte $00, REFLECTION_SPRITES_YVAL	//; Sprite 7 X,Y
	.byte $00							//; Sprite X MSB
	.byte SKIP_REGISTER					//; D011
	.byte SKIP_REGISTER					//; D012
	.byte SKIP_REGISTER					//; D013
	.byte SKIP_REGISTER					//; D014
	.byte $ff							//; Sprite enable
	.byte $08							//; D016
	.byte $00							//; Sprite Y expand
	.byte D018_VALUE_0					//; Memory setup
	.byte SKIP_REGISTER					//; D019
	.byte SKIP_REGISTER					//; D01A
	.byte $00							//; Sprite priority
	.byte $00							//; Sprite multicolor
	.byte $ff							//; Sprite X expand
	.byte $00							//; Sprite-sprite collision
	.byte $00							//; Sprite-background collision
	.byte SKIP_REGISTER					//; Border color - loaded from data block
	.byte SKIP_REGISTER					//; Background color - loaded from data block
	.byte $00, $00						//; Extra colors
	.byte $00, $00, $00					//; Sprite extra colors
	.byte $00, $00, $00, $00			//; Sprite colors 0-3
	.byte $00, $00, $00, $00			//; Sprite colors 4-7
VICConfigEnd:

//; =============================================================================
//; DATA SECTION - Animation State
//; =============================================================================

visualizationUpdateFlag:	.byte $00
frameCounter:				.byte $00
frame256Counter:			.byte $00
currentScreenBuffer:		.byte $00
//; The buffer last handed to the VIC for the spectrum (HandOverBuffer).
shownBuffer:				.byte $00
spriteAnimationIndex:		.byte $00

D018Values:					.byte D018_VALUE_0, D018_VALUE_1
D018EcmValues:				.byte D018_ECM_0, D018_ECM_1

//; =============================================================================
//; DATA SECTION - Display Mapping
//; =============================================================================

	.fill MAX_BAR_HEIGHT, 224
barCharacterMap:
	.fill 8, 225 + i
	.fill MAX_BAR_HEIGHT, 233

//; barCharacterMap with each ECM selector applied (RenderBarsTo); Sel00 is the
//; plain map, used outside the ECM modes.
	.fill MAX_BAR_HEIGHT, 224 ^ $00
barCharMapSel00:
	.fill 8, (225 + i) ^ $00
	.fill MAX_BAR_HEIGHT, 233 ^ $00
	.fill MAX_BAR_HEIGHT, 224 ^ $40
barCharMapSel40:
	.fill 8, (225 + i) ^ $40
	.fill MAX_BAR_HEIGHT, 233 ^ $40
	.fill MAX_BAR_HEIGHT, 224 ^ $80
barCharMapSel80:
	.fill 8, (225 + i) ^ $80
	.fill MAX_BAR_HEIGHT, 233 ^ $80
	.fill MAX_BAR_HEIGHT, 224 ^ $c0
barCharMapSelC0:
	.fill 8, (225 + i) ^ $c0
	.fill MAX_BAR_HEIGHT, 233 ^ $c0

//; =============================================================================
//; DATA SECTION - Animation Data
//; =============================================================================

spriteSineTable:			.fill 128, 11.5 + 11.5*sin(toRadians(i*360/128))

//; Voice Waveform in ECM: each family's register takes the family's ramp
//; colour at a level that follows the height of its newest note's bar
//; (newestBar), so the colours move with the music. The level rises one step
//; every WAVE_RISE_FRAMES frames and falls one a frame, so a fast run of short
//; notes doesn't flash the family to the top of its ramp; a held loud note
//; still gets there. Once a frame; EcmOnHandler shows the colours from the
//; next frame. Placed last so it moves none of the tables above.
.const ZERO_HOLD_FLIPS = 3
.const WAVE_RISE_FRAMES = 2
.assert "WAVE_RISE_FRAMES is a power of two", WAVE_RISE_FRAMES & (WAVE_RISE_FRAMES - 1), 0
UpdateWaveColours:
	lda selByWave
	bne !wave+
	rts
!wave:
	lda frameCounter
	and #WAVE_RISE_FRAMES - 1
	sta waveRiseNow
	ldx #3
!family:
	lda #$00
	ldy newestBar, x
	bmi !level+
	lda smoothedHeights, y
	.for (var i = 0; i < WAVE_LEVEL_SHIFT; i++) {
		lsr
	}
!level:
	cmp familyLevel, x
	beq !keep+
	bcc !fall+
	lda waveRiseNow
	bne !keep+
	inc familyLevel, x
	bne !keep+
!fall:
	dec familyLevel, x
!keep:
	dex
	bpl !family-
	//; Bars at zero are drawn in the register of the dimmest family, which
	//; shows its ramp's darkest colour: normally a family at level 0 that is
	//; showing it anyway. It moves only to a strictly lower level, so it
	//; rarely changes a bar's selector and forces a redraw. After a move the
	//; families it moved from stay dark for ZERO_HOLD_FLIPS buffer flips:
	//; the render under way may still use the old register, then each buffer
	//; is redrawn once in the new one.
	ldy zeroFamily
	ldx #3
!dimmest:
	lda familyLevel, x
	cmp familyLevel, y
	bcs !notLower+
	txa
	tay
!notLower:
	dex
	bpl !dimmest-
	cpy zeroFamily
	beq !same+
	ldx zeroFamily
	lda zeroHoldMask
	ora familyBit, x
	sta zeroHoldMask
	lda #ZERO_HOLD_FLIPS
	sta zeroHold
	lda currentScreenBuffer
	sta zeroSeenBuffer
!same:
	sty zeroFamily
	tya
	asl
	asl
	asl
	sta zeroWaveTag
	lda zeroHold
	bne !holding+
	sta zeroHoldMask
	beq !colours+
!holding:
	lda currentScreenBuffer
	cmp zeroSeenBuffer
	beq !colours+
	sta zeroSeenBuffer
	dec zeroHold
!colours:
	//; One store per register: the split IRQ can arrive while this runs.
	ldx zeroFamily
	lda zeroHoldMask
	ora familyBit, x
	sta zeroDarkMask
	ldx #3
!register:
	txa
	asl
	asl
	asl
	tay
	lda zeroDarkMask
	and familyBit, x
	bne !dark+
	tya
	ora familyLevel, x
	tay
!dark:
	lda heightToColor, y
	sta ecmColours, x
	dex
	bpl !register-
	rts
familyBit:
	.byte $01, $02, $04, $08

//; =============================================================================
#endif // !GFX_DONOR (code)

//; GRAPHICS (VIC) ASSETS - colour table, sprites, charset, bar chars, screens.
//;
//; These are the only parts that must live in a 16 KB VIC bank. A CODE_ONLY build
//; omits them entirely (the exporter synthesises/places them from the PNGs,
//; palettes and static maps), so the assembled blob is just code + CPU-read
//; tables and is not pinned below the graphics - it relocates to any page.
//; The classic single-blob build emits them here.
//; =============================================================================

#if !CODE_ONLY

//; Color table (heightToColor) - filled at build time by the web app.
* = COLOR_TABLE_ADDRESS "Color Table"
	.fill COLOR_TABLE_SIZE, $0b

//; Sprite data
* = SPRITES_ADDRESS "Water Sprites"
	.fill file_waterSpritesData.getSize(), file_waterSpritesData.get(i)

//; Charset
* = CHARSET_ADDRESS "Font"
	.fill min($700, file_charsetData.getSize()), file_charsetData.get(i)

* = CHARSET_ADDRESS + (224 * 8) "Bar Chars"
//; Filled at build time by the web app based on BarStyle selection
	.fill BAR_STYLE_SIZE_WATER, $00

* = ECM_CHARSET_ADDRESS + (32 * 8) "ECM Bar Chars"
//; Inverted copies of the bar chars, made by InitializeECM.
	.fill BAR_STYLE_SIZE_WATER, $00

* = SCREEN0_ADDRESS "Screen 0"
	.fill $400, $00

* = SCREEN1_ADDRESS "Screen 1"
	.fill $400, $00

#endif // !CODE_ONLY

//; =============================================================================
//; END OF FILE
//; =============================================================================