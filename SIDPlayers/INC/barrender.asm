//; =============================================================================
//;                          BAR RENDERER MODULE
//;      Drawing and colouring for the four Raistlin bar players
//; =============================================================================
//;
//; RenderBars draws the bars into the hidden one of the two screens and queues
//; the bars whose colour changed; CommitBarColours writes the queued colours to
//; colour RAM once that screen is the one on show.
//;
//; A bar is redrawn only from its old top to its new one: the rows above both
//; are blank and the rows below both are full, in this buffer already. Each
//; buffer has two unrolled chains, one working down from the old top (a falling
//; bar) and one up from it (a rising bar), entered through a jump table and
//; left as soon as the row holding the new top is written.
//;
//; Colour RAM is shared by the two screens, so it can't be double-buffered.
//; CommitBarColours writes whole columns, only while the beam is outside the
//; spectrum, and only after the hand-over of the buffer they belong to. What
//; doesn't fit before the beam comes round stays queued.
//;
//; The player defines, before importing this:
//;   NUM_FREQUENCY_BARS, TOP_SPECTRUM_HEIGHT, MAX_BAR_HEIGHT, SPECTRUM_START_LINE
//;   BAR_ROWS             text rows the spectrum takes, both halves or water included
//;   SCREEN0_ADDRESS, SCREEN1_ADDRESS, BAR_COLOUR_LINE, COLOUR_STOP_LINE
//;   WAVE_LEVEL_SHIFT     bar height to waveform ramp level
//;   barColourTable       label: colour by height, or by family * 8 + level
//;   currentScreenBuffer  label
//;   previousHeightsScreen0/1, barColour, colourQueue, colourQueued
//;                        labels: 40 bytes each
//; and either #define BARS_MIRRORED, or BOTTOM_SPECTRUM_HEIGHT and
//; REFLECTION_SHIFT (bar height to reflection height).

#importonce

#if !GFX_DONOR

.const BAR_CHAR_BLANK = 224
.const BAR_CHAR_FIRST = 225         //; 225..232: 1 to 8 pixels high
.const BAR_CHAR_FULL = 233
.const MIRROR_CHARS = 10            //; lower-half chars follow the upper ones
//; Water chars: one set per buffer, so the reflection's dither alternates.
.const WATER_CHARS = 10
.const BAR_COLUMN = (40 - NUM_FREQUENCY_BARS) / 2

.assert "the bars are whole char rows", MAX_BAR_HEIGHT, TOP_SPECTRUM_HEIGHT * 8 - 1

#if BAR_PEAK_CAPS
//; Peak caps (optional: #define BAR_PEAK_CAPS). Each bar carries a cap at the
//; highest it has been: held CAP_HOLD frames, then falling half a cell every
//; CAP_STEP frames until the bar meets it. It moves and is drawn in half cells,
//; as one of two chars (a line in the lower or upper half), and only in cells
//; above the bar's top one, so it never shares a cell with the bar. The chars
//; look the same upside down, so the mirrored half uses them too. They are two
//; the 1x2 font can't use (the lower half of char 126 would be a bar char).
//; Chars 254 and 255 are not free: in VIC bank 3 the charset's last bytes are
//; the CPU vectors.
.const CAP_HOLD = 14
.const CAP_STEP = TOP_SPECTRUM_HEIGHT > 8 ? 2 : 4
.const CAP_CHAR = 126
.const CAP_SLOTS = TOP_SPECTRUM_HEIGHT * 2     //; half cells, from the bottom; 0 = no cap
#endif

.function BarChar(i) {
	.return i < 0 ? BAR_CHAR_BLANK : (i < 8 ? BAR_CHAR_FIRST + i : BAR_CHAR_FULL)
}
.function BarCell(screen, row) {
	.return screen + (SPECTRUM_START_LINE + row) * 40 + BAR_COLUMN
}

//; Keeps the next `size` bytes inside one page: indexed reads there never pay
//; for a page crossing, and an indirect jump's vector is never split.
.macro KeepInPage(size) {
	.if (floor(* / 256) != floor((* + size - 1) / 256)) {
		.align 256
	}
}

RenderBars:
#if BAR_PEAK_CAPS
	//; One time for the whole redraw: the frame call can land inside it.
	lda frameCounter
	sta capNow
#endif
	lda currentScreenBuffer
	beq !screen1+
	jmp RenderToScreen0
!screen1:
	jmp RenderToScreen1

RenderToScreen0:
Render0: RenderBarsTo(0, SCREEN0_ADDRESS, previousHeightsScreen0)
RenderToScreen1:
Render1: RenderBarsTo(1, SCREEN1_ADDRESS, previousHeightsScreen1)

