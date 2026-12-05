// =============================================================================
//                         RAISTLIN MIRROR BARS FIRE
//                   Advanced SID Music Spectrum Visualizer
// =============================================================================

//; Memory Map

//; On Load
//; VICBANK + $2800-$29FF : Logo sprites (8 x 64 bytes, a 192x21 picture)
//; VICBANK + $3800-$3AFF : Text font (1x1, read by the CPU only)
//; VICBANK + $3D00-$3DFF : Flame chars
//; VICBANK + $3F00-$3FAF : Bar chars

//; Real-time
//; VICBANK + $2800-$29FF : Logo sprites
//; VICBANK + $2A00-$2BFF : Text sprites (song name, artist, clock)
//; VICBANK + $3000-$33FF : Screen
//; VICBANK + $3800-$3FFF : CharSet

.var LOAD_ADDRESS                   = cmdLineVars.get("loadAddress").asNumber()
.var CODE_ADDRESS                   = cmdLineVars.get("sysAddress").asNumber()
.var DATA_ADDRESS                   = cmdLineVars.get("dataAddress").asNumber()

//; =============================================================================
//; CONFIGURATION CONSTANTS (needed before data block)
//; =============================================================================

.const NUM_FREQUENCY_BARS				= 40
.const TOP_SPECTRUM_HEIGHT				= 9

//; Each half of the screen is 12 char rows: a bar is at most 9 rows tall, which
//; leaves at least 3 rows above it for its flames.
.const HALF_ROWS						= 12
.const TOTAL_ROWS						= HALF_ROWS * 2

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
    .fill $73 - $60, $00                // Reserved bytes $60..$72
textColor:
    .byte $01                           // Byte 115 ($73): colour of the text sprites (default: white)
    .fill DATA_ADDRESS + $75 - *, $00
bakedLastKfFrames:
    .byte $00                           // $75: frames the baked stream's last keyframe lasts (0 = bakedFrameDivisor)
    .fill DATA_ADDRESS + $80 - *, $00   // Pad to data-block offset $80
fireRowColors:                          // $80-$97: colour of each char row, top to bottom (injected at export)
    .fill HALF_ROWS, List().add($09, $09, $02, $02, $08, $08, $0a, $0a, $07, $07, $01, $01).get(i)
    .fill HALF_ROWS, List().add($01, $01, $07, $07, $0a, $0a, $08, $08, $02, $02, $09, $09).get(i)
logoSpriteColors:                       // $98-$9F: colour of each logo sprite, left to right (injected at export)
    .fill 8, $01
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
//; CONFIGURATION CONSTANTS (continued)
//; =============================================================================

.const BAR_INCREASE_RATE				= (TOP_SPECTRUM_HEIGHT * 0.6)
.const BAR_DECREASE_RATE				= (TOP_SPECTRUM_HEIGHT * 0.2)

.eval setSeed(55378008)

.const SCREEN_BANK						= 12
.const CHARSET_BANK						= 7

.const SCREEN_ADDRESS					= VIC_BANK_ADDRESS + (SCREEN_BANK * $400)
.const CHARSET_ADDRESS					= VIC_BANK_ADDRESS + (CHARSET_BANK * $800)
.const LOGO_SPRITES_ADDRESS				= VIC_BANK_ADDRESS + $2800
.const TEXT_SPRITES_ADDRESS				= VIC_BANK_ADDRESS + $2A00

.const D018_VALUE						= (SCREEN_BANK * 16) + (CHARSET_BANK * 2)

.const MAX_BAR_HEIGHT					= TOP_SPECTRUM_HEIGHT * 8 - 1

//; The bars sit against the centre line: bar row 0..8 is half row 3..11.
.const FIRST_BAR_ROW					= HALF_ROWS - TOP_SPECTRUM_HEIGHT

//; Char codes. The flame set is 16 densities (0 = blank) and the same 16
//; upside down for the lower half, 16 codes on, so that ORA #$10 turns one
//; into the other.
.const FLAME_CHAR						= $a0
.const FLAME_CHAR_MIRROR				= FLAME_CHAR + $10
.const BAR_CHAR							= 224
.const BAR_CHAR_MIRROR					= BAR_CHAR + 10
//; A silent bar's one pixel row, kept clear of the flames the tip chars get.
.const BASELINE_CHAR					= BAR_CHAR + 20
.const BASELINE_CHAR_MIRROR				= BAR_CHAR + 21
//; What a cell a falling bar has just left shows until the fire reaches it.
.const VACATED_LEVEL					= 11

