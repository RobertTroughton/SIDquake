// =============================================================================
//                                 WATERFALL
//        Spectrum bars in front of a scrolling sprite spectrogram, under a logo
// =============================================================================

//; Screen, top to bottom
//;   rows  0-10 : logo (bitmap or charset; 10 art rows and a clear row)
//;   rows 11-12 : song name and clock, 1x2 font
//;   rows 14-24 : the waterfall - rows of 7 x-expanded multicolour sprites,
//;                behind the characters, scrolling up a line a frame
//;   rows 17-24 : the bars, in front of it
//;
//; VIC bank
//;   +$0200-$07FF : waterfall sprite rows 0-2 (7 sprites each, page aligned)
//;   +$0800-$0BFF : screen B0 (its first 448 bytes are waterfall sprite row 3)
//;   +$0C00-$0FFF : screen B1 (its first 448 bytes are waterfall sprite row 4)
//;   +$2000-$2DBF : logo bitmap, or the logo's charset
//;   +$2DC0-$2DFF : curtain sprite
//;   +$3000-$33FF : screen A0 (logo screen data on load)
//;   +$3400-$37FF : screen A1 (logo colour data on load)
//;   +$3800-$3FFF : charset, bar characters from +$3F00
//;
//; +$1000-$1FFF is left empty. In bank 3 it is the RAM under the I/O registers,
//; where the live analysis plays the tune's SID writes; in bank 2 the VIC reads
//; the character ROM there. +$0000-$01FF is left to the donor build's data block.
//;
//; There is no classic single-blob build: only CODE_ONLY (the code) and
//; GFX_DONOR (the VIC assets) assemble.

.var LOAD_ADDRESS                   = cmdLineVars.get("loadAddress").asNumber()
.var CODE_ADDRESS                   = cmdLineVars.get("sysAddress").asNumber()
.var DATA_ADDRESS                   = cmdLineVars.get("dataAddress").asNumber()

//; =============================================================================
//; CONFIGURATION CONSTANTS (needed before data block)
//; =============================================================================

.const NUM_FREQUENCY_BARS				= 40
.const LOGO_HEIGHT						= 11
.const TOP_SPECTRUM_HEIGHT				= 8
//; The exporter's "waterlogo" row gradient is this many bytes longer than the
//; bars are tall (RaistlinBarsWithLogo's reflection rows); the data block keeps
//; room for them so the two players share one layout.
.const GRADIENT_PADDING					= 3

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
    .fill TOP_SPECTRUM_HEIGHT + GRADIENT_PADDING, $0b  // Bytes 97-107 ($61-$6B): Line gradient colors
songNameColor:
    .byte $01                           // $6C: Song name text color (default: white)
spectrometerBgColor:
    .byte $00                           // Byte ($6D): Spectrometer background color (user-editable)
    .fill DATA_ADDRESS + $75 - *, $00
bakedLastKfFrames:
    .byte $00                           // $75: frames the baked stream's last keyframe lasts (0 = bakedFrameDivisor)
heatColors:
    .byte $00, $00, $00                 // $76-$78: waterfall colours, coolest first (all zero = the built-in ramp)
    .fill DATA_ADDRESS + $80 - *, $00   // Pad to data-block offset $80
barGradientColors:                      // $80-$A7: per-bar colours (colorEffectMode 2, injected at export)
    .fill NUM_FREQUENCY_BARS, $00
    .fill DATA_ADDRESS + $100 - *, $00  // Fill rest of reserved space

* = CODE_ADDRESS "Main Code"

#if !GFX_DONOR
    jmp Initialize

//; Height -> colour lookup, filled at export by the web app. Right after the
//; entry jump, so the config's colorTableAddress can name a fixed address.
heightToColor:
	.fill (TOP_SPECTRUM_HEIGHT * 8) + 8, $0b
#endif

//; Graphics VIC bank, decoupled from the code load address (see
//; CODE_ONLY_GUIDE.md). CODE_ONLY takes an optional :gfxBank= override so the
//; reloc tooling can shift the graphics bank on its own.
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

.const BAR_INCREASE_RATE				= ceil(TOP_SPECTRUM_HEIGHT * 1.3)
.const BAR_DECREASE_RATE				= ceil(TOP_SPECTRUM_HEIGHT * 0.2)

.const SONG_TITLE_LINE					= 11
.const SPECTRUM_START_LINE				= 25 - TOP_SPECTRUM_HEIGHT

.eval setSeed(55378008)

//; Memory configuration
.const DD00Value                        = 3 - VIC_BANK
.const DD02Value                        = 60 + VIC_BANK

.const SCREEN_A0_BANK					= 12	//; +$3000-$33FF
.const SCREEN_A1_BANK					= 13	//; +$3400-$37FF
.const SCREEN_B0_BANK					= 2		//; +$0800-$0BFF
.const SCREEN_B1_BANK					= 3		//; +$0C00-$0FFF
.const CHARSET_BANK						= 7		//; +$3800-$3EFF and +$3F00-$3FFF
.const BITMAP_BANK						= 1		//; +$2000-$2DBF
.const CURTAIN_SPRITE_INDEX				= $B7	//; +$2DC0-$2DFF