//; One screen buffer's bars: smooth each bar with its neighbours, redraw what
//; moved since this buffer was last drawn, and queue its colour if it changed.
.macro RenderBarsTo(buffer, screen, previousHeights) {
	ldy #NUM_FREQUENCY_BARS - 1
!loop:
	clc
	lda barHeights + 0, y
	ldx barHeights - 1, y
	adc neighbourSmoothVals, x
	ldx barHeights + 1, y
	adc neighbourSmoothVals, x
	ldx barHeights - 2, y
	adc neighbourSmoothVals2, x
	ldx barHeights + 2, y
	adc neighbourSmoothVals2, x
	cmp #MAX_BAR_HEIGHT
	bcc !inRange+
	lda #MAX_BAR_HEIGHT
!inRange:
	cmp previousHeights, y
	beq !same+
	ldx previousHeights, y
	sta previousHeights, y
	bcs !rise+

	lda fallEntry, x
	sta fallJump + 1
	ldx previousHeights, y
fallJump:
	jmp (fallVectors)

!same:
	tax
#if BAR_PEAK_CAPS
	jmp caps
#else
	jmp colour
#endif

!rise:
	lda riseEntry, x
	sta riseJump + 1
	ldx previousHeights, y
riseJump:
	jmp (riseVectors)

	//; X = new height throughout. The carry is known all along: clear on the
	//; way down (each cpx that carries on found X below its limit), set on the
	//; way up, and the mirrored half's char offset is added with it.
fall: .for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
	draw:
		BarRow(screen, row, 0)
		.if (row < TOP_SPECTRUM_HEIGHT - 1) {
			cpx #(TOP_SPECTRUM_HEIGHT - 1 - row) * 8
			bcs drawn
		}
	}
drawn:
#if !BARS_MIRRORED
	.for (var line = 0; line < BOTTOM_SPECTRUM_HEIGHT; line++) {
		lda reflectionChars + (line * (8 << REFLECTION_SHIFT)), x
		sta BarCell(screen, TOP_SPECTRUM_HEIGHT + BOTTOM_SPECTRUM_HEIGHT - 1 - line), y
	}
#endif

#if BAR_PEAK_CAPS
	//; Moves the bar's cap and redraws it if its cell changed. The bar is drawn
	//; by now: a cap it has risen over is gone, one still above it has to be
	//; blanked. X = the bar's height, kept.
caps:
	lda capOwnCell, x
	cmp capSlot, y
	bcc !above+
	//; The bar's top is in the cap's cell or over it: the cap rides on it, unseen.
	lda capAtHeight, x
	sta capSlot, y
	lda capNow
	adc #CAP_HOLD - 1				//; carry set
	sta capDue, y
!hidden:
	lda drawnCap, y
	beq !done+
	lda #$00
	jmp redrawCap
!above:
	lda capNow
	sec
	sbc capDue, y
	bpl !fall+
	lda capSlot, y
!drawn:
	cmp drawnCap, y
	beq !done+
	jmp redrawCap
	//; One half cell a redraw; the next is due from when this one was.
!fall:
	lda capDue, y
	clc
	adc #CAP_STEP
	sta capDue, y
	lda capSlot, y
	sec
	sbc #$01
	sta capSlot, y
	cmp capOwnCell, x
	beq !hidden-
	bne !drawn-
!done:
capDone:
#endif

	//; The fixed colour modes overwrite this instruction with a jmp to
	//; `next` (InitBarRenderer).
colour:
#if !SPECTROMETER_BAKED
	lda colourLevel, x
	ora barWaveMap, y
	tax
#endif
	lda barColourTable, x
	cmp barColour, y
	beq next
	sta barColour, y
	lda colourQueued, y
	bne next
	ldx colourQueueLength
	tya
	sta colourQueue, x
	inx
	stx colourQueueLength
	txa
	sta colourQueued, y
next:
	dey
	bmi !done+
	jmp !loop-
!done:
	rts

rise: .for (var i = 0; i < TOP_SPECTRUM_HEIGHT; i++) {
	draw:
		BarRow(screen, TOP_SPECTRUM_HEIGHT - 1 - i, 1)
		.if (i < TOP_SPECTRUM_HEIGHT - 1) {
			cpx #(i + 1) * 8
			bcc !drawn+
		}
	}
!drawn:
	jmp drawn

skipColour:
	jmp next

#if BAR_PEAK_CAPS
	//; A = the cap's new half cell, 0 for none. Old caps at or below the bar's
	//; top cell were drawn over by the bar.