//; Fire. Heat is 0..63 per cell; a cell takes the weighted mean of the three
//; cells under it (1:2:1) and cools by FIRE_COOL + heat / FIRE_COOL_DIV.
.const FIRE_HOT							= 63
.const FIRE_COOL						= 8
.const FIRE_COOL_DIV					= 16
//; A bar feeds its flames min(63, FIRE_SEED_FLOOR + height) less up to
//; FIRE_SEED_NOISE at random, so taller bars burn higher. A silent bar feeds 0.
.const FIRE_SEED_FLOOR					= 28
.const FIRE_SEED_NOISE					= $0f
//; Columns worked per frame at most, which sets how fast the fire moves: all 40
//; take four frames. The first FIRE_COLUMNS_MINIMUM of them are worked even
//; when the frame has no time to spare.
.const FIRE_COLUMNS_PER_FRAME			= 10
.const FIRE_COLUMNS_MINIMUM				= 4
//; How much brighter the bottom pixel row of a flame char is than its top one,
//; in flame levels: the dither carries on from one cell into the next.
.const FLAME_CELL_GRADIENT				= 3.0
//; Density of the flames drawn into the empty rows of a bar's tip char.
.const TIP_FLAME_LEVEL					= 13
//; The baked FFT data keeps every band that carries signal near full height,
//; which leaves the flames no room. Its heights go through a curve first:
//; height * FFT_HEIGHT_SCALE * (height / max) ^ (FFT_HEIGHT_GAMMA - 1).
.const FFT_HEIGHT_SCALE					= 0.85
.const FFT_HEIGHT_GAMMA					= 2.5

//; The two sprite bands: 8 unexpanded sprites side by side, centred, one row
//; above the screen (the logo) and one below it (the text).
.const BAND_SPRITES						= 8
.const BAND_X							= 88
.const LOGO_SPRITE_Y					= 29
.const TEXT_SPRITE_Y					= 254
.const LOGO_SPRITE_PTR					= (LOGO_SPRITES_ADDRESS - VIC_BANK_ADDRESS) / 64
.const TEXT_SPRITE_PTR					= (TEXT_SPRITES_ADDRESS - VIC_BANK_ADDRESS) / 64

//; Text band: 24 columns of a 1x1 font. Song name on sprite rows 0-7, and on
//; rows 13-20 the artist on the left with the clock on the right.
.const TEXT_COLS						= BAND_SPRITES * 3
.const TEXT_LINE2_ROW					= 13
.const TIMER_COLS						= 5
.const TIMER_COL						= TEXT_COLS - TIMER_COLS
.const ARTIST_COLS						= TIMER_COL - 1
//; The artist field's last 4 bytes ($4C-$4F) hold the baked loop-end time.
.const ARTIST_FIELD_LENGTH				= 28

//; $d011: 25 rows with the picture 4 lines down, so that the 24 rows in use sit
//; in the middle of the window; the 24-row value is what opens the border.
.const D011_VALUE						= $1f
.const D011_OPEN_BORDER					= $17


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
//; ADSR simulation and the freqtable it uses are dropped.
#if !SPECTROMETER_BAKED
#define SPECTROMETER_ADSR
#endif

//; Raster line for music call 0. This is also the IRQ that opens the lower
//; border, so it has to land between the 24-row and the 25-row bottom-border
//; compares (lines 247 and 251). The remaining calls are CIA-timer driven
//; (see INC/multicallirq.asm).
.const MUSIC_SYNC_LINE = 248
//; Top of the frame: back to 25 rows, and the sprites become the logo.
.const TOP_BORDER_LINE = 4

.import source "../INC/common.asm"
.import source "../INC/keyboard.asm"
.import source "../INC/musicplayback.asm"
.import source "../INC/multicallirq.asm"
.import source "../INC/stablerastersetup.asm"
.import source "../INC/spectrometer.asm"
#if !SPECTROMETER_BAKED
.import source "../INC/freqtable.asm"
#endif
.import source "../INC/linkedwitheffect.asm"
//; Live players wrap the clock at the loop point (baked players reset on the
//; stream wrap instead) - see INC/timer.asm.
#if CODE_ONLY
#if !SPECTROMETER_BAKED
#define TIMER_LOOP_WRAP
#endif
#endif
#define TIMER_EXTERNAL_DRAW
.import source "../INC/timer.asm"