//; Calculated addresses
.const BITMAP_ADDRESS					= VIC_BANK_ADDRESS + (BITMAP_BANK * $2000)
.const SCREEN_A0_ADDRESS				= VIC_BANK_ADDRESS + (SCREEN_A0_BANK * $400)
.const SCREEN_A1_ADDRESS				= VIC_BANK_ADDRESS + (SCREEN_A1_BANK * $400)
.const SCREEN_B0_ADDRESS				= VIC_BANK_ADDRESS + (SCREEN_B0_BANK * $400)
.const SCREEN_B1_ADDRESS				= VIC_BANK_ADDRESS + (SCREEN_B1_BANK * $400)
.const BITMAP_COL_DATA					= SCREEN_A1_ADDRESS //; on load, the logo's colour data sits in screen A1
.const CHARSET_ADDRESS					= VIC_BANK_ADDRESS + (CHARSET_BANK * $800)
.const CURTAIN_SPRITE_ADDRESS			= VIC_BANK_ADDRESS + (CURTAIN_SPRITE_INDEX * $40)

//; VIC register values
.const D018_VALUE_A0					= (SCREEN_A0_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_A1					= (SCREEN_A1_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_B0					= (SCREEN_B0_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_B1					= (SCREEN_B1_BANK * 16) + (CHARSET_BANK * 2)
.const D018_VALUE_BITMAP				= (SCREEN_A0_BANK * 16) + (BITMAP_BANK * 8)

//; Calculated bar values
.const MAX_BAR_HEIGHT					= TOP_SPECTRUM_HEIGHT * 8 - 1
.const MAIN_BAR_OFFSET					= MAX_BAR_HEIGHT - 7
.const COLOR_TABLE_SIZE					= MAX_BAR_HEIGHT + 9

//; Voice Waveform colour mode: bar height quantized to 8 brightness levels
//; (MAX_BAR_HEIGHT=63 >> 3 = 0..7) within each waveform family's ramp
.const WAVE_LEVEL_SHIFT					= 3

//; Song name flush-left on the title line; on the right the elapsed timer then
//; (when a length is known) a "/" and the song length flush-right - i.e.
//; "MM:SS/MM:SS" in cols 29..39. Without a length the timer alone sits
//; flush-right at 35..39. Both screens of the A pair carry it; the B pair is
//; never displayed above row 14.
.const TIMER_SCREEN0 = SCREEN_A0_ADDRESS
.const TIMER_SCREEN1 = SCREEN_A1_ADDRESS
#define TIMER_MOVABLE
.const TIMER_POS = (SONG_TITLE_LINE * 40) + 29          //; with a length: left of "/MM:SS"
.const TIMER_POS_ALONE = (SONG_TITLE_LINE * 40) + 35    //; no length: flush-right
.const SLASH_POS = (SONG_TITLE_LINE * 40) + 34          //; '/' separator
.const LENGTH_POS = (SONG_TITLE_LINE * 40) + 35         //; "MM:SS" length, flush-right
.const TIMER_COLOR = $0c                                //; timer digits: grey (12)
.const LENGTH_COLOR = $0b                               //; length + '/': dark grey (11)
.const TIMER_DOUBLE_HEIGHT = 1

//; =============================================================================
//; WATERFALL GEOMETRY
//;
//; The picture is a ring of WF_RING_ROWS rows of sprites. It never moves in
//; memory: every frame the rows are displayed one raster line higher, the line
//; that reaches WF_TOP is erased and a new one is drawn at WF_BOTTOM. A row
//; that has left the top comes back, empty, as the bottom row.
//;
//; A sprite's 21 lines hold 7 time slices of 2 lit lines and a blank one. The
//; blank line after every slice is what makes the row switch safe: all seven
//; sprite pointers change in one $d018 write (two screens with the same
//; characters, alternate rows of sprites take their pointers from alternate
//; screens), and that write may land anywhere in the two raster lines either
//; side of a blank line. Two lines, because one of them can be a badline.
//; =============================================================================

.const WF_SPRITES						= 7
.const WF_SPRITE_LINES					= 21
.const WF_BOTTOM						= 250			//; last raster line of text row 24
.const WF_HEIGHT						= 85
.const WF_TOP							= WF_BOTTOM - WF_HEIGHT + 1
.const WF_RING_ROWS						= ceil((WF_HEIGHT + WF_SPRITE_LINES - 1) / WF_SPRITE_LINES)
.const WF_BOTTOM_ROW					= floor((WF_HEIGHT - 1) / WF_SPRITE_LINES)

//; The bottom line of the window is always line `phase` of display row
//; WF_BOTTOM_ROW, and all WF_RING_ROWS rows are always on screen.
.errorif mod(WF_HEIGHT - 1, WF_SPRITE_LINES) != 0, "WF_HEIGHT must be a multiple of 21, plus 1"
.errorif WF_BOTTOM_ROW != WF_RING_ROWS - 1, "the bottom row must be the last of the ring"

//; Raster lines before a row's first line at which its IRQ is armed. The
//; handler needs about three lines (7 sprites take 17 cycles of every line, a
//; badline 40 more) and may be entered two late.
.const WF_IRQ_LEAD						= 7

//; In-bank offsets of the ring's rows. Rows 3 and 4 are the tops of screens B0
//; and B1, which are never displayed above text row 14.
.var wfRowOffsets = List().add($0200, $0400, $0600, $0800, $0c00)
.errorif WF_RING_ROWS != wfRowOffsets.size(), "one in-bank address per ring row"
.function wfRowAddress(row) {
	.return VIC_BANK_ADDRESS + wfRowOffsets.get(mod(row, WF_RING_ROWS))
}

//; Where the trail changes on its way up, in raster lines above WF_BOTTOM.
.const WF_COOL_AT_1						= 46
.const WF_COOL_AT_2						= 66
.const WF_THIN_AT						= 78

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
//; In baked mode the bar heights come from a precomputed FFT stream.
#if !SPECTROMETER_BAKED
#define SPECTROMETER_ADSR
#endif

//; Raster line for music call 0 (below the visible area); the remaining calls
//; are CIA-timer driven and may be interrupted by the display's raster events
//; (see INC/multicallirq.asm).
.const MUSIC_SYNC_LINE = 251
.const SPLIT_RASTERLINE = 50 + (LOGO_HEIGHT * 8)

//; =============================================================================
//; SPRITE CURTAIN
//; The logo/text split is hidden behind the 7 sprites, as in
//; RaistlinBarsWithLogo: in the bottom border they become a full-width,
//; border-coloured hires curtain whose 2 solid rows block the logo's final two
//; raster lines; the split handler then hands them to the waterfall. X and
//; x-expansion are the same in both roles.
//; =============================================================================

.const CURTAIN_TOP_BLOCK_LINE			= SPLIT_RASTERLINE - 2
.const CURTAIN_SPRITE_Y					= CURTAIN_TOP_BLOCK_LINE - 19	//; solid rows 19/20 land on the blocked lines

//; The waterfall's top row can start 20 lines above WF_TOP, and the sprites
//; are the curtain until SPLIT_RASTERLINE.
.errorif WF_TOP - WF_SPRITE_LINES < SPLIT_RASTERLINE + 4, "the waterfall starts before the curtain has passed"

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

//; Graphics-donor build (-define GFX_DONOR): all runtime code is compiled
//; out - the bank image only donates the VIC assets to the relocating exporter.
#if !GFX_DONOR

//; Live players wrap the clock at the loop point (baked players reset on the
//; stream wrap instead) - see INC/timer.asm.
#if !SPECTROMETER_BAKED
#define TIMER_LOOP_WRAP
#endif
.import source "../INC/timer.asm"

//; Static "/MM:SS" song length, drawn once at init flush-right, with a "/" separator
//; just left of it (the timer sits left of the "/"). Only shown when the analysis
//; found a real length (bakedHasLength); otherwise the timer alone sits flush-right
//; and nothing is drawn here. Same 1x2 digit glyphs as the timer; the '/' is screen
//; code 47 (the font maps ASCII 32..63 straight through, so it carries the glyph).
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
	jsr InitWaterfall

	//; Pick the timer column: flush-right on its own, or shifted left when a song
	//; length ("/MM:SS") will sit to its right.
	ldx #$01
	lda bakedHasLength
	beq !setFlush+
	ldx #$00
!setFlush:
	stx timerAlone
	jsr InitTimer
	jsr DrawSongLength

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

	lda BitmapScreenColour
	sta $d021

	jsr VSync

	lda BorderColour
	sta $d020

	jsr InitMultiCallIRQ
	StartRasterEvents(MUSIC_SYNC_LINE, MusicFrameHandler)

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
	//; loop wrap) and the on-screen timer moving at the same accelerated rate.
#if SPECTROMETER_BAKED
	jsr TickBakedFrame
	lda bakedJustLooped
	beq !noWrap+
	lda #$00
	sta bakedJustLooped
	jsr ResetTimerToLoop
!noWrap:
#endif
	jsr UpdateTimer
#if !SPECTROMETER_BAKED
	jsr CheckMusicLoop          //; forced song loop tracks fast-forwarded frames too
#endif

	jsr CheckSpaceKey
	lda FastForwardActive
	bne !ffFrameLoop-

	lda borderColor
	sta $d020
!noFF:

	lda visualizationUpdateFlag
	beq MainLoop

	jsr ApplySmoothing
	jsr RenderBars

	lda #$00
	sta visualizationUpdateFlag

	lda currentScreenBuffer
	eor #$01
	sta currentScreenBuffer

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
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d027 + i					//; the curtain is border-coloured
	}
	lda backgroundColor
	sta $d021

	rts

//; =============================================================================
//; INTERRUPT HANDLERS (see INC/multicallirq.asm for the shared scheduler)
//; Raster events per frame: the frame call at MUSIC_SYNC_LINE (logo registers
//; for the top of the next frame, sprites to curtain duty), the logo/text
//; split, and one per row of waterfall sprites after the first. All but the
//; frame call are "urgent": they may interrupt a music call, write their
//; registers and return without affecting playback.
//; =============================================================================

MusicFrameHandler:
	//; Logo-region registers for the top of the next frame. The logo mode
	//; byte (data block $70, written by the exporter's logo conversion)
	//; indexes the $d011/$d016 tables: 0=MC bitmap, 1=hires bitmap,
	//; 2=hires text, 3=MC/mixed text, 4=ECM. $d018 is the same value for
	//; bitmap and charset logos: screen A0 + (bitmap +$2000 == charset +$2000).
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

	//; Sprites to curtain duty: hires, in front of the logo, border-coloured.
	//; The waterfall's bottom row may still be displaying; from this line on
	//; it is under the border.
	lda #$00
	sta $d01c
	sta $d01b
	lda borderColor
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d027 + i
	}
	lda #CURTAIN_SPRITE_Y
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d001 + (i * 2)
	}
	//; In both A screens: the logo fetches through A0, and the split's $d018
	//; puts the frame's A screen on show under the curtain's blocked lines.
	lda #CURTAIN_SPRITE_INDEX
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta SCREEN_A0_ADDRESS + $3f8 + i
		sta SCREEN_A1_ADDRESS + $3f8 + i
	}

	//; The screen pair the next frame shows.
	ldy currentScreenBuffer
	sty wfBuffer
	lda D018ValuesA, y
	sta wfD018A
	lda D018ValuesB, y
	sta wfD018B

	//; Armed on the curtain's first blocked line (CURTAIN_TOP_BLOCK_LINE): the
	//; sprites hide both lines, so the handler just writes the registers.
	SetNextRasterEvent(CURTAIN_TOP_BLOCK_LINE, WaterfallSplitIRQ)

	//; The scroll steps here, not in FrameCall: every row IRQ of a frame then
	//; reads one scroll position, and a tune whose frame work overruns the
	//; frame cannot hold the picture still. The beam is in the border, and no
	//; raster event or timer call is due while it runs.
	jsr AdvanceWaterfall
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
	//; Dynamic ("pulsing") colours first: colour RAM is shared between the
	//; screen buffers, so it can't be double-buffered away. Starting the
	//; $d800 writes here - right after the frame music call, with the beam
	//; still in the bottom border - races the beam so the sweep finishes long
	//; before the raster re-enters the spectrum area. Music timing is safe:
	//; mid-frame music calls nest into this work instead of waiting for it.
	jsr UpdateBarColors

	inc visualizationUpdateFlag

