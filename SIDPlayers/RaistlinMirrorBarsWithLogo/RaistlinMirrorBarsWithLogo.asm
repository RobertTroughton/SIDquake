// =============================================================================
//                        RAISTLIN MIRROR BARS WITH LOGO
//                   Advanced SID Music Spectrum Visualizer
// =============================================================================

//; Memory Map

//; On Load
//; VICBANK + $2000-$2C7F : Logo Bitmap (10 * $140)
//; VICBANK + $3000-$318F : Logo Screen Data
//; VICBANK + $3400-$358F : Logo Colour Data

//; Real-time
//; VICBANK + $2000-$2C7F : Logo Bitmap (10 * $140)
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
.const LOGO_HEIGHT						= 11
.const TOP_SPECTRUM_HEIGHT				= 5
.const TOTAL_SPECTRUM_HEIGHT			= TOP_SPECTRUM_HEIGHT * 2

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
    .fill TOTAL_SPECTRUM_HEIGHT, $0b    // Bytes 97-106 ($61-$6A): Line gradient colors for mirrored display
songNameColor:
    .byte $01                           // Song name text color (default: white)
spectrometerBgColor:
    .byte $00                           // Byte ($6C): Spectrometer background color (user-editable)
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

//; Graphics VIC bank, decoupled from the code load address so a CODE_ONLY build
//; can assemble the code apart from the graphics (exporter places them
//; independently). Classic build derives it from the load address; CODE_ONLY
//; takes an optional :gfxBank= for the reloc tooling.
#if CODE_ONLY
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

//; =============================================================================
//; CONFIGURATION CONSTANTS (continued)
//; =============================================================================

.const BAR_INCREASE_RATE				= (TOP_SPECTRUM_HEIGHT * 1.3)
.const BAR_DECREASE_RATE				= (TOP_SPECTRUM_HEIGHT * 0.2)

.const SONG_TITLE_LINE					= 23
.const SPECTRUM_START_LINE				= 12

.eval setSeed(55378008)

.const SCREEN0_BANK						= 12 //; +$3000-$33FF
.const SCREEN1_BANK						= 13 //; +$3400-$37FF
.const CHARSET_BANK						= 7 //; +$3800-$3FFF
.const BITMAP_BANK						= 1 //; +$2000-$3F3F

.const BITMAP_ADDRESS					= VIC_BANK_ADDRESS + (BITMAP_BANK * $2000)
.const SCREEN0_ADDRESS					= VIC_BANK_ADDRESS + (SCREEN0_BANK * $400)

//; Logo-region $d011/$d016 lookup tables, indexed by the logo mode byte
//; (data block $70): 0=MC bitmap, 1=hires bitmap, 2=hires text,
//; 3=MC/mixed text, 4=ECM. They live in the screen-0 tail (bytes 1000-1015
//; are never displayed, sprite pointers start at +$3F8) because the Main
//; Code block is packed to the byte below the bitmap and has no room.
.const LogoD011Table					= SCREEN0_ADDRESS + $3E8
.const LogoD016Table					= SCREEN0_ADDRESS + $3E8 + 5
.const SCREEN1_ADDRESS					= VIC_BANK_ADDRESS + (SCREEN1_BANK * $400)
.const BITMAP_COL_DATA					= SCREEN1_ADDRESS //; on load, we have the COL data in the SCR1 data
.const CHARSET_ADDRESS					= VIC_BANK_ADDRESS + (CHARSET_BANK * $800)