//; =============================================================================
//; FLAME GLYPHS
//; An ordered dither whose density follows the level and rises towards the
//; bottom of the cell. Used for the charset below and for the bar tips.
//; =============================================================================

.var flameDither = List().add(0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5)

.function flameRow(level, y) {
    .var bits = 0
    .if (level > 0) {
        .var intensity = (level + ((y - 3.5) * FLAME_CELL_GRADIENT / 8)) / 16
        .for (var x = 0; x < 8; x++) {
            .var threshold = (flameDither.get(((y & 3) * 4) + (x & 3)) + 0.5) / 16
            .if (intensity > threshold) {
                .eval bits = bits | (128 >> x)
            }
        }
    }
    .return bits
}

//; Graphics-donor build (-define GFX_DONOR): all runtime code is compiled
//; out - the full-bank bin only donates the data block + VIC assets to the
//; relocating exporter, so code size is never capped by the bank layout.
#if !GFX_DONOR

//; =============================================================================
//; DATA
//; =============================================================================

previousHeights:            .fill NUM_FREQUENCY_BARS, 0
#if SPECTROMETER_BAKED
shownHeights:               .fill NUM_FREQUENCY_BARS, 0
fftHeightCurve:             .fill MAX_BAR_HEIGHT + 1, round(MAX_BAR_HEIGHT * FFT_HEIGHT_SCALE * pow(i / MAX_BAR_HEIGHT, FFT_HEIGHT_GAMMA))
#else
.label shownHeights = smoothedHeights
#endif

//; Set by the clock (TimerPlot) when timerChars changed; cleared when drawn.
timerDirty:                 .byte $00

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
	jsr ClearScreen
	jsr InitializeColors
	jsr DrawTextSprites
	jsr SetLogoSprites
	jsr InitTimer
	jsr DrawTimerSprites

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

	lda #D011_VALUE
	sta $d011

	cli

MainLoop:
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

	lda borderColor
	sta $d020
!noFF:

	lda visualizationUpdateFlag
	bne !newFrame+

	//; Between frames: one column of fire, while this frame has any left.
	lda fireColumnsLeft
	beq MainLoop
	dec fireColumnsLeft
	jsr FireStep
	jmp MainLoop

!newFrame:
	lda #$00
	sta visualizationUpdateFlag

    jsr CheckKeyboard

	jsr ApplySmoothing
#if SPECTROMETER_BAKED
	jsr ShapeHeights
#endif

	jsr RenderBars

	//; The first few columns are worked whether or not the next frame is
	//; already due, so a tune that leaves no spare time still has a fire.
	lda #FIRE_COLUMNS_PER_FRAME
	sta fireColumnsLeft
!fire:
	dec fireColumnsLeft
	jsr FireStep
	lda fireColumnsLeft
	cmp #FIRE_COLUMNS_PER_FRAME - FIRE_COLUMNS_MINIMUM + 1
	bcs !fire-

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
	lda backgroundColor
	sta $d021

	rts

//; =============================================================================
//; INTERRUPT HANDLERS (see INC/multicallirq.asm for the shared scheduler)
//; Two raster events per frame: the frame call at MUSIC_SYNC_LINE, which opens
//; the bottom border and turns the sprites into the text band, and the event
//; at TOP_BORDER_LINE, which turns them back into the logo. Both are "urgent":
//; they may interrupt a music call, flip the VIC registers and return.
//; =============================================================================

//; Music call 0, raster-driven once per frame: open the border and bring the
//; text sprites down (urgent VIC writes), then hand over to the shared
//; scheduler.
MusicFrameHandler:
	lda #D011_OPEN_BORDER
	sta $d011

	jsr SetTextSprites

	SetNextRasterEvent(TOP_BORDER_LINE, TopBorderHandler)
	jmp MusicFrameCall

TopBorderHandler:
	//; 25 rows again, or the border would close on line 247 of this frame
	lda #D011_VALUE
	sta $d011

	jsr SetLogoSprites

	//; The text sprites were last shown some thirty lines ago and are not due
	//; again until the bottom border: the one time the clock can be redrawn in
	//; them without the beam catching it half done.
	lda timerDirty
	beq !drawn+
	jsr DrawTimerSprites
!drawn:

	SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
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
	inc visualizationUpdateFlag

	inc frameCounter
	bne !skip+
	inc frame256Counter
!skip:

#if SPECTROMETER_BAKED
	//; Bars are precomputed. TickBakedFrame takes a new keyframe every 1-3
	//; frames (bakedFrameDivisor) and steps the targets toward the next one on
	//; the frames between, so motion stays smooth at the 50 Hz visual rate.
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
	jmp UpdateTimer