#if SPECTROMETER_BAKED
	//; Refresh the baked targets at the chosen keyframe rate; UpdateBars
	//; interpolates the held targets between keyframes for smooth 50 Hz motion.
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

	ldy #NUM_FREQUENCY_BARS
!colorLoop:
	dey
	bmi !done+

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
	beq !colorLoop-
	sta previousColors, y

	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
	jmp !colorLoop-

!done:
	rts

//; Stores X, X+1 .. into the 7 sprite pointers of `screen`.
.macro WriteSpritePointers(screen) {
	.for (var i = 0; i < WF_SPRITES; i++) {
		stx screen + $3f8 + i
		.if (i != WF_SPRITES - 1) {
			inx
		}
	}
}

//; Arms the raster event for display row `row` (1 and up) of the waterfall.
.macro ArmWaterfallRow(row, handler) {
	lda #(WF_TOP + (row * WF_SPRITE_LINES) - WF_IRQ_LEAD)
	sec
	sbc wfPhase
	sta $d012
	lda #<handler
	sta RasterEventVector + 1
	lda #>handler
	sta RasterEventVector + 2
}

//; Urgent split: back to char mode below the logo. Fires on the curtain's
//; first blocked line; the two blocked lines hide the register burst (any
//; entry jitter included), then the sprites become the waterfall's top row.
WaterfallSplitIRQ:
	lda #$1b
	ldx spectrometerBgColor
	ldy wfD018A
	sta $d011
	stx $d021
	sty $d018
	lda #$08
	sta $d016

	//; The curtain rows are still displaying while the handler runs; rewriting
	//; the sprites under them would tear the block.
	WaitUntilRasterLine(SPLIT_RASTERLINE + 1)

	lda #$7f
	sta $d01c							//; multicolour
	sta $d01b							//; behind the characters
	lda wfMidColor
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d027 + i
	}

	lda #(WF_TOP - 1)
	sec
	sbc wfPhase
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d001 + (i * 2)
	}

	//; No sprite is displaying, so the top row's pointers can go straight
	//; into the screen on show.
	ldy wfRingTop
	ldx wfRowPointers, y
	lda wfBuffer
	bne !buffer1+
	WriteSpritePointers(SCREEN_A0_ADDRESS)
	jmp !armed+