.const D018_VALUE_0						= (SCREEN0_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_1						= (SCREEN1_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_BITMAP				= (SCREEN0_BANK * 16) + (BITMAP_BANK * 8)

//; ECM spectrum (colour modes 0 Height and 3 Voice Waveform). In extended
//; colour mode a char's 0-bits take the background register ($d021-$d024)
//; that its code's top two bits pick, and its 1-bits the colour RAM, so each
//; bar's colour lives in its screen codes: double-buffered with them, and the
//; colour RAM is written once. The bars use inverted copies of the bar chars
//; (224-243) at the same low six bits (32-51) of their own charset, in the
//; lower half of the bank (the upper half is the logo, screens and font);
//; colour RAM is the spectrum background from ECM_FIRST_ROW to ECM_LAST_ROW.
//; ECM goes on at the logo split and off in the blank row below the spectrum
//; (BAR_COLOUR_LINE), above the title.
.const ECM_CHARSET_BANK					= 1 //; +$0800-$0FFF; only chars 32-51 ($0900-$099F)
.const ECM_CHARSET_ADDRESS				= VIC_BANK_ADDRESS + (ECM_CHARSET_BANK * $800)
.const D018_ECM_0						= (SCREEN0_BANK * 16) + (ECM_CHARSET_BANK * 2)
.const D018_ECM_1						= (SCREEN1_BANK * 16) + (ECM_CHARSET_BANK * 2)
.const ECM_FIRST_ROW					= LOGO_HEIGHT
.const ECM_LAST_ROW						= SPECTRUM_START_LINE + TOTAL_SPECTRUM_HEIGHT

.const MAX_BAR_HEIGHT					= TOP_SPECTRUM_HEIGHT * 8 - 1
.const MAIN_BAR_OFFSET					= MAX_BAR_HEIGHT - 7

//; Color table placed in unused sprite area ($2E00-$2FFF) since this
//; visualizer doesn't use sprites.
.const COLOR_TABLE_SIZE					= MAX_BAR_HEIGHT + 9

//; Voice Waveform colour mode: bar height quantized to 8 brightness levels
//; (MAX_BAR_HEIGHT=39 >> 3 = 0..4) within each waveform family's ramp
.const WAVE_LEVEL_SHIFT					= 3
.const COLOR_TABLE_ADDRESS				= VIC_BANK_ADDRESS + $2E00 //; Within 16k VIC bank

//; The SIDMIRROR_SIZE-byte SID register mirror (runtime-only, rewritten every
//; frame) also lives in the unused sprite area, page-aligned - keeping it (and
//; the shadow build's .align padding) out of the packed code block below the
//; bitmap. It has the whole $2F00 page to itself, so the shadow build's wider
//; $20-per-chip layout fits as-is.
#define SIDREGMIRROR_EXTERNAL
.label sidRegisterMirror				= VIC_BANK_ADDRESS + $2F00

//; Bottom line: song name flush-left; on the right the elapsed timer, then (when a
//; length is known) a "/" and the length flush-right - "MM:SS/MM:SS" in cols 29..39.
//; The movable timer + "/length" layout is CODE_ONLY (the shipped export path); the
//; classic full-binary build uses a fixed flush-right timer with the length at col 29.
//; 1x2 font.
.const TIMER_SCREEN0 = SCREEN0_ADDRESS
.const TIMER_SCREEN1 = SCREEN1_ADDRESS
.const TIMER_DOUBLE_HEIGHT = 1
#if CODE_ONLY
#define TIMER_MOVABLE
.const TIMER_POS = (SONG_TITLE_LINE * 40) + 29          //; with a length: left of "/MM:SS"
.const TIMER_POS_ALONE = (SONG_TITLE_LINE * 40) + 35    //; no length: flush-right
.const SLASH_POS = (SONG_TITLE_LINE * 40) + 34          //; '/' separator
.const LENGTH_POS = (SONG_TITLE_LINE * 40) + 35         //; "MM:SS" length, flush-right
.const TIMER_COLOR = $0c                                //; timer digits: grey (12)
.const LENGTH_COLOR = $0b                               //; length + '/': dark grey (11)
#else
.const TIMER_POS = (SONG_TITLE_LINE * 40) + 35
.const LENGTH_POS = (SONG_TITLE_LINE * 40) + 29
.const TIMER_COLOR = $0b
.const LENGTH_COLOR = $0b
#endif

//; =============================================================================
//; INCLUDES
//; =============================================================================

//; Song-change keys desync the baked FFT stream (it's baked for one subtune), so
//; the baked build locks to the exported song. Live (realtime/shadow) modes keep
//; full song switching.
#if !SPECTROMETER_BAKED
#define INCLUDE_PLUS_MINUS_SONGCHANGE
#define INCLUDE_09ALPHA_SONGCHANGE
#endif
#define INCLUDE_F1_SHOWRASTERTIMINGBAR
#define INCLUDE_SPACE_FASTFORWARD
#define INCLUDE_MUSIC_ANALYSIS
//; Bars follow a simulated SID envelope (attack/decay/sustain/release)
//; instead of snapping to the sustain level - see INC/spectrometer.asm.
//; Tables are placed after the color table (the code block is full).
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
#define SPECTROMETER_ADSR_EXTERNAL_TABLES
#endif
#define SPECTROMETER_NEWEST_NOTE

//; Raster line for music call 0 (below the visible area); the remaining calls
//; are CIA-timer driven and may be interrupted by the logo/spectrometer split
//; IRQ (see INC/multicallirq.asm).
.const MUSIC_SYNC_LINE = 251
//; Raster line for ECM off (EcmOffHandler): the first line below the spectrum,
//; before the frame music call.
.const BAR_COLOUR_LINE = 50 + (SPECTRUM_START_LINE + TOTAL_SPECTRUM_HEIGHT) * 8 + 1
.assert "colour sweep before the music call", BAR_COLOUR_LINE < MUSIC_SYNC_LINE, true
//; Lines a bar's colour may be written on: from BAR_COLOUR_LINE (the first line
//; below the spectrum) round the frame to COLOUR_STOP_LINE, a few lines above
//; the logo split (one bar's writes take a line or two, more across a badline,
//; and run masked, so they must end before the split IRQ is due).
.const SPLIT_RASTERLINE = 50 + (LOGO_HEIGHT * 8)
.const COLOUR_STOP_LINE = SPLIT_RASTERLINE - 2 - 4
//; How far on BarColourSweep tries again when it lands inside a CIA music call.
.const COLOUR_RETRY_LINES = 8

//; =============================================================================
//; SPRITE CURTAIN (static - this player has no other sprite use)
//; The logo/spectrometer split is hidden behind 7 x-expanded border-coloured
//; sprites whose last two rows block the logo's final two raster lines. The
//; whole configuration is baked: X/Y/expand/enable live in the VIC config
//; table, the pointers in the screen tails, and only the colours are set at
//; init (border colour comes from the data block). The split handler fires on
//; the first blocked line and just writes its registers.
//; =============================================================================

//; Bias up one line (SPLIT_RASTERLINE - 2, not - 1): the curtain sprite renders
//; one line below its Y, and the split IRQ's VIC write lands ~1 line late from IRQ
//; latency, so - 1 would leave both 1px low. CURTAIN_TOP_BLOCK_LINE drives the sprite Y AND
//; the split IRQ's $d012 (armed with CURTAIN_TOP_BLOCK_LINE below), so moving it
//; shifts the block and the switch together - the sprite keeps hiding the switch.
.const CURTAIN_TOP_BLOCK_LINE			= SPLIT_RASTERLINE - 2
//; HandOverBuffer's window: below the spectrum and above the logo split,
//; with a few lines' margin for a split or handler that comes late.
.const HANDOVER_FROM = BAR_COLOUR_LINE + 4
.const HANDOVER_TO = CURTAIN_TOP_BLOCK_LINE - 4
.assert "hand-over window", HANDOVER_FROM < 256 && HANDOVER_TO > 55, true
.const CURTAIN_SPRITE_Y					= CURTAIN_TOP_BLOCK_LINE - 19	//; solid rows 19/20 land on the blocked lines
.const CURTAIN_SPRITE_DATA				= VIC_BANK_ADDRESS + $2DC0		//; free 64B between the logo bitmap and the colour table
.const CURTAIN_SPRITE_PTR				= $2DC0 / $40					//; $B7 (bank-relative)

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
//; Static "MM:SS" song length, drawn once at init. In the CODE_ONLY export it sits
//; flush-right with a "/" separator to the timer's right; the legacy full builds draw
//; it just left of the flush-right timer. Only shown when the analysis
//; found a real length (bakedHasLength). The '/' is screen code 47 (the font maps
//; ASCII 32..63 straight through, so it carries that glyph).
lengthChars: .fill 5, $00
DrawSongLength:
    lda bakedHasLength
    bne !show+
    rts
!show:
#if TIMER_MOVABLE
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
#endif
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

//; ECM selector state (see ECM_CHARSET_BANK). A selector is the value of a
//; bar char's top two bits: $c0, $80, $40, $00 for background register 0-3
//; (selEorOf), $00 outside the ECM modes.
previousSelScreen0:         .fill NUM_FREQUENCY_BARS, 255
previousSelScreen1:         .fill NUM_FREQUENCY_BARS, 255
//; The selector of the bar RenderBarsTo is drawing.
barSelEor:                  .byte $00
useECM:                     .byte $00
selByWave:                  .byte $00
ecmCount:                   .byte $00
ecmColours:                 .fill 4, $00
heightSel:                  .fill MAX_BAR_HEIGHT + 1, $00
//; Selector for background registers 0-3
selEorOf:                   .byte $c0, $80, $40, $00
//; Height bands for palettes with more than four colours
heightBand:                 .fill MAX_BAR_HEIGHT + 1, floor(i * 4 / (MAX_BAR_HEIGHT + 1))
//; What the logo split writes to $d011 and $d021: ECM and register 0's
//; colour in the ECM modes, else char mode and the spectrum background.
splitD011:                  .byte $1b
splitD021:                  .byte $00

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
	jsr DrawScreens
	jsr InitializeColors
#if TIMER_MOVABLE
	//; Pick the timer column: flush-right on its own, or shifted left when a "/MM:SS"
	//; length sits to its right. bakedHasLength is $00 in non-baked builds -> flush-right.
	ldx #$01
	lda bakedHasLength
	beq !setFlush+
	ldx #$00
!setFlush:
	stx timerAlone
#endif
	jsr InitTimer
	//; Draw "/MM:SS" when a length was found (bakedHasLength; realtime, shadow
	//; and baked exports alike); DrawSongLength no-ops with no length.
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

	lda #$7b
	sta $d011

	lda BitmapScreenColour
	sta $d021

	jsr VSync

	lda BorderColour
	sta $d020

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

	//; One music frame advanced: keep the baked stream position (bars +
	//; loop wrap) moving at the same accelerated rate - and, in relocated
	//; builds (the only ones that carry the clock), the on-screen timer too.
#if SPECTROMETER_BAKED
	jsr TickBakedFrame
#endif
#if CODE_ONLY
#if SPECTROMETER_BAKED
	lda bakedJustLooped
	beq !noWrap+
	lda #$00
	sta bakedJustLooped
	jsr ResetTimerToLoop
!noWrap:
#endif
	jsr UpdateTimer
#endif
#if !SPECTROMETER_BAKED
	jsr CheckMusicLoop          //; forced song loop tracks fast-forwarded frames too
#endif

	jsr CheckSpaceKey
	lda FastForwardActive
	bne !ffFrameLoop-

	lda borderColor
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

	lda #$00
	sta visualizationUpdateFlag

	lda currentScreenBuffer
	eor #$01
	sta currentScreenBuffer
	//; Usually the beam is below the spectrum by now: hand the buffer over
	//; at once rather than at the next handler.
	jsr HandOverBuffer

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
	ldx #$06							//; curtain sprites match the border
!spriteCol:
	sta $d027, x
	dex
	bpl !spriteCol-
	lda backgroundColor
	sta $d021

	rts

//; =============================================================================
//; INTERRUPT HANDLERS (see INC/multicallirq.asm for the shared scheduler)
//; Three raster events per frame: the frame call at MUSIC_SYNC_LINE (switches
//; the VIC to bitmap mode for the logo at the top of the next frame), the
//; logo/spectrometer split, and ECM off (EcmOffHandler) at BAR_COLOUR_LINE. The split
//; is an "urgent" event: it may interrupt a mid-frame music call, flip the VIC
//; registers and return without affecting playback.
//; =============================================================================

MusicFrameHandler:
	//; Logo-region registers for the top of the next frame. The logo mode
	//; byte (data block $70, written by the exporter's logo conversion)
	//; indexes the $d011/$d016 tables: 0=MC bitmap, 1=hires bitmap,
	//; 2=hires text, 3=MC/mixed text, 4=ECM. $d018 is the same value for
	//; bitmap and charset logos: screen0 + (bitmap $6000 == charset $6000).
	lda #D018_VALUE_BITMAP
	sta $d018
	ldx BitmapMode
	lda LogoD016Table, x
	sta $d016
	lda LogoD011Table, x
	sta $d011
	lda BitmapScreenColour
	sta $d021
	//; Charset-logo globals $d022-$d024 (contiguous at data block $71-$73,
	//; from the conversion; zero for bitmap logos, which ignore them).
	ldx #$02
!logoRegs:
	lda LogoD022, x
	sta $d022, x
	dex
	bpl !logoRegs-

	ldy currentScreenBuffer
	sty shownBuffer
	lda D018Values, y
	ldx useECM
	beq !noEcm+
	lda D018EcmValues, y
!noEcm:
	sta SpectrometerD018 + 1

	//; Armed on the curtain's first blocked line (CURTAIN_TOP_BLOCK_LINE): the
	//; sprites hide both lines, so the handler just writes the registers. Uses the
	//; same const as the sprite Y so the switch and the curtain move together.
	SetNextRasterEvent(CURTAIN_TOP_BLOCK_LINE, SpectrometerDisplayIRQ)
	jmp MusicFrameCall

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
	//; (Colour RAM is swept by UpdateBarColors from a raster event below the
	//; spectrum.)
	inc visualizationUpdateFlag
	jsr UpdateWaveColours

#if SPECTROMETER_BAKED
	//; Refresh the baked targets at the chosen keyframe rate; TickBakedFrame
	//; steps them toward the next keyframe in between for smooth 50 Hz motion.
	jsr TickBakedFrame
#endif

	jsr UpdateBars
#if SPECTROMETER_BAKED
	//; On a stream wrap, re-sync the clock to the loop-point time (not 0:00).
	lda bakedJustLooped
	beq !noReset+
	lda #$00
	sta bakedJustLooped
	jsr ResetTimerToLoop
!noReset:
#endif
	jsr UpdateTimer

	inc frameCounter
	bne !skip+
	inc frame256Counter
!skip:
	rts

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
	lda heightColorTable, x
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
	.for (var line = 0; line < TOTAL_SPECTRUM_HEIGHT; line++) {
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

//; Urgent split: back to char mode for the spectrometer area. Fires on the
//; curtain's first blocked line; the two blocked lines hide the register
//; burst, entry jitter included.
SpectrometerDisplayIRQ:
	lda splitD011
	ldx splitD021
SpectrometerD018:
	ldy #$00
	sta $d011
	stx $d021
	sty $d018
	lda #$08
	sta $d016

	//; ECM's other three bar colours. The row above the spectrum is blank,
	//; and blank cells show the colour RAM in either mode, so these may land
	//; anywhere in it.
	lda useECM
	beq !noEcm+
	lda ecmColours + 1
	sta $d022
	lda ecmColours + 2
	sta $d023
	lda ecmColours + 3
	sta $d024
!noEcm:

	//; Every dynamic colour mode draws in ECM, so no colour RAM needs
	//; sweeping: BarColourSweep, UpdateBarColors and the main loop's fallback
	//; are no longer reached.
	SetNextRasterEvent(BAR_COLOUR_LINE, EcmOffHandler)
	jmp ExitIRQ

//; In the blank row below the spectrum: ECM off and the font back for the
//; title. $d021 goes first, while blank cells still show the colour RAM;
//; outside the ECM modes these writes change nothing.
EcmOffHandler:
	lda spectrometerBgColor
	sta $d021
	lda #$1b
	sta $d011
	ldy currentScreenBuffer
	lda D018Values, y
	sta $d018
	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
	jmp ExitIRQ

//; Below the spectrum: rewrite the colour RAM of every bar whose colour
//; changed. Colour RAM is shared between the two screen buffers, so it can't
//; be double-buffered away; sweeping it from here keeps the writes out of the
//; bars however long the music and analysis take. Interrupts are on again for
//; the sweep, so the music call is never held up by it. If this event has
//; interrupted a CIA music call, sweeping now would hold that call open, and
//; the frame call could then nest into a play that hasn't finished; so retry a
//; few lines on, and leave this frame's sweep to the main loop once that would
//; run into the frame call.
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

//; =============================================================================
//; RENDERING
//; =============================================================================

//; Hands the buffer drawn last to the VIC when the beam is between the
//; spectrum's bottom and its top, as MusicFrameHandler does each frame, so the next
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
	ldx useECM
	beq !noEcm+
	lda D018EcmValues, y
!noEcm:
	sta SpectrometerD018 + 1
!later:
	cli
	rts

RenderBars:
	//; Colour RAM updates live in UpdateBarColors (swept from a raster event
	//; below the spectrum); here we only draw chars into the off-screen buffer.
	lda currentScreenBuffer
	beq !renderScreen1+

	jmp RenderToScreen0

!renderScreen1:
	jmp RenderToScreen1

RenderToScreen0:
	RenderBarsTo(SCREEN0_ADDRESS, previousHeightsScreen0, previousSelScreen0)

RenderToScreen1:
	RenderBarsTo(SCREEN1_ADDRESS, previousHeightsScreen1, previousSelScreen1)

//; One screen buffer's bars: each bar whose height or selector changed since
//; this buffer last had it drawn. The selector picks one of four unrolled
//; chains, each reading a copy of the char map with that selector already
//; applied (barCharMapSel*), so a row is one load and two stores.
.macro RenderBarsTo(screen, previousHeights, previousSel) {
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
	MirrorChain(screen, barCharMapSel40)
	jmp !loop-
!reg0:
	MirrorChain(screen, barCharMapSelC0)
	jmp !loop-
!reg1:
	MirrorChain(screen, barCharMapSel80)
	jmp !loop-
!reg3:
	MirrorChain(screen, barCharMapSel00)
	jmp !loop-
}

//; One bar, both halves, from a char map with the selector applied. Adding 10
//; for the lower half's chars after the selector is the same as before it: the
//; bar chars' low five bits never carry into bits 6-7.
.macro MirrorChain(screen, charMap) {
	clc
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		lda charMap - MAIN_BAR_OFFSET + (line * 8), x
		sta screen + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
		adc #10
		sta screen + ((SPECTRUM_START_LINE + (TOTAL_SPECTRUM_HEIGHT - 1) - line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
}

//; =============================================================================
//; UTILITY FUNCTIONS
//; =============================================================================

DrawScreens:

	ldy #00
!loop:
	.for (var i = 0; i < 4; i++)
	{
		lda BITMAP_COL_DATA + (i * 256), y
		sta $d800 + (i * 256), y
	}
	iny
	bne !loop-

#if CODE_ONLY
	//; Song name LEFT-aligned into cols 0..27 (the right of the line holds the timer
	//; and optional "/length"). The exporter centres the 32-byte name, so skip leading
	//; spaces and copy from the first real character; past the 32-byte name -> spaces.
	ldx #$ff
!lead:
	inx
	cpx #28
	bcs !copy+                  //; window is all spaces -> render blank
	lda SongName, x
	cmp #$20                    //; space (screen code 32)
	beq !lead-
!copy:
	ldy #$00
!cp:
	lda #$20                    //; default: past the name -> space
	cpx #32
	bcs !put+
	lda SongName, x
!put:
	sta SCREEN0_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	sta SCREEN1_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	ora #$80
	sta SCREEN0_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	sta SCREEN1_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	lda songNameColor
	sta $d800 + ((SONG_TITLE_LINE + 0) * 40) + 0, y
	sta $d800 + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	inx
	iny
	cpy #28
	bne !cp-
#else
	//; Classic single-blob build: compact centred-name copy, cols 0..27.
	ldy #27
!loop:
	lda SongName, y
	sta SCREEN0_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	sta SCREEN1_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	ora #$80
	sta SCREEN0_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	sta SCREEN1_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	lda songNameColor
	sta $d800 + ((SONG_TITLE_LINE + 0) * 40) + 0, y
	sta $d800 + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	dey
	bpl !loop-
#endif

	rts

//; InitializeColors - Set up color RAM for static color effect modes
InitializeColors:
	lda spectrometerBgColor
	sta splitD021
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
	//; Set colors for each line of the spectrum (mirrored display)
	.for (var line = 0; line < TOTAL_SPECTRUM_HEIGHT; line++) {
		lda lineGradientColors + line
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !barLoop-
	rts

!columnMode:
	//; Mode 2 (Rainbow Columns): fixed colour per bar column (both mirror halves)
	ldx #NUM_FREQUENCY_BARS - 1
!colLoop:
	lda barGradientColors, x
	.for (var line = 0; line < TOTAL_SPECTRUM_HEIGHT; line++) {
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !colLoop-
	rts

//; ECM setup for the dynamic colour modes (see ECM_CHARSET_BANK).
InitializeECM:
	lda #$01
	sta useECM
	lda #$5b
	sta splitD011

	//; Inverted bar chars: the bar pixels become 0-bits, which show the
	//; background register the code picks.
	ldx #$00
!copy:
	lda CHARSET_ADDRESS + (224 * 8), x
	eor #$ff
	sta ECM_CHARSET_ADDRESS + (32 * 8), x
	inx
	cpx #BAR_STYLE_SIZE_MIRROR
	bne !copy-

	//; Colour RAM over the rows shown in ECM: the spectrum background, which
	//; the 1-bits show.
	lda spectrometerBgColor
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
		lda heightColorTable + (f * 8) + (((MAX_BAR_HEIGHT >> WAVE_LEVEL_SHIFT) + 1) / 2)
		sta ecmColours + f
	}
	jmp !done+
!byHeight:
#endif
	//; Height: the height table's colours in order of first appearance, one
	//; register each, when there are no more than four.
	ldy #$00
!height:
	lda heightColorTable, y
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
	jmp !done+

	//; More than four: four equal height bands, each in the colour at its
	//; middle.
!bands:
	.for (var b = 0; b < 4; b++) {
		lda heightColorTable + floor((2 * b + 1) * (MAX_BAR_HEIGHT + 1) / 8)
		sta ecmColours + b
	}
	ldy #MAX_BAR_HEIGHT
!band:
	ldx heightBand, y
	lda selEorOf, x
	sta heightSel, y
	dey
	bpl !band-
!done:
	lda ecmColours + 0
	sta splitD021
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
	.byte 24, CURTAIN_SPRITE_Y			//; Sprite 0 X,Y (curtain)
	.byte 72, CURTAIN_SPRITE_Y			//; Sprite 1 X,Y
	.byte 120, CURTAIN_SPRITE_Y			//; Sprite 2 X,Y
	.byte 168, CURTAIN_SPRITE_Y			//; Sprite 3 X,Y
	.byte 216, CURTAIN_SPRITE_Y			//; Sprite 4 X,Y
	.byte 264 - 256, CURTAIN_SPRITE_Y	//; Sprite 5 X,Y (past the 256-line)
	.byte 312 - 256, CURTAIN_SPRITE_Y	//; Sprite 6 X,Y (past the 256-line)
	.byte $00, $00						//; Sprite 7 X,Y (unused)
	.byte $60							//; Sprite X MSB (sprites 5+6)
	.byte SKIP_REGISTER					//; D011
	.byte SKIP_REGISTER					//; D012
	.byte SKIP_REGISTER					//; D013
	.byte SKIP_REGISTER					//; D014
	.byte $7f							//; Sprite enable (the 7 curtain sprites)
	.byte $18							//; D016
	.byte $00							//; Sprite Y expand
	.byte D018_VALUE_BITMAP				//; Memory setup
	.byte SKIP_REGISTER					//; D019
	.byte SKIP_REGISTER					//; D01A
	.byte $00							//; Sprite priority (in front)
	.byte $00							//; Sprite multicolor (hires)
	.byte $7f							//; Sprite X expand (48px each = full width)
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

//; Voice Waveform in ECM: each family's register takes the family's ramp
//; colour at a level that follows the height of its newest note's bar
//; (newestBar), so the colours move with the music. The level rises one step
//; every WAVE_RISE_FRAMES frames and falls one a frame, so a fast run of short
//; notes doesn't flash the family to the top of its ramp; a held loud note
//; still gets there. Once a frame; EcmOnHandler shows the colours from the
//; next frame. Placed last so it moves none of the tables above.
.const ZERO_HOLD_FLIPS = 3
.const WAVE_RISE_FRAMES = 4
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
	lda heightColorTable, y
	sta ecmColours, x
	dex
	bpl !register-
	//; Register 0 is $d021, which the logo split loads from splitD021.
	lda ecmColours + 0
	sta splitD021
	rts
familyBit:
	.byte $01, $02, $04, $08

//; =============================================================================
#endif // !GFX_DONOR (code)

//; GRAPHICS (VIC) ASSETS + CPU-read tables (charset, bar chars, colour table,
//; ADSR rates, screens, logo bitmap).
//;
//; A CODE_ONLY build omits the emitted bytes (the exporter places them into a VIC
//; bank) while the code keeps resolving heightColorTable / attackRate* via these
//; address labels (gfx-refs, patched to the chosen bank). Classic builds emit them
//; here.
//; =============================================================================

.label heightColorTable = COLOR_TABLE_ADDRESS
#if !SPECTROMETER_BAKED
.label attackRateLo     = COLOR_TABLE_ADDRESS + COLOR_TABLE_SIZE
.label attackRateHi     = COLOR_TABLE_ADDRESS + COLOR_TABLE_SIZE + 16
#endif

#if !CODE_ONLY

* = CHARSET_ADDRESS "Font"
	.fill min($700, file_charsetData.getSize()), file_charsetData.get(i)

* = CHARSET_ADDRESS + (224 * 8) "Bar Chars"
//; Filled at build time by the web app based on BarStyle selection
	.fill BAR_STYLE_SIZE_MIRROR, $00

* = ECM_CHARSET_ADDRESS + (32 * 8) "ECM Bar Chars"
//; Inverted copies of the bar chars, made by InitializeECM.
	.fill BAR_STYLE_SIZE_MIRROR, $00

//; Curtain sprite: transparent except the last two rows (the 2-line block).
* = CURTAIN_SPRITE_DATA "Curtain Sprite"
	.fill 57, $00
	.fill 6, $ff
	.byte $00

//; Color table (heightColorTable) - filled at build time by the web app.
* = COLOR_TABLE_ADDRESS "Color Table"
	.fill COLOR_TABLE_SIZE, $0b

//; ADSR attack-rate tables. Baked builds have no ADSR simulation, so these (and
//; the attackMs source data) don't exist.
#if !SPECTROMETER_BAKED
* = COLOR_TABLE_ADDRESS + COLOR_TABLE_SIZE "ADSR Attack Rates"
	.fill 16, <min(65535, (MAX_BAR_HEIGHT * 256 * 20) / attackMs.get(i))
	.fill 16, >min(65535, (MAX_BAR_HEIGHT * 256 * 20) / attackMs.get(i))
#endif

* = SCREEN0_ADDRESS "Screen 0"
	.fill LOGO_HEIGHT * 40, $00
	.fill 1000 - (LOGO_HEIGHT * 40), $20
	//; Screen tail (chars 1000+ are never displayed): the logo mode tables
	//; (LogoD011Table / LogoD016Table), pad, then the sprite pointers -
	//; the curtain is static, so they are baked rather than written at init.
	.byte $3b, $3b, $1b, $1b, $5b
	.byte $18, $08, $08, $18, $08
	.fill $400 - 1000 - 10 - 8, $20
	.fill 8, CURTAIN_SPRITE_PTR

* = SCREEN1_ADDRESS "Screen 1"
	.fill LOGO_HEIGHT * 40, $00
	.fill 1000 - (LOGO_HEIGHT * 40), $20
	//; Screen tail: pad + the (static) curtain sprite pointers.
	.fill $400 - 1000 - 8, $20
	.fill 8, CURTAIN_SPRITE_PTR

* = BITMAP_ADDRESS "Bitmap"
	.fill $C80, $00

#endif // !CODE_ONLY

//; =============================================================================
//; END OF FILE
//; =============================================================================