//; =============================================================================
//; SPRITE BANDS
//; The sprites' X positions never change (InitializeVIC); the two handlers
//; move all 8 between the top border and the bottom border and give them the
//; other band's data and colours.
//; =============================================================================

SetLogoSprites:
	ldy #LOGO_SPRITE_Y
	.for (var i = 0; i < BAND_SPRITES; i++) {
		sty $d001 + (i * 2)
		lda logoSpriteColors + i
		sta $d027 + i
		lda #LOGO_SPRITE_PTR + i
		sta SCREEN_ADDRESS + $3f8 + i
	}
	rts

SetTextSprites:
	ldy #TEXT_SPRITE_Y
	ldx textColor
	.for (var i = 0; i < BAND_SPRITES; i++) {
		sty $d001 + (i * 2)
		stx $d027 + i
		lda #TEXT_SPRITE_PTR + i
		sta SCREEN_ADDRESS + $3f8 + i
	}
	rts

//; =============================================================================
//; TEXT BAND
//; =============================================================================

//; Address of each text column's byte in the first sprite row.
textColumnLo:   .fill TEXT_COLS, <(TEXT_SPRITES_ADDRESS + (floor(i / 3) * 64) + mod(i, 3))
textColumnHi:   .fill TEXT_COLS, >(TEXT_SPRITES_ADDRESS + (floor(i / 3) * 64) + mod(i, 3))

textBuffer:     .fill TEXT_COLS, $20
alignFieldLength:   .byte $00
alignColumns:       .byte $00

//; Song name on the top line, artist on the bottom line, both from the left.
DrawTextSprites:
	lda #$00
	tax
!clear:
	sta TEXT_SPRITES_ADDRESS, x
	sta TEXT_SPRITES_ADDRESS + $100, x
	inx
	bne !clear-

	lda #32
	sta alignFieldLength
	lda #TEXT_COLS
	sta alignColumns
	lda #<SongName
	ldy #>SongName
	jsr AlignTextLeft
	lda #$00
	jsr DrawTextLine

	lda #ARTIST_FIELD_LENGTH
	sta alignFieldLength
	lda #ARTIST_COLS
	sta alignColumns
	lda #<ArtistName
	ldy #>ArtistName
	jsr AlignTextLeft
	lda #TEXT_LINE2_ROW * 3
	//; falls through

//; Draw textBuffer across the band. A = byte offset of the line's first sprite row.
DrawTextLine:
	sta glyphLine + 1
	ldx #$00
!loop:
	lda textBuffer, x
	jsr DrawGlyph
	inx
	cpx #TEXT_COLS
	bne !loop-
	rts

//; The exporter centres each name in its field. Copy the one at (A = lo,
//; Y = hi) into textBuffer from its first character on, alignColumns at most,
//; and leave the rest of the line blank.
AlignTextLeft:
	sta alignFind + 1
	sta alignCopy + 1
	sty alignFind + 2
	sty alignCopy + 2

	ldx #TEXT_COLS - 1
	lda #$20
!blank:
	sta textBuffer, x
	dex
	bpl !blank-

	ldy #$00
!find:
alignFind:
	lda $ffff, y
	cmp #$20
	bne !found+
	iny
	cpy alignFieldLength
	bne !find-
	rts

!found:
	ldx #$00
!copy:
alignCopy:
	lda $ffff, y
	sta textBuffer, x
	iny
	cpy alignFieldLength
	beq !done+
	inx
	cpx alignColumns
	bne !copy-
!done:
	rts

//; Draw one glyph of the text font. A = screen code, X = text column;
//; the operand at glyphLine is the byte offset of the line's first sprite row.
//; Keeps X.
DrawGlyph:
	pha
	lsr
	lsr
	lsr
	lsr
	lsr
	clc
	adc #>CHARSET_ADDRESS
	sta glyphSource + 2
	pla
	asl
	asl
	asl
	sta glyphSource + 1

	lda textColumnLo, x
	clc
glyphLine:
	adc #$00
	sta glyphTarget + 1
	lda textColumnHi, x
	adc #$00
	sta glyphTarget + 2

	ldy #$00
!row:
glyphSource:
	lda $ffff, y
glyphTarget:
	sta $ffff
	lda glyphTarget + 1
	clc
	adc #3
	sta glyphTarget + 1
	bcc !samePage+
	inc glyphTarget + 2