!buffer1:
	WriteSpritePointers(SCREEN_A1_ADDRESS)
!armed:

	ArmWaterfallRow(1, WaterfallRow1IRQ)
	jmp ExitIRQ

//; One handler per row of sprites after the first. Odd rows take their
//; pointers from the B screen of the pair, even rows from the A screen.
.macro WaterfallRowIRQ(row, last, nextHandler) {
	//; This row's Y. The row above started long ago, so its sprites no longer
	//; compare against Y.
	lda #(WF_TOP + (row * WF_SPRITE_LINES) - 1)
	sec
	sbc wfPhase
	.for (var i = 0; i < WF_SPRITES; i++) {
		sta $d001 + (i * 2)
	}

	//; Its pointers, into the screen that is not on show.
	ldy wfRingTop
	ldx wfRowPointers + row, y
	.if (mod(row, 2) == 1) {
		lda wfBuffer
		bne !buffer1+
		WriteSpritePointers(SCREEN_B0_ADDRESS)
		jmp !written+
	!buffer1:
		WriteSpritePointers(SCREEN_B1_ADDRESS)
	!written:
		ldy wfD018B
	} else {
		lda wfBuffer
		bne !buffer1+
		WriteSpritePointers(SCREEN_A0_ADDRESS)
		jmp !written+
	!buffer1:
		WriteSpritePointers(SCREEN_A1_ADDRESS)
	!written:
		ldy wfD018A
	}

	//; Switch screens once the row above has fetched its last lit line.
	lda #(WF_TOP + (row * WF_SPRITE_LINES) - 2)
	sec
	sbc wfPhase
	sta !compare+ + 1
!wait:
	lda $d012
!compare:
	cmp #$00
	bcc !wait-
	sty $d018

	.if (!last) {
		ArmWaterfallRow(row + 1, nextHandler)
		jmp ExitIRQ
	} else {
		SetNextRasterEvent(MUSIC_SYNC_LINE, MusicFrameHandler)
		//; Arming a line the beam has already left would cost the frame its
		//; play call, so run it from here instead.
		lda $d012
		cmp #MUSIC_SYNC_LINE + 1
		bcs !late+
		jmp ExitIRQ
	!late:
		jmp MusicFrameHandler
	}
}