redrawCap:
	stx capTop
	sta capNew
	lda capOwnCell, x
	cmp drawnCap, y
	bcs !draw+						//; also no old cap: it is 0
	ldx drawnCap, y
	CapCell(rowLo, rowHi, 0, BAR_CHAR_BLANK)
#if BARS_MIRRORED
	CapCell(mirrorLo, mirrorHi, 0, BAR_CHAR_BLANK + MIRROR_CHARS)
#endif
!draw:
	ldx capNew
	txa
	sta drawnCap, y
	beq !restore+
	CapCell(rowLo, rowHi, 1, 0)
#if BARS_MIRRORED
	CapCell(mirrorLo, mirrorHi, 1, 0)
#endif
!restore:
	ldx capTop
	jmp capDone

drawnCap:	.fill NUM_FREQUENCY_BARS, 0		//; the slot drawn in this buffer
rowLo:		.fill CAP_SLOTS, <BarCell(screen, TOP_SPECTRUM_HEIGHT - 1 - (i >> 1))
rowHi:		.fill CAP_SLOTS, >BarCell(screen, TOP_SPECTRUM_HEIGHT - 1 - (i >> 1))
#if BARS_MIRRORED
mirrorLo:	.fill CAP_SLOTS, <BarCell(screen, TOP_SPECTRUM_HEIGHT + (i >> 1))
mirrorHi:	.fill CAP_SLOTS, >BarCell(screen, TOP_SPECTRUM_HEIGHT + (i >> 1))
#endif
#endif

	KeepInPage(TOP_SPECTRUM_HEIGHT * 4)
fallVectors:
	.fillword TOP_SPECTRUM_HEIGHT, fall[i].draw
riseVectors:
	.fillword TOP_SPECTRUM_HEIGHT, rise[i].draw

	//; Low byte of the vector for the row that holds a bar's top, by height.
	KeepInPage(MAX_BAR_HEIGHT + 1)
fallEntry:
	.fill MAX_BAR_HEIGHT + 1, <(fallVectors + (TOP_SPECTRUM_HEIGHT - 1 - (i >> 3)) * 2)
	KeepInPage(MAX_BAR_HEIGHT + 1)
riseEntry:
	.fill MAX_BAR_HEIGHT + 1, <(riseVectors + (i >> 3) * 2)

#if !BARS_MIRRORED
	//; Water chars by bar height. The rows are the same run of chars eight
	//; reflection pixels apart.
	.const REFLECTION_SIZE = MAX_BAR_HEIGHT + 1 + (BOTTOM_SPECTRUM_HEIGHT - 1) * (8 << REFLECTION_SHIFT)
	KeepInPage(REFLECTION_SIZE)
reflectionChars:
	.fill REFLECTION_SIZE, BarChar((i >> REFLECTION_SHIFT) - (BOTTOM_SPECTRUM_HEIGHT * 8 - 7)) + (buffer + 1) * WATER_CHARS
#endif
}

#if BAR_PEAK_CAPS
//; Column Y of slot X's row: its cap, or a blank.
.macro CapCell(lo, hi, cap, blank) {
	lda lo, x
	sta cell + 1
	lda hi, x
	sta cell + 2
	.if (cap == 1) {
		lda capChar, x
	} else {
		lda #blank
	}
cell:
	sta $ffff, y
}

capNow:			.byte 0				//; frameCounter at the start of the redraw
capTop:			.byte 0				//; the height of the bar being drawn
capNew:			.byte 0
capSlot:		.fill NUM_FREQUENCY_BARS, 0		//; each cap's half cell, and the frame it next falls
capDue:			.fill NUM_FREQUENCY_BARS, 0
//; By bar height: the half cell its top is in, and the upper one of that cell.
	KeepInPage(MAX_BAR_HEIGHT + 1)
capAtHeight:	.fill MAX_BAR_HEIGHT + 1, i >> 2
	KeepInPage(MAX_BAR_HEIGHT + 1)
capOwnCell:		.fill MAX_BAR_HEIGHT + 1, (i >> 2) | 1
capChar:		.fill CAP_SLOTS, CAP_CHAR + (i & 1)
#endif

//; One row of a bar's column (row 0 at the top), and its mirror image.
.macro BarRow(screen, row, carry) {
	lda barChars + (row * 8), x
	sta BarCell(screen, row), y
#if BARS_MIRRORED
	adc #MIRROR_CHARS - carry
	sta BarCell(screen, TOP_SPECTRUM_HEIGHT * 2 - 1 - row), y
#endif
}

//; Bar chars by height; row r of the column reads r * 8 further on.
.const BAR_CHARS_SIZE = MAX_BAR_HEIGHT + 1 + (TOP_SPECTRUM_HEIGHT - 1) * 8
	KeepInPage(BAR_CHARS_SIZE)