!samePage:
	iny
	cpy #8
	bne !row-
	rts

//; INC/timer.asm calls this with the new MM:SS in timerChars. Whoever called
//; it, the beam may be on the text sprites, so the drawing is left to
//; TopBorderHandler.
TimerPlot:
	lda #$01
	sta timerDirty
	rts

//; Digits and ':' are screen codes 48-58, so a code times 8 lands in the
//; font's second page.
DrawTimerSprites:
	lda #$00
	sta timerDirty
	.for (var i = 0; i < TIMER_COLS; i++) {
		.var column = TIMER_COL + i
		.var target = TEXT_SPRITES_ADDRESS + (floor(column / 3) * 64) + (TEXT_LINE2_ROW * 3) + mod(column, 3)
		lda timerChars + i
		asl
		asl
		asl
		tax
		.for (var row = 0; row < 8; row++) {
			lda CHARSET_ADDRESS + $100 + row, x
			sta target + (row * 3)
		}
	}
	rts

//; =============================================================================
//; RENDERING
//; =============================================================================

//; Half row of the cell that holds a bar's tip, by bar height.
tipRowOf:       .fill MAX_BAR_HEIGHT + 1, (HALF_ROWS - 1) - floor(i / 8)

//; The char a bar of height h puts in bar row `row` (0 = top). A cell above the
//; tip is one the bar has just left; the silent bar keeps its plain pixel row.
.function barCell(row, h, mirror) {
    .var reach = h - ((TOP_SPECTRUM_HEIGHT - 1 - row) * 8)
    .if (h == 0 && row == TOP_SPECTRUM_HEIGHT - 1) {
        .return mirror ? BASELINE_CHAR_MIRROR : BASELINE_CHAR
    }
    .if (reach < 0) {
        .return (mirror ? FLAME_CHAR_MIRROR : FLAME_CHAR) + VACATED_LEVEL
    }
    .if (reach < 8) {
        .return (mirror ? BAR_CHAR_MIRROR : BAR_CHAR) + 1 + reach
    }
    .return (mirror ? BAR_CHAR_MIRROR : BAR_CHAR) + 9
}

barCellMap:
	.for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
		.fill MAX_BAR_HEIGHT + 1, barCell(row, i, false)
	}
barCellMapMirror:
	.for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
		.fill MAX_BAR_HEIGHT + 1, barCell(row, i, true)
	}

.const BAR_ROW_BYTES = 12

//; Draw the bars that changed, in both halves. A bar whose tip is still in the
//; same cell has only that cell redrawn. One whose tip moved to another row is
//; drawn from the higher of its old and new tips down to the centre line; the
//; cells above the tip belong to the fire, and where a bar has fallen the cells
//; it left are marked for the fire through flameTop.
RenderBars:
	ldy #NUM_FREQUENCY_BARS
!loop:
	dey
	bpl !column+
	rts
!column:
	lda shownHeights, y
	cmp previousHeights, y
	beq !loop-

	ldx previousHeights, y
	sta previousHeights, y
	stx barOldHeight
	lda tipRowOf, x
	ldx previousHeights, y
	cmp tipRowOf, x
	beq !tipOnly+
	bcs !enter+

	cmp flameTop + 1, y
	bcs !marked+
	sta flameTop + 1, y
!marked:
	ldx barOldHeight
!enter:
	lda barEntryLo, x
	sta !chain+ + 1
	lda barEntryHi, x
	sta !chain+ + 2
	ldx previousHeights, y
!chain:
	jmp $ffff

!tipOnly:
	lda barTipEntryLo, x
	sta !tip+ + 1
	lda barTipEntryHi, x
	sta !tip+ + 2
!tip:
	jmp $ffff

BarRows:
	.for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
		lda barCellMap + (row * (MAX_BAR_HEIGHT + 1)), x
		sta SCREEN_ADDRESS + ((FIRST_BAR_ROW + row) * 40), y
		lda barCellMapMirror + (row * (MAX_BAR_HEIGHT + 1)), x
		sta SCREEN_ADDRESS + ((TOTAL_ROWS - 1 - FIRST_BAR_ROW - row) * 40), y
	}
	jmp !loop-
	.errorif (* - BarRows) != (TOP_SPECTRUM_HEIGHT * BAR_ROW_BYTES) + 3, "BAR_ROW_BYTES does not match the unrolled bar rows"