.errorif WF_RING_ROWS != 5, "one WaterfallRowIRQ per ring row after the first"
WaterfallRow1IRQ:	WaterfallRowIRQ(1, false, WaterfallRow2IRQ)
WaterfallRow2IRQ:	WaterfallRowIRQ(2, false, WaterfallRow3IRQ)
WaterfallRow3IRQ:	WaterfallRowIRQ(3, false, WaterfallRow4IRQ)
WaterfallRow4IRQ:	WaterfallRowIRQ(4, true, MusicFrameHandler)

//; =============================================================================
//; RENDERING
//; =============================================================================

//; Draws one changed bar into both screens of a pair.
.macro RenderBarPair(screenA, screenB, previousHeights) {
	ldy #NUM_FREQUENCY_BARS
!loop:
	dey
	bpl !continue+
	rts
!continue:

	lda smoothedHeights, y
	cmp previousHeights, y
	beq !loop-
	sta previousHeights, y
	tax

	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		lda barCharacterMap - MAIN_BAR_OFFSET + (line * 8), x
		sta screenA + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
		sta screenB + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), y
	}
	jmp !loop-
}

RenderBars:
	//; Colour RAM updates live in UpdateBarColors (called from FrameCall so
	//; they race the beam from the bottom border); here we only draw chars
	//; into the off-screen pair.
	lda currentScreenBuffer
	beq !renderPair1+
	jmp RenderToPair0
!renderPair1:
	jmp RenderToPair1

RenderToPair0:	RenderBarPair(SCREEN_A0_ADDRESS, SCREEN_B0_ADDRESS, previousHeightsPair0)
RenderToPair1:	RenderBarPair(SCREEN_A1_ADDRESS, SCREEN_B1_ADDRESS, previousHeightsPair1)

//; =============================================================================
//; WATERFALL
//; =============================================================================

InitWaterfall:
	//; Heat colours from the data block; an export that sets none leaves all
	//; three zero and gets the built-in ramp.
	ldx #$02
	lda heatColors + 0
	ora heatColors + 1
	ora heatColors + 2
	bne !haveColors+
!defaults:
	lda defaultHeatColors, x
	sta heatColors, x
	dex
	bpl !defaults-
!haveColors:
	lda heatColors + 0
	sta $d025
	lda heatColors + 1
	sta wfMidColor
	lda heatColors + 2
	sta $d026

	lda #$00
	tay
!clear:
	.for (var row = 0; row < WF_RING_ROWS; row++) {
		sta wfRowAddress(row), y
		sta wfRowAddress(row) + (WF_SPRITES * 64) - $100, y
	}
	iny
	bne !clear-

	//; The B screens show from text row 14 down, and start as empty as the
	//; A screens the exporter loaded.
	lda #$20
	ldy #$00
!blank:
	sta SCREEN_B0_ADDRESS + (14 * 40), y
	sta SCREEN_B0_ADDRESS + 1000 - $100, y
	sta SCREEN_B1_ADDRESS + (14 * 40), y
	sta SCREEN_B1_ADDRESS + 1000 - $100, y
	iny
	bne !blank-
	rts

defaultHeatColors: .byte $06, $04, $0a

//; Scrolls the waterfall one line: erases the line that leaves the top of the
//; window, draws the new line at the bottom from the bar heights, and changes
//; the lines that cross the cooling points. Called once a frame from
//; MusicFrameHandler, below the picture and with interrupts off.
AdvanceWaterfall:
	ldx wfRingTop
	ldy wfPhase
	iny
	cpy #WF_SPRITE_LINES
	bne !stepped+
	ldy #$00
	inx
	cpx #WF_RING_ROWS
	bne !stepped+
	ldx #$00