barChars:
	.fill BAR_CHARS_SIZE, BarChar(i - (TOP_SPECTRUM_HEIGHT - 1) * 8)

#if !SPECTROMETER_BAKED
//; Bar height to the low part of its barColourTable index. InitBarRenderer
//; makes it the height itself for the Height mode.
	KeepInPage(MAX_BAR_HEIGHT + 1)
colourLevel:
	.fill MAX_BAR_HEIGHT + 1, i >> WAVE_LEVEL_SHIFT
#endif

colourQueueLength:	.byte $00

//; Writes the queued bar colours, a column at a time, for as long as the beam is
//; outside the spectrum. Needs a queue that isn't empty. Main loop only, and
//; only with the last buffer drawn handed over: a colour goes with the heights
//; it was worked out from. Each column's check and writes run masked, so an IRQ
//; can't push them past the check onto the spectrum lines. Lines 256-311 read
//; as 0-55 in $d012.
CommitBarColours:
	ldx colourQueueLength
!loop:
	sei
	lda $d012
	cmp #BAR_COLOUR_LINE - 1
	bcs !write+
	cmp #COLOUR_STOP_LINE
	bcs !late+
!write:
	dex
	ldy colourQueue, x
	lda #$00
	sta colourQueued, y
	lda barColour, y
	.for (var row = 0; row < BAR_ROWS; row++) {
		sta BarCell($d800, row), y
	}
	cli
	txa
	bne !loop-
!late:
	cli
	stx colourQueueLength
	rts

//; Draws every bar at height zero into both screens, so the arrays and the
//; screens agree from the start, and sets up the colour mode. The player has
//; already filled colour RAM for the fixed modes (1 and 2).
InitBarRenderer:
#if BAR_PEAK_CAPS
	//; The cap chars take the bar style's width, from its one-pixel-high char.
	ldx #15
!glyph:
	lda capGlyphRows, x
	beq !row+
	lda CHARSET_ADDRESS + BAR_CHAR_FIRST * 8 + 7
!row:
	sta CHARSET_ADDRESS + CAP_CHAR * 8, x
	dex
	bpl !glyph-
#endif
	ldx #NUM_FREQUENCY_BARS - 1
!bar:
	.for (var row = 0; row < TOP_SPECTRUM_HEIGHT; row++) {
		.const char = BarChar(row == TOP_SPECTRUM_HEIGHT - 1 ? 0 : -1)
		lda #char
		sta BarCell(SCREEN0_ADDRESS, row), x
		sta BarCell(SCREEN1_ADDRESS, row), x
#if BARS_MIRRORED
		lda #char + MIRROR_CHARS
		sta BarCell(SCREEN0_ADDRESS, TOP_SPECTRUM_HEIGHT * 2 - 1 - row), x
		sta BarCell(SCREEN1_ADDRESS, TOP_SPECTRUM_HEIGHT * 2 - 1 - row), x
#endif
	}
#if !BARS_MIRRORED
	.for (var row = TOP_SPECTRUM_HEIGHT; row < BAR_ROWS; row++) {
		lda #BAR_CHAR_BLANK + WATER_CHARS
		sta BarCell(SCREEN0_ADDRESS, row), x
		lda #BAR_CHAR_BLANK + WATER_CHARS * 2
		sta BarCell(SCREEN1_ADDRESS, row), x
	}
#endif
	lda #$00
	sta previousHeightsScreen0, x
	sta previousHeightsScreen1, x
	sta colourQueued, x
	lda #$ff
	sta barColour, x
	dex
	bmi !drawn+
	jmp !bar-
!drawn:

	lda colorEffectMode
#if SPECTROMETER_BAKED
	bne !fixed+					//; no waveforms to colour by
	rts
#else
	beq !height+
	cmp #3
	bne !fixed+
	rts
	//; Height: the table is indexed by height alone, so every waveform family
	//; becomes 0.
!height:
	ldx #MAX_BAR_HEIGHT
!level:
	txa
	sta colourLevel, x
	dex
	bpl !level-
	lda #$00
	ldx #15
!family:
	sta waveFamilyTable, x
	dex
	bpl !family-
	rts
#endif
!fixed:
	ldx #2
!patch:
	lda Render0.skipColour, x
	sta Render0.colour, x
	lda Render1.skipColour, x
	sta Render1.colour, x
	dex
	bpl !patch-
	rts

#if BAR_PEAK_CAPS
capGlyphRows:
	.byte 0, 0, 0, 0, 0, 1, 1, 0
	.byte 0, 1, 1, 0, 0, 0, 0, 0
#endif

#endif // !GFX_DONOR