//; The same rows, each on its own.
.const BAR_TIP_ROW_BYTES = BAR_ROW_BYTES + 3
BarTipRows:
	.for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
		lda barCellMap + (row * (MAX_BAR_HEIGHT + 1)), x
		sta SCREEN_ADDRESS + ((FIRST_BAR_ROW + row) * 40), y
		lda barCellMapMirror + (row * (MAX_BAR_HEIGHT + 1)), x
		sta SCREEN_ADDRESS + ((TOTAL_ROWS - 1 - FIRST_BAR_ROW - row) * 40), y
		jmp !loop-
	}
	.errorif (* - BarTipRows) != TOP_SPECTRUM_HEIGHT * BAR_TIP_ROW_BYTES, "BAR_TIP_ROW_BYTES does not match the single bar rows"

barOldHeight:   .byte $00

//; Where to enter the rows above, by the height whose tip row to start at.
.function barTipRow(h) {
    .return TOP_SPECTRUM_HEIGHT - 1 - floor(h / 8)
}
barEntryLo:     .fill MAX_BAR_HEIGHT + 1, <(BarRows + (barTipRow(i) * BAR_ROW_BYTES))
barEntryHi:     .fill MAX_BAR_HEIGHT + 1, >(BarRows + (barTipRow(i) * BAR_ROW_BYTES))
barTipEntryLo:  .fill MAX_BAR_HEIGHT + 1, <(BarTipRows + (barTipRow(i) * BAR_TIP_ROW_BYTES))
barTipEntryHi:  .fill MAX_BAR_HEIGHT + 1, >(BarTipRows + (barTipRow(i) * BAR_TIP_ROW_BYTES))

//; =============================================================================
//; FIRE
//;
//; A heat map of the upper half, one byte per cell (0..FIRE_HOT) with a guard
//; column each side. A bar's tip cell and the cells under it hold the heat the
//; bar feeds its flames; the cells above the tip are flame. FireStep works on
//; one column: it takes each flame cell from the three cells under it, from the
//; top down, so that it reads the row below before that row changes, and writes
//; the cell's char into both halves of the screen.
//;
//; flameTop is the top row of each column that holds any heat (HALF_ROWS when
//; the column is cold). Heat rises one row a step, so a column is worked from
//; one row above the lowest flameTop of itself and its neighbours: the cold
//; cells above that are never touched.
//; =============================================================================

.const HEAT_STRIDE = NUM_FREQUENCY_BARS + 2

heat:           .fill HALF_ROWS * HEAT_STRIDE, 0
flameTop:       .fill HEAT_STRIDE, HALF_ROWS

//; Indexed by the mean of the three cells below.
coolTable:      .fill FIRE_HOT + 1, max(0, i - FIRE_COOL - floor(i / FIRE_COOL_DIV))
flameCharTable: .fill FIRE_HOT + 1, FLAME_CHAR + floor(max(0, i - FIRE_COOL - floor(i / FIRE_COOL_DIV)) / 4)

seedTable:      .fill MAX_BAR_HEIGHT + 1, i == 0 ? 0 : min(FIRE_HOT, FIRE_SEED_FLOOR + i)

//; Columns are visited 17 apart, so the picture never updates as a sweep.
fireOrder:      .fill NUM_FREQUENCY_BARS, mod(i * 17, NUM_FREQUENCY_BARS)
fireOrderIndex: .byte $00
//; Columns still to work before the next frame (see MainLoop).
fireColumnsLeft:    .byte $00

fireRandom:     .fill 256, floor(random() * 256)
fireRandomIndex:    .byte $00

fireTip:        .byte $00
fireStart:      .byte $00
fireSeed:       .byte $00
fireNoise:      .byte $00

.const OPCODE_RTS = $60
.const OPCODE_LDA_ABSY = $b9

FireStep:
	ldx fireOrderIndex
	ldy fireOrder, x
	inx
	cpx #NUM_FREQUENCY_BARS
	bcc !noWrap+
	ldx #$00
!noWrap:
	stx fireOrderIndex

	inc fireRandomIndex
	ldx fireRandomIndex
	lda fireRandom, x
	and #FIRE_SEED_NOISE
	sta fireNoise

	ldx shownHeights, y
	lda tipRowOf, x
	sta fireTip
	lda seedTable, x
	sec
	sbc fireNoise
	bcs !seeded+
	lda #$00
!seeded:
	sta fireSeed

	//; A = the lowest flameTop of this column and its two neighbours
	lda flameTop + 0, y
	cmp flameTop + 1, y
	bcc !left+
	lda flameTop + 1, y
!left:
	cmp flameTop + 2, y
	bcc !right+
	lda flameTop + 2, y