!stepped:
	stx wfNewTop
	sty wfNewPhase

	//; Line phase - 1 of the top row is now above the window.
	tya
	beq !clipped+
	lda wfLineKind - 1, y
	bmi !clipped+
	lda wfRowPages, x
	ldx wfLineOffset - 1, y
	jsr RingClearLine
!clipped:

	//; Line phase of the bottom row is now the window's last line.
	ldy wfNewPhase
	lda wfLineKind, y
	bmi !drawn+
	bne !secondLine+
	jsr BuildHeatLine0
	jmp !store+
!secondLine:
	jsr BuildHeatLine1
!store:
	ldx wfNewTop
	lda wfRowPages + WF_BOTTOM_ROW, x
	ldy wfNewPhase
	ldx wfLineOffset, y
	jsr RingStoreLine
!drawn:

	CoolWaterfallAt(WF_COOL_AT_1, coolTable, coolTable)
	CoolWaterfallAt(WF_COOL_AT_2, coolTable, coolTable)
	CoolWaterfallAt(WF_THIN_AT, thinTable0, thinTable1)

	lda wfNewTop
	sta wfRingTop
	lda wfNewPhase
	sta wfPhase
	rts

//; Maps the line `above` raster lines over WF_BOTTOM through one of two
//; tables, by which of a slice's two lit lines it is.
.macro CoolWaterfallAt(above, table0, table1) {
	.var distance = WF_HEIGHT - 1 - above			//; raster lines below WF_TOP
	.var row = floor(distance / WF_SPRITE_LINES)
	.var line = mod(distance, WF_SPRITE_LINES)
	ldx #row
	lda wfNewPhase
	clc
	adc #line
	cmp #WF_SPRITE_LINES
	bcc !sameRow+
	sbc #WF_SPRITE_LINES
	inx
!sameRow:
	tay
	lda wfLineKind, y
	bmi !skip+
	beq !firstLine+
	lda #>table1
	bne !table+
!firstLine:
	lda #>table0
!table:
	sta wfMapTablePage
	txa
	clc
	adc wfNewTop
	tax
	lda wfRowPages, x
	ldx wfLineOffset, y
	ldy wfMapTablePage
	jsr RingMapLine
!skip:
}

//; The three line routines take the ring row's page in A and the line's byte
//; offset within a sprite (line * 3) in X, and patch that page into their
//; own operands: sprites 0-3 of a row are in its first page, 4-6 in its second.

//; Zeroes one line of a ring row.
RingClearLine:
	.for (var n = 0; n < 12; n++) {
		sta RingClearStores + (n * 3) + 2
	}
	clc
	adc #$01
	.for (var n = 12; n < 21; n++) {
		sta RingClearStores + (n * 3) + 2
	}
	lda #$00
RingClearStores:
	.for (var sprite = 0; sprite < WF_SPRITES; sprite++) {
		.for (var byte = 0; byte < 3; byte++) {
			sta wfRowAddress(0) + (sprite * 64) + byte, x
		}
	}
	rts

//; Copies wfLineBuffer into one line of a ring row.
RingStoreLine:
	.for (var n = 0; n < 12; n++) {
		sta RingStoreCopies + (n * 6) + 5
	}
	clc
	adc #$01
	.for (var n = 12; n < 21; n++) {
		sta RingStoreCopies + (n * 6) + 5
	}
RingStoreCopies:
	.for (var sprite = 0; sprite < WF_SPRITES; sprite++) {
		.for (var byte = 0; byte < 3; byte++) {
			lda wfLineBuffer + (sprite * 3) + byte
			sta wfRowAddress(0) + (sprite * 64) + byte, x
		}
	}
	rts

//; Maps one line of a ring row through the page-aligned table whose page is in Y.
RingMapLine:
	.for (var sprite = 0; sprite < 4; sprite++) {
		sta RingMapSprites + (sprite * 9) + 2
		sta RingMapSprites + (sprite * 9) + 8
	}
	clc
	adc #$01
	.for (var sprite = 4; sprite < WF_SPRITES; sprite++) {
		sta RingMapSprites + (sprite * 9) + 2
		sta RingMapSprites + (sprite * 9) + 8
	}
	tya
	.for (var sprite = 0; sprite < WF_SPRITES; sprite++) {
		sta RingMapSprites + (sprite * 9) + 5
	}
	lda #$03
	sta wfMapBytesLeft
RingMapSprites:
	.for (var sprite = 0; sprite < WF_SPRITES; sprite++) {
		ldy wfRowAddress(0) + (sprite * 64), x
		lda coolTable, y
		sta wfRowAddress(0) + (sprite * 64), x
	}
	inx
	dec wfMapBytesLeft
	bne RingMapSprites
	rts

//; One sprite line from the bar heights: a nibble (two 4px-wide multicolour
//; pixels) per bar, so 6 bars to a sprite and 2 to a byte.
.macro BuildHeatLine(highNibbles, lowNibbles) {
	.for (var n = 0; n < NUM_FREQUENCY_BARS / 2; n++) {
		ldy smoothedHeights + (n * 2)
		lda highNibbles, y
		ldy smoothedHeights + (n * 2) + 1
		ora lowNibbles, y
		sta wfLineBuffer + n
	}
	rts
}

BuildHeatLine0:	BuildHeatLine(heatHigh0, heatLow0)
BuildHeatLine1:	BuildHeatLine(heatHigh1, heatLow1)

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

	//; Song name LEFT-aligned into cols 0..27 (the right of the line holds the timer
	//; and optional "/length"). The exporter centres the 32-byte name, so skip the
	//; leading spaces and copy from the first real character; past the 32-byte name we
	//; write spaces. Longer names are truncated at 28 columns.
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
	sta SCREEN_A0_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	sta SCREEN_A1_ADDRESS + (SONG_TITLE_LINE * 40) + 0, y
	ora #$80
	sta SCREEN_A0_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	sta SCREEN_A1_ADDRESS + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	lda songNameColor
	sta $d800 + ((SONG_TITLE_LINE + 0) * 40) + 0, y
	sta $d800 + ((SONG_TITLE_LINE + 1) * 40) + 0, y
	inx
	iny
	cpy #28
	bne !cp-

	rts

//; InitializeColors - Set up color RAM for static color effect modes
InitializeColors:
	//; Modes 0 (Height) and 3 (Voice Waveform) = dynamic, nothing to init
	lda colorEffectMode
	beq !done+
	cmp #3
	beq !done+

	cmp #2
	beq !columnMode+

	//; Mode 1 (Fixed Gradient) - per-row colours
	ldx #NUM_FREQUENCY_BARS - 1
!barLoop:
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		lda lineGradientColors + line
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !barLoop-
!done:
	rts

!columnMode:
	//; Mode 2 (Rainbow Columns): one fixed colour per bar column
	ldx #NUM_FREQUENCY_BARS - 1
!colLoop:
	lda barGradientColors, x
	.for (var line = 0; line < TOP_SPECTRUM_HEIGHT; line++) {
		sta $d800 + ((SPECTRUM_START_LINE + line) * 40) + ((40 - NUM_FREQUENCY_BARS) / 2), x
	}
	dex
	bpl !colLoop-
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
	.for (var i = 0; i < 8; i++) {
		.byte <(24 + (i * 48)), CURTAIN_SPRITE_Y	//; Sprite X,Y: 48px apart, x-expanded
	}
	.byte $60							//; Sprite X MSB (sprites 5 and 6)
	.byte SKIP_REGISTER					//; D011
	.byte SKIP_REGISTER					//; D012
	.byte SKIP_REGISTER					//; D013
	.byte SKIP_REGISTER					//; D014
	.byte $7f							//; Sprite enable (7 sprites: 0-6)
	.byte $18							//; D016
	.byte $00							//; Sprite Y expand
	.byte D018_VALUE_BITMAP				//; Memory setup
	.byte SKIP_REGISTER					//; D019
	.byte SKIP_REGISTER					//; D01A
	.byte $00							//; Sprite priority
	.byte $00							//; Sprite multicolor
	.byte $7f							//; Sprite X expand (7 sprites: 0-6)
	.byte $00							//; Sprite-sprite collision
	.byte $00							//; Sprite-background collision
	.byte SKIP_REGISTER					//; Border color - loaded from data block
	.byte SKIP_REGISTER					//; Background color - loaded from data block
	.byte $00, $00						//; Extra colors
	.byte $00, $00, $00					//; Sprite extra colors
	.byte $00, $00, $00, $00			//; Sprite colors 0-3
	.byte $00, $00, $00, $00			//; Sprite colors 4-7
VICConfigEnd:

//; Logo-region $d011/$d016, indexed by the logo mode byte (data block $70):
//; 0=MC bitmap, 1=hires bitmap, 2=hires text, 3=MC/mixed text, 4=ECM.
LogoD011Table:				.byte $3b, $3b, $1b, $1b, $5b
LogoD016Table:				.byte $18, $08, $08, $18, $08

//; =============================================================================
//; DATA SECTION - Animation State
//; =============================================================================

visualizationUpdateFlag:	.byte $00
frameCounter:				.byte $00
frame256Counter:			.byte $00
currentScreenBuffer:		.byte $00

previousHeightsPair0:		.fill NUM_FREQUENCY_BARS, $ff
previousHeightsPair1:		.fill NUM_FREQUENCY_BARS, $ff
previousColors:				.fill NUM_FREQUENCY_BARS, $ff

D018ValuesA:				.byte D018_VALUE_A0, D018_VALUE_A1
D018ValuesB:				.byte D018_VALUE_B0, D018_VALUE_B1

//; =============================================================================
//; DATA SECTION - Waterfall
//; =============================================================================

wfPhase:					.byte $00		//; raster lines the top row has scrolled above WF_TOP (0-20)
wfRingTop:					.byte $00		//; ring row displayed as the top row
wfNewPhase:					.byte $00
wfNewTop:					.byte $00
wfBuffer:					.byte $00		//; screen pair on show this frame
wfD018A:					.byte D018_VALUE_A0
wfD018B:					.byte D018_VALUE_B0
wfMidColor:					.byte $00
wfMapTablePage:				.byte $00
wfMapBytesLeft:				.byte $00
wfLineBuffer:				.fill WF_SPRITES * 3, $00