!right:

	//; Nothing burning here or next door, and nothing to light it: leave it
	cmp #HALF_ROWS
	bcc !burning+
	ldx fireSeed
	bne !burning+
	rts
!burning:

	//; First row to work: one above that, but no lower than the cell over the tip
	cmp fireTip
	bcc !above+
	lda fireTip
!above:
	tax
	beq !top+
	dex
!top:
	stx fireStart

	//; Feed: the tip cell and everything under it
	ldx fireTip
	lda feedEntryLo, x
	sta !feed+ + 1
	lda feedEntryHi, x
	sta !feed+ + 2
	lda fireSeed
!feed:
	jsr $ffff

	//; Flames: rows fireStart to fireTip - 1. The unrolled rows run on to the
	//; bottom, so the row at the tip is made to return for this one call.
	ldx fireTip
	lda fireRowLo, x
	sta !close+ + 1
	sta !reopen+ + 1
	lda fireRowHi, x
	sta !close+ + 2
	sta !reopen+ + 2
	lda #OPCODE_RTS
!close:
	sta $ffff
	ldx fireStart
	lda fireRowLo, x
	sta !flames+ + 1
	lda fireRowHi, x
	sta !flames+ + 2
!flames:
	jsr $ffff
	lda #OPCODE_LDA_ABSY
!reopen:
	sta $ffff

	//; New flameTop: the first row from fireStart down that holds any heat
	ldx fireStart
	lda scanEntryLo, x
	sta !scan+ + 1
	lda scanEntryHi, x
	sta !scan+ + 2
!scan:
	jmp $ffff

.const FEED_ROW_BYTES = 3
FeedRows:
	.for (var row = FIRST_BAR_ROW; row < HALF_ROWS; row++) {
		sta heat + (row * HEAT_STRIDE) + 1, y
	}
	rts
feedEntryLo:    .fill HALF_ROWS, <(FeedRows + (max(0, i - FIRST_BAR_ROW) * FEED_ROW_BYTES))
feedEntryHi:    .fill HALF_ROWS, >(FeedRows + (max(0, i - FIRST_BAR_ROW) * FEED_ROW_BYTES))

.const FIRE_ROW_BYTES = 29
FireRows:
	.for (var row = 0; row < HALF_ROWS - 1; row++) {
		lda heat + ((row + 1) * HEAT_STRIDE) + 0, y
		adc heat + ((row + 1) * HEAT_STRIDE) + 2, y
		lsr
		adc heat + ((row + 1) * HEAT_STRIDE) + 1, y
		lsr
		tax
		lda coolTable, x
		sta heat + (row * HEAT_STRIDE) + 1, y
		lda flameCharTable, x
		sta SCREEN_ADDRESS + (row * 40), y
		ora #FLAME_CHAR_MIRROR - FLAME_CHAR
		sta SCREEN_ADDRESS + ((TOTAL_ROWS - 1 - row) * 40), y
	}
	.errorif (* - FireRows) != (HALF_ROWS - 1) * FIRE_ROW_BYTES, "FIRE_ROW_BYTES does not match the unrolled fire rows"
	//; Where a bar with its tip on the bottom row closes the rows
	lda heat, y
	rts
fireRowLo:      .fill HALF_ROWS, <(FireRows + (i * FIRE_ROW_BYTES))
fireRowHi:      .fill HALF_ROWS, >(FireRows + (i * FIRE_ROW_BYTES))

.const SCAN_ROW_BYTES = 5
ScanRows:
	.for (var row = 0; row < HALF_ROWS; row++) {
		lda heat + (row * HEAT_STRIDE) + 1, y
		bne ScanHits + (row * SCAN_ROW_BYTES)
	}
	lda #HALF_ROWS
	sta flameTop + 1, y
	rts
ScanHits:
	.for (var row = 0; row < HALF_ROWS; row++) {
		lda #row
		jmp ScanDone
	}
ScanDone:
	sta flameTop + 1, y
	rts
scanEntryLo:    .fill HALF_ROWS, <(ScanRows + (i * SCAN_ROW_BYTES))
scanEntryHi:    .fill HALF_ROWS, >(ScanRows + (i * SCAN_ROW_BYTES))

//; =============================================================================
//; UTILITY FUNCTIONS
//; =============================================================================

//; A blank screen, then every bar silent: its pixel row either side of the
//; centre line.
ClearScreen:
	ldy #$00
	lda #FLAME_CHAR
!loop:
	.for (var i = 0; i < 4; i++)
	{
		sta SCREEN_ADDRESS + (i * 256), y
	}
	iny
	bne !loop-

	ldy #NUM_FREQUENCY_BARS - 1
!loop:
	lda #BASELINE_CHAR
	sta SCREEN_ADDRESS + ((HALF_ROWS - 1) * 40), y
	lda #BASELINE_CHAR_MIRROR
	sta SCREEN_ADDRESS + (HALF_ROWS * 40), y
	dey
	bpl !loop-
	rts

//; Bars and flames take their colour from the char row they are on.
InitializeColors:
	ldx #NUM_FREQUENCY_BARS - 1
!loop:
	.for (var row = 0; row < TOTAL_ROWS; row++) {
		lda fireRowColors + row
		sta $d800 + (row * 40), x
	}
	dex
	bmi !done+
	jmp !loop-
!done:
	rts

#if SPECTROMETER_BAKED
//; Put this frame's bar heights through the FFT curve.
ShapeHeights:
	ldy #NUM_FREQUENCY_BARS - 1
!loop:
	ldx smoothedHeights, y
	lda fftHeightCurve, x
	sta shownHeights, y
	dey
	bpl !loop-
	rts
#endif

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
	.for (var i = 0; i < BAND_SPRITES; i++) {
		.byte <(BAND_X + (i * 24)), $00	//; Sprite X,Y
	}
	.byte $80							//; Sprite X MSB: sprite 7 is at X = 256
	.byte SKIP_REGISTER					//; D011
	.byte SKIP_REGISTER					//; D012
	.byte SKIP_REGISTER					//; D013
	.byte SKIP_REGISTER					//; D014
	.byte $ff							//; Sprite enable
	.byte $08							//; D016
	.byte $00							//; Sprite Y expand
	.byte D018_VALUE					//; Memory setup
	.byte SKIP_REGISTER					//; D019
	.byte SKIP_REGISTER					//; D01A
	.byte $00							//; Sprite priority
	.byte $00							//; Sprite multicolor
	.byte $00							//; Sprite X expand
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

//; =============================================================================
#endif // !GFX_DONOR (code)

//; GRAPHICS (VIC) ASSETS - sprites, screens, charset. A CODE_ONLY build omits
//; these (the exporter places them in a VIC bank). Classic builds emit them here.
//; =============================================================================

#if !CODE_ONLY

* = LOGO_SPRITES_ADDRESS "Logo Sprites"
//; Filled at build time by the web app from the logo picture
	.fill BAND_SPRITES * 64, $00

* = TEXT_SPRITES_ADDRESS "Text Sprites"
	.fill BAND_SPRITES * 64, $00

* = SCREEN_ADDRESS "Screen"
	.fill $400, $00

* = CHARSET_ADDRESS "Font"
//; Filled at build time by the web app based on the Font selection
	.fill $300, $00

* = CHARSET_ADDRESS + (FLAME_CHAR * 8) "Flame Chars"
	.for (var level = 0; level < 16; level++) {
		.fill 8, flameRow(level, i)
	}
	.for (var level = 0; level < 16; level++) {
		.fill 8, flameRow(level, 7 - i)
	}

* = CHARSET_ADDRESS + (BAR_CHAR * 8) "Bar Chars"
//; BAR_CHAR + 1 + n is a bar's tip: n + 1 solid pixel rows with flames above
//; them, so that a bar's fire starts on the bar and not at the next cell
//; boundary. BAR_CHAR + 9 is the solid cell below the tip. The same ten upside
//; down follow for the lower half, then the silent bar's single pixel row.
//; Reserved to the end of the bank: the last byte is what the VIC shows in the
//; opened borders, so it has to stay 0.
	.fill 8, $00
	.for (var tip = 0; tip < 8; tip++) {
		.fill 8, i >= 7 - tip ? $ff : flameRow(TIP_FLAME_LEVEL, i)
	}
	.fill 8, $ff
	.fill 8, $00
	.for (var tip = 0; tip < 8; tip++) {
		.fill 8, i <= tip ? $ff : flameRow(TIP_FLAME_LEVEL, 7 - i)
	}
	.fill 8, $ff
	.fill 8, i == 7 ? $ff : $00
	.fill 8, i == 0 ? $ff : $00
	.fill $800 - ((BASELINE_CHAR_MIRROR + 1) * 8), $00

#endif // !CODE_ONLY

//; =============================================================================
//; END OF FILE
//; =============================================================================