//; Per ring row, twice over so "top + display row" needs no wrap.
wfRowPages:					.fill WF_RING_ROWS * 2, >wfRowAddress(i)
wfRowPointers:				.fill WF_RING_ROWS * 2, (wfRowAddress(i) & $3fff) / 64

//; Per sprite line: which of a slice's lit lines it is (0, 1), or $ff for the
//; blank line after them; and its byte offset within the sprite.
wfLineKind:					.fill WF_SPRITE_LINES, mod(i, 3) == 2 ? $ff : mod(i, 3)
wfLineOffset:				.fill WF_SPRITE_LINES, i * 3

//; Heat: a bar's height picks one of seven 2x2 patterns of multicolour pixels,
//; each pixel off (0) or one of three colours, coolest (1) to hottest (3). The
//; pixel value is the sprite's bit pair, so cooling a pixel is subtracting 1.
.var heatPatterns = List().add(
	List().add(0, 0,  0, 0),
	List().add(1, 0,  0, 1),
	List().add(1, 1,  1, 1),
	List().add(2, 1,  1, 2),
	List().add(2, 2,  2, 2),
	List().add(3, 2,  2, 3),
	List().add(3, 3,  3, 3))
.var heatThresholds = List().add(1, 5, 12, 22, 34, 46)
.function heatLevel(height) {
	.var level = 0
	.for (var i = 0; i < heatThresholds.size(); i++) {
		.if (height >= heatThresholds.get(i)) .eval level = i + 1
	}
	.return level
}
.function heatNibble(height, line) {
	.var pattern = heatPatterns.get(heatLevel(height))
	.return (pattern.get(line * 2) * 4) + pattern.get((line * 2) + 1)
}

heatHigh0:					.fill MAX_BAR_HEIGHT + 1, heatNibble(i, 0) * 16
heatLow0:					.fill MAX_BAR_HEIGHT + 1, heatNibble(i, 0)
heatHigh1:					.fill MAX_BAR_HEIGHT + 1, heatNibble(i, 1) * 16
heatLow1:					.fill MAX_BAR_HEIGHT + 1, heatNibble(i, 1)

//; Byte -> byte maps for RingMapLine, page aligned (it patches only the page).
.function coolByte(value) {
	.var result = 0
	.for (var pixel = 0; pixel < 4; pixel++) {
		.var heat = (value >> (pixel * 2)) & 3
		.if (heat > 0) .eval result = result | ((heat - 1) << (pixel * 2))
	}
	.return result
}

.align $100
coolTable:					.fill 256, coolByte(i)				//; every pixel one step cooler
thinTable0:					.fill 256, i & %11001100			//; every other pixel off,
thinTable1:					.fill 256, i & %00110011			//; staggered between a slice's two lines

//; =============================================================================
//; DATA SECTION - Display Mapping
//; =============================================================================

//; Clamp padding sized to the actual index range: main bars index
//; [-MAIN_BAR_OFFSET .. MAX_BAR_HEIGHT] relative to barCharacterMap.
	.fill MAIN_BAR_OFFSET, 224
barCharacterMap:
	.fill 8, 225 + i
	.fill MAX_BAR_HEIGHT - 7, 233

//; =============================================================================
#endif // !GFX_DONOR (code)

//; GRAPHICS (VIC) ASSETS
//;
//; A CODE_ONLY build omits them; the exporter composes them from the graphics
//; manifest, the font, the bar style and the logo into a VIC bank.
//; =============================================================================

#if !CODE_ONLY

//; Drawn at runtime: InitWaterfall clears the ring and blanks the B screens.
* = wfRowAddress(0) "Waterfall Sprites"
	.fill 3 * $200, $00

* = SCREEN_B0_ADDRESS "Screen B0"
	.fill $400, $00

* = SCREEN_B1_ADDRESS "Screen B1"
	.fill $400, $00

* = BITMAP_ADDRESS "Bitmap"
	.fill LOGO_HEIGHT * 40 * 8, $00

* = CURTAIN_SPRITE_ADDRESS "Curtain Sprite"
	.fill 57, $00						//; rows 0-18 transparent
	.fill 6, $ff						//; rows 19-20 solid - the 2-line block
	.byte $00

* = SCREEN_A0_ADDRESS "Screen A0"
	.fill LOGO_HEIGHT * 40, $00
	.fill $400 - (LOGO_HEIGHT * 40), $20

* = SCREEN_A1_ADDRESS "Screen A1"
	.fill LOGO_HEIGHT * 40, $00
	.fill $400 - (LOGO_HEIGHT * 40), $20

//; Filled at build time by the web app from the Font selection
* = CHARSET_ADDRESS "Font"
	.fill $700, $00

* = CHARSET_ADDRESS + (224 * 8) "Bar Chars"
//; Filled at build time by the web app based on BarStyle selection
	.fill BAR_STYLE_SIZE_WATER, $00

#endif // !CODE_ONLY

//; =============================================================================
//; END OF FILE
//; =============================================================================
