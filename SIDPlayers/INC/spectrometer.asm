//; =============================================================================
//;                           BAR ANALYSIS MODULE
//;              Common SID Analysis and Bar Animation Functions
//; =============================================================================

#importonce

//; SID attack times (ms) per attack nibble; see attackRateLo/Hi below.
.var attackMs = List().add(2, 8, 16, 24, 38, 56, 68, 80, 100, 250, 500, 800, 1000, 3000, 5000, 8000)

// Graphics-donor builds (-define GFX_DONOR) carry no code: the full-bank
// bins only donate the VIC assets to the relocating exporter.
#if !GFX_DONOR

//; Required constants that must be defined before including this file:
//; - NUM_FREQUENCY_BARS
//; - TOP_SPECTRUM_HEIGHT  
//; - BAR_INCREASE_RATE
//; - BAR_DECREASE_RATE
//; - MAX_BAR_HEIGHT

//; =============================================================================
//; BAR STATE DATA
//; =============================================================================

//; Unaligned on purpose (see freqtable.asm): indexed absolute addressing works
//; at any alignment; padding cost the WithLogo players real bytes.
barHeightsLo:               .fill NUM_FREQUENCY_BARS, 0
#if !SPECTROMETER_BAKED
barVoiceMap:                .fill NUM_FREQUENCY_BARS, $03   //; only the live analysis maps voices to bars
#endif
smoothedHeights:            .fill NUM_FREQUENCY_BARS, 0
targetBarHeights:           .fill NUM_FREQUENCY_BARS, 0

//; Voice Waveform colour mode (live/shadow analysis only - baked players have
//; no register data): waveform family (pre-shifted <<3) of the voice that
//; last claimed each bar. 0=triangle, 1=saw, 2=pulse, 3=noise. Colour index
//; = family*8 + quantized bar height.
#if !SPECTROMETER_BAKED

//; A memory-tight player can define SPECTROMETER_EXTERNAL_BARWAVE and place
//; the 40-byte array itself (e.g. in spare screen RAM), zeroing it during init.
#if !SPECTROMETER_EXTERNAL_BARWAVE
barWaveMap:                 .fill NUM_FREQUENCY_BARS, 0
#endif

//; Waveform-register upper nibble -> family<<3. Combined waveforms take the
//; dominant timbre: noise > pulse > saw > triangle. Nibble 0 is unreachable
//; (silent voices are filtered out before the lookup). A memory-tight player
//; can define SPECTROMETER_EXTERNAL_WAVETABLE and place the 16 bytes itself
//; (e.g. in its data block's reserved space).
#if !SPECTROMETER_EXTERNAL_WAVETABLE
waveFamilyTable:            .byte $00, $00, $08, $08, $10, $10, $10, $10
                            .byte $18, $18, $18, $18, $18, $18, $18, $18
#endif

#endif // !SPECTROMETER_BAKED

//; Guard bytes: ApplySmoothing reads barHeights-2 .. barHeights+NUM+1.
.byte $00, $00
barHeights:                 .fill NUM_FREQUENCY_BARS, 0
.byte $00, $00


//; =============================================================================
//; VOICE STATE DATA (expanded for up to 4 SIDs = 12 voices)
//; Only the live SID-register analysis tracks per-voice release; baked players
//; drive release from the proportional cap alone, so this is dropped there.
//; =============================================================================

#if !SPECTROMETER_BAKED
voiceReleaseHi:             .fill 12, 0
                            .fill 4, BAR_DECREASE_RATE

voiceReleaseLo:             .fill 12, 0
                            .fill 4, 0
#endif

//; =============================================================================
//; CALCULATION TABLES
//; =============================================================================

//; Unaligned on purpose (see freqtable.asm): the padding costs more than the
//; occasional 1-cycle page-crossing penalty is worth.
neighbourSmoothVals: .fill MAX_BAR_HEIGHT + 1, floor(i * 32.0 / 100.0)
neighbourSmoothVals2: .fill MAX_BAR_HEIGHT + 1, floor(i * 12.0 / 100.0)
//; UpdateBars' fall for a bar of height h: h/8 in 8.8 fixed point, the low
//; byte ORed with $40 so a tail always reaches zero. The high table runs 8
//; entries on, where it reads as h/8 + 1.
decayFallHiTab: .fill MAX_BAR_HEIGHT + 1 + 8, i >> 3
decayFallLoTab: .fill MAX_BAR_HEIGHT + 1, ((i << 5) & $ff) | $40

//; =============================================================================
//; ADSR ENVELOPE SIMULATION (optional: #define SPECTROMETER_ADSR before import)
//;
//; #define SPECTROMETER_NEWEST_NOTE also tracks each waveform family's newest
//; note for the player's colours: the player provides newestBar (the note's
//; bar) and newestVoice (its voice), 4 bytes each, indexed by family 0-3. No
//; player defines it at present.
//;
//; Instead of jumping straight to the sustain level, each voice's bar follows
//; a simulated SID envelope: attack ramps up at the programmed rate, decay
//; falls to the sustain level, and after gate-off the voice keeps claiming its
//; last bar while the release rings down - so slow string swells visibly
//; swell and plucked notes bloom and ring like they sound. Level is held in
//; bar units (8.8 fixed point), decay/release reuse the release-rate table
//; (the real SID uses the same rate curve for both). ~80 cycles per voice.
//;
//; #define SPECTROMETER_ENVELOPE_CURVE replaces that straight fall with the
//; SID's own (EnvFall).
//; =============================================================================

#if SPECTROMETER_ADSR

.const ENV_RELEASE = 0
.const ENV_ATTACK  = 1
.const ENV_DECAY   = 2

//; The bars are log-spaced over 8 octaves, so one octave is a fixed offset of
//; NUM_FREQUENCY_BARS/8 bars. Each claimed bar also spreads into the bars of
//; its harmonics, faking the spread an FFT of the real audio shows: by
//; default octave ghosts at half and quarter level; with SPECTROMETER_HARMONICS
//; a harmonic series shaped by the voice's waveform (see harmonicTable). No
//; player defines SPECTROMETER_HARMONICS (it cost more analysis time than it
//; showed); tests/SpectrumHarmonicsTest.asm still assembles and checks it.
.const HARMONIC_BAR_STEP = NUM_FREQUENCY_BARS / 8

//; Per-voice envelope state lives in low RAM (loader-independent scratch);
//; first frame after load self-corrects via the release path.
.const envLevelLo = $0240   //; 12 bytes
.const envLevelHi = $0250   //; 12 bytes
.const envPhase   = $0260   //; 12 bytes
.const envBar     = $0270   //; 12 bytes: last bar claimed while gated
.const envWave    = $0280   //; 12 bytes: waveform family (<<3) while gated

//; SID attack times (ms) -> level units per PAL frame (8.8, clamped 16-bit).
//; A memory-tight player can define SPECTROMETER_ADSR_EXTERNAL_TABLES and
//; place attackRateLo/Hi itself (e.g. in a spare gap between VIC assets).
//; (attackMs list is defined above the GFX_DONOR guard - the WithLogo
//; players' external ADSR table in the graphics area is computed from it.)
#if !SPECTROMETER_ADSR_EXTERNAL_TABLES
attackRateLo: .fill 16, <min(65535, (MAX_BAR_HEIGHT * 256 * 20) / attackMs.get(i))
attackRateHi: .fill 16, >min(65535, (MAX_BAR_HEIGHT * 256 * 20) / attackMs.get(i))
#endif

#if SPECTROMETER_HARMONICS
//; Harmonic series per waveform: (bar offset above the fundamental, shift)
//; pairs, 0-terminated; the harmonic is claimed at the fundamental's level
//; >> shift. Harmonic n sits log2(n) octaves up. The shifts are the nearest
//; power of two to the waveforms' Fourier weights: triangle odd harmonics at
//; 1/n^2, sawtooth every harmonic at 1/n, a pulse of duty d |sin(pi*n*d)|/n
//; relative to its fundamental (a square loses the even ones, a narrow pulse
//; is rich in all of them). Noise has no fundamental: it spreads at 3/8 over
//; the next NOISE_SPREAD bars instead (ClaimHarmonics).
.function harmOff(n) { .return round(log(n) / log(2) * HARMONIC_BAR_STEP) }
//; Fourier weight in sixteenths -> shift (round(-log2(w/16))).
.function harmShift(w) { .return round(-log(w / 16) / log(2)) }
harmonicTable:
hkTriangle:  .byte harmOff(3), harmShift(3), harmOff(5), harmShift(1), 0
hkSawtooth:  .byte harmOff(2), harmShift(8), harmOff(3), harmShift(5), harmOff(4), harmShift(4), harmOff(5), harmShift(3)
             .byte harmOff(6), harmShift(3), harmOff(7), harmShift(2), harmOff(8), harmShift(2), 0
hkSquare:    .byte harmOff(3), harmShift(5), harmOff(5), harmShift(3), harmOff(7), harmShift(2), 0
hkPulse25:   .byte harmOff(2), harmShift(11), harmOff(3), harmShift(5), harmOff(5), harmShift(3), harmOff(6), harmShift(4)
             .byte harmOff(7), harmShift(2), 0
hkPulseThin: .byte harmOff(2), harmShift(15), harmOff(3), harmShift(13), harmOff(4), harmShift(10), harmOff(5), harmShift(8)
             .byte harmOff(6), harmShift(5), harmOff(7), harmShift(2), 0
//; Waveform family (0 triangle, 1 saw) -> series. Pulse is resolved through
//; pulseKernel, noise has no series.
familyKernel: .byte hkTriangle - harmonicTable, hkSawtooth - harmonicTable
.const NOISE_SPREAD = 12
//; Pulse width high nibble ($D403 & $0F) -> series: near $800 is a square,
//; the further from it the thinner the pulse (duty d and 1-d sound alike).
pulseKernel:  .byte hkPulseThin - harmonicTable, hkPulseThin - harmonicTable, hkPulseThin - harmonicTable
              .byte hkPulse25 - harmonicTable, hkPulse25 - harmonicTable, hkPulse25 - harmonicTable
              .byte hkSquare - harmonicTable, hkSquare - harmonicTable, hkSquare - harmonicTable, hkSquare - harmonicTable
              .byte hkPulse25 - harmonicTable, hkPulse25 - harmonicTable, hkPulse25 - harmonicTable
              .byte hkPulseThin - harmonicTable, hkPulseThin - harmonicTable, hkPulseThin - harmonicTable
.assert "harmonicTable fits Y indexing", pulseKernel - harmonicTable < 256, true
#endif

#if SPECTROMETER_VOLUME
//; Master volume ($D418 low nibble) scales every claim, so volume fades show.
//; Per chip, a follower that rises at once and falls one step every
//; VOL_FALL_FRAMES frames, so a $D418 digi (which only shows a random sample
//; of its 4-bit output once a frame) reads as loud rather than flickering.
//; Until a chip's mirrored volume has been non-zero the scale stays full: the
//; analyse build's mirror is the RAM under $D418, which only sees play-time
//; writes, and many tunes set the volume once in init.
.const VOL_FALL_FRAMES = 4
.const volFollow  = $0290   //; 12 bytes, indexed by the chip's first voice
.const volFallCtr = $029c   //; 12 bytes
.const volSeen    = $02a8   //; 12 bytes
#endif

#if SPECTROMETER_FILTER
//; SID filter (optional: #define SPECTROMETER_FILTER, on top of the octave
//; ghosts): a voice $D417 routes through the filter loses height on every bar
//; past the cutoff, FILTER_OCTAVE_LOSS of a full bar per octave, so its ghosts
//; go first and a closing filter sweeps the voice off the spectrum. One table
//; read per claim. Low-pass trims above the cutoff, high-pass below, band-pass
//; both; with neither or both of low- and high-pass there is no slope to draw.
//; The bar scale is linear, so the slope is chosen by eye, not in dB.
.const FILTER_OCTAVE_LOSS = 0.25
.const FILTER_MAX_CUT = 49          //; cutoffs past the last bar still trim nothing below it
.const FILTER_CENTRE = 50           //; table index of the cutoff's own bar
.const FILTER_TABLE_SIZE = FILTER_CENTRE + NUM_FREQUENCY_BARS

.function filterLoss(bars) {
	.return bars <= 0 ? 0 : min(MAX_BAR_HEIGHT, round(bars * MAX_BAR_HEIGHT * FILTER_OCTAVE_LOSS * 8 / NUM_FREQUENCY_BARS))
}
//; Height lost, indexed by bar - cutoff bar + FILTER_CENTRE. The low-pass
//; table's first 40 entries are 0: unfiltered voices read those.
filterLossLow:	.fill FILTER_TABLE_SIZE, filterLoss(i - FILTER_CENTRE)
filterLossHigh:	.fill FILTER_TABLE_SIZE, filterLoss(FILTER_CENTRE - i)
filterLossBand:	.fill FILTER_TABLE_SIZE, filterLoss(abs(i - FILTER_CENTRE))

//; $D418 bits 4-6 (low, band, high) to a table; 0 = no slope. Low- or
//; high-pass with band-pass still falls off on one side only.
filterModeLo:	.byte 0, <filterLossLow, <filterLossBand, <filterLossLow, <filterLossHigh, 0, <filterLossHigh, 0
filterModeHi:	.byte 0, >filterLossLow, >filterLossBand, >filterLossLow, >filterLossHigh, 0, >filterLossHigh, 0

//; Cutoff ($D416 >> 3) to its bar, for each SIDModel. The bars are log-spaced
//; from SID frequency $0100. The 8580 is close to linear at 5.8 Hz a step; the
//; 6581 varies a lot from chip to chip: these are rough figures for one.
.function hzToCutoffBar(hz) {
	.return max(0, min(FILTER_MAX_CUT, round(log(hz * 16777216 / 985248 / 256) / log(2) * NUM_FREQUENCY_BARS / 8)))
}
.var cutoff6581 = List().add(220, 225, 235, 245, 260, 290, 330, 390, 510, 690, 980, 1400, 1950, 2750, 3750, 5000)
.eval cutoff6581.add(4800, 6000, 7200, 8600, 9900, 11100, 12500, 14000, 15000, 16000, 16500, 17000, 17200, 17500, 17800, 18000)
cutoffBar:
	.fill 32, hzToCutoffBar(cutoff6581.get(i))
	.fill 32, hzToCutoffBar(30 + (i * 64 + 32) * 5.8)
#endif

#endif

//; =============================================================================
//; SID REGISTER ANALYSIS (supports up to 4 SIDs = 12 voices)
//; Uses zero page pointers for compact single-routine implementation
//; =============================================================================

//; Zero page locations for voice analysis
.const zpRegPtr    = $FB    // 2-byte pointer to current SID's registers
.const zpVoiceIdx  = $FD    // Base voice index for current SID (0, 3, 6, or 9)
.const zpTempByte  = $FE    // Temporary storage

//; The live SID-register analysis (AnalyzeSIDRegisters .. AnalyzeSingleVoice)
//; and the FreqToBar tables it needs are excluded when the bar heights are
//; supplied by a precomputed baked FFT stream instead (see DecodeBakedFrame).
#if !SPECTROMETER_BAKED
AnalyzeSIDRegisters:
    // Save zero page values we're about to use
    lda zpRegPtr
    pha
    lda zpRegPtr + 1
    pha
    lda zpVoiceIdx
    pha
    lda zpTempByte
    pha

    // Analyze SID 1 (always)
    lda #<sidRegisterMirror
    sta zpRegPtr
    lda #>sidRegisterMirror
    sta zpRegPtr + 1
    lda #0
    sta zpVoiceIdx
    jsr AnalyzeSIDChip

    // Analyze SID 2 if present
    lda NumSIDChips
    cmp #2
    bcc !restoreZP+
    lda #<(sidRegisterMirror + SIDMIRROR_CHIP_STRIDE)
    sta zpRegPtr
    lda #>(sidRegisterMirror + SIDMIRROR_CHIP_STRIDE)
    sta zpRegPtr + 1
    lda #3
    sta zpVoiceIdx
    jsr AnalyzeSIDChip

    // Analyze SID 3 if present
    lda NumSIDChips
    cmp #3
    bcc !restoreZP+
    lda #<(sidRegisterMirror + (SIDMIRROR_CHIP_STRIDE * 2))
    sta zpRegPtr
    lda #>(sidRegisterMirror + (SIDMIRROR_CHIP_STRIDE * 2))
    sta zpRegPtr + 1
    lda #6
    sta zpVoiceIdx
    jsr AnalyzeSIDChip

    // Analyze SID 4 if present
    lda NumSIDChips
    cmp #4
    bcc !restoreZP+
    lda #<(sidRegisterMirror + (SIDMIRROR_CHIP_STRIDE * 3))
    sta zpRegPtr
    lda #>(sidRegisterMirror + (SIDMIRROR_CHIP_STRIDE * 3))
    sta zpRegPtr + 1
    lda #9
    sta zpVoiceIdx
    jsr AnalyzeSIDChip

!restoreZP:
    // Restore zero page values
    pla
    sta zpTempByte
    pla
    sta zpVoiceIdx
    pla
    sta zpRegPtr + 1
    pla
    sta zpRegPtr
    rts

//; =============================================================================
//; Analyze all 3 voices on one SID chip
//; Input: zpRegPtr points to SID's register mirror (25 bytes)
//;        zpVoiceIdx contains base voice index (0, 3, 6, or 9)
//; =============================================================================

AnalyzeSIDChip:
#if SPECTROMETER_ADSR && SPECTROMETER_VOLUME
    jsr VolumeFollow
#endif
#if SPECTROMETER_ADSR && SPECTROMETER_FILTER
    jsr ReadFilter
#endif
    // Analyze voice 0
    jsr AnalyzeSingleVoice

    // Move to voice 1
    clc
    lda zpRegPtr
    adc #7
    sta zpRegPtr
    bcc !nc1+
    inc zpRegPtr + 1
!nc1:
    inc zpVoiceIdx
    jsr AnalyzeSingleVoice

    // Move to voice 2
    clc
    lda zpRegPtr
    adc #7
    sta zpRegPtr
    bcc !nc2+
    inc zpRegPtr + 1
!nc2:
    inc zpVoiceIdx
    jmp AnalyzeSingleVoice  // tail call

//; =============================================================================
//; Single Voice Analysis Routine
//; Input: zpRegPtr points to current voice's 7 registers
//;        zpVoiceIdx contains voice index (0-11)
//; =============================================================================

#if SPECTROMETER_ADSR

AnalyzeSingleVoice:
#if SPECTROMETER_FILTER
    //; Voices come in $D417's bit order: this one's loss table for its claims.
    lda #<filterLossLow
    ldx #>filterLossLow
    lsr filterRoute
    bcc !unfiltered+
    lda filterTabLo
    ldx filterTabHi
!unfiltered:
    sta filterClaim + 1
    stx filterClaim + 2
#endif
    //; Voice is audibly active only when GATE is set, TEST is clear (TEST
    //; halts the oscillator; hard restart parks voices that way) and a
    //; waveform is selected - wave %0000 outputs silence even though the
    //; envelope keeps running, and rest/hard-restart frames use it.
    ldy #4
    lda (zpRegPtr), y
    and #$09
    cmp #$01
    bne !inactive+
    lda (zpRegPtr), y
    and #$f0
    bne !active+
!inactive:
    jmp EnvRelease

!active:
    //; A = waveform bits (reg 4 & $f0): remember the voice's timbre family
    //; for the Voice Waveform colour mode. Captured while gated so the
    //; release phase keeps the note's colour after reg 4 turns to garbage.
    lsr
    lsr
    lsr
    lsr
    tay
    lda waveFamilyTable, y
    ldx zpVoiceIdx
    sta envWave, x
    lda envPhase, x
    cmp #ENV_RELEASE
    bne !held+
#if SPECTROMETER_NEWEST_NOTE
    lda envWave, x              //; gate just opened: the family's newest note
    lsr
    lsr
    lsr
    tay
    txa
    sta newestVoice, y
#endif
    lda #ENV_ATTACK             //; gate just opened: restart the attack
    sta envPhase, x
    bne !attack+                //; (always: ENV_ATTACK != 0)
!held:
    cmp #ENV_DECAY
    beq !decay+
!attack:

    //; --- attack: level += rate[attack nibble], clamp at MAX -> decay ---
    ldy #5
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    tay
    clc
    lda envLevelLo, x
    adc attackRateLo, y
    sta envLevelLo, x
    lda envLevelHi, x
    adc attackRateHi, y
    bcs !attackFull+
    cmp #MAX_BAR_HEIGHT
    bcc !storeAttack+
!attackFull:
    lda #ENV_DECAY
    sta envPhase, x
    lda #$00
    sta envLevelLo, x
    lda #MAX_BAR_HEIGHT
!storeAttack:
    sta envLevelHi, x
    jmp EnvFreqToBar

!decay:
    //; --- decay: fall toward the sustain level using the shared
    //; decay/release rate curve (never rises - real SID decay only counts
    //; down, even if sustain is raised mid-note) ---
    ldy #6
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    tay
    lda sustainToHeight, y
    cmp envLevelHi, x
    bcs EnvFreqToBar            //; at (or above) sustain: hold
    sta zpTempByte              //; sustain floor (zpTempByte is free here)
    ldy #5
    lda (zpRegPtr), y
    and #$0f
    tay
#if SPECTROMETER_ENVELOPE_CURVE
    jsr EnvFall
#else
    sec
    lda envLevelLo, x
    sbc releaseRateLo, y
    sta envLevelLo, x
    lda envLevelHi, x
    sbc releaseRateHi, y
#endif
    bcc !hitSustain+
    cmp zpTempByte
    bcs !storeDecay+
!hitSustain:
    lda #$00
    sta envLevelLo, x
    lda zpTempByte
!storeDecay:
    sta envLevelHi, x
    //; fall through: gate is on, map the live frequency to a bar

//; Same 3-range frequency lookup as the classic path; remembers the bar so
//; the release phase can keep claiming it after the gate closes.
EnvFreqToBar:
    ldy #1
    lda (zpRegPtr), y
    cmp #$ff
    bcc !freqOk+
    //; Freq $FFxx is hard-restart parking ($FFFE/$FFFF written a frame or
    //; two before the gate closes), not a playable note: keep claiming the
    //; last real bar instead of flashing the right edge of the spectrum
    //; and ringing the whole release out there.
    ldx zpVoiceIdx
    lda envBar, x
    tax
    jmp EnvClaimBar
!freqOk:
    sta zpTempByte
    tay
    cpy #$40
    bcs !useHighTable+
    cpy #$10
    bcs !useMidTable+
    tya
    asl
    asl
    asl
    asl
    sta !tempOra+ + 1
    ldy #0
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
!tempOra:
    ora #$00
    tax
    lda FreqToBarLo, x
    tax
    jmp !gotBar+
!useMidTable:
    lda zpTempByte
    sec
    sbc #$10
    asl
    asl
    sta !tempOra2+ + 1
    ldy #0
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    lsr
    lsr
!tempOra2:
    ora #$00
    tax
    lda FreqToBarMid, x
    tax
    jmp !gotBar+
!useHighTable:
    ldy zpTempByte
    lda FreqToBarHi, y
    tax
!gotBar:
    txa
    ldy zpVoiceIdx
    sta envBar, y
    jmp EnvClaimBar

#if SPECTROMETER_ENVELOPE_CURVE
//; One frame of decay or release for voice X at rate nibble Y, on the SID's
//; curve: it starts at the attack speed of the same nibble and halves (nearly)
//; as the 8-bit envelope passes 93, 54, 26, 14 and 6. Out: the new level in A
//; (high) and envLevelLo, carry clear if it fell past 0.
.function envCurveLevel(counter) { .return round((counter + 1) * (MAX_BAR_HEIGHT + 1) / 256) }
EnvFall:
    lda attackRateHi, y
    sta envFallHi + 1
    lda attackRateLo, y
    ldy envLevelHi, x
    .for (var i = 0; i < 5; i++) {
        cpy #envCurveLevel(List().add(93, 54, 26, 14, 6).get(i))
        bcs envFallNow
        lsr envFallHi + 1
        ror
    }
envFallNow:
    sta envFallLo + 1
    sec
    lda envLevelLo, x
envFallLo:
    sbc #$00
    sta envLevelLo, x
    lda envLevelHi, x
envFallHi:
    sbc #$00
    rts
#endif

//; Gate off (or TEST on): ring the release down and keep claiming the bar
//; the note was last played on (the live frequency registers may hold
//; hard-restart garbage while the voice is parked).
EnvRelease:
    ldx zpVoiceIdx
    lda #ENV_RELEASE
    sta envPhase, x
    lda envLevelHi, x
#if !SPECTROMETER_ENVELOPE_CURVE
    ora envLevelLo, x           //; (the curve's tail can take seconds below 1)
#endif
    bne !ringing+
    rts
!ringing:
    ldy #6
    lda (zpRegPtr), y
    and #$0f
    tay
#if SPECTROMETER_ENVELOPE_CURVE
    jsr EnvFall
#else
    sec
    lda envLevelLo, x
    sbc releaseRateLo, y
    sta envLevelLo, x
    lda envLevelHi, x
    sbc releaseRateHi, y
#endif
    bcs !storeRel+
    lda #$00
    sta envLevelLo, x
!storeRel:
    sta envLevelHi, x
    lda envBar, x
    tax                         //; X = bar

//; Claim bar X for this voice at its envelope level (claims on a shared bar
//; ADD together, saturating at MAX_BAR_HEIGHT - so simultaneous voices
//; reinforce a bar instead of the loudest silently hiding the rest), plus
//; its harmonics (octave ghosts, or the waveform's series). No
//; voiceRelease/barVoiceMap bookkeeping here: ringing voices keep claiming
//; their bar with live falling targets, so UpdateBars' decay path only
//; handles abandoned bars via the proportional cap.
EnvClaimBar:
    ldy zpVoiceIdx
    lda envWave, y
    and #$18                    //; mask: low RAM is garbage on the first frames
    sta waveFamilyCur
#if SPECTROMETER_NEWEST_NOTE
    lsr
    lsr
    lsr
    tay
    lda newestVoice, y
    cmp zpVoiceIdx
    bne !older+
    txa
    sta newestBar, y
!older:
    ldy zpVoiceIdx
#endif
    lda envLevelHi, y
#if SPECTROMETER_VOLUME
    jsr ScaleByVolume
#endif
#if SPECTROMETER_HARMONICS
    ldy NumSIDChips
    cpy #2
    bcc !oneSid+
    //; Two or more SIDs: twice the voices add into the same 40 bars, so a
    //; busy tune saturated them. Claim the fundamental at 3/4 and start its
    //; harmonics a shift lower.
    sta zpTempByte
    lsr
    lsr
    eor #$ff
    sec
    adc zpTempByte              //; level - level/4
    jsr ClaimBarAtLevel
    lsr
    jmp ClaimHarmonics
!oneSid:
    jsr ClaimBarAtLevel         //; the fundamental
    jmp ClaimHarmonics
#else
    ldy NumSIDChips
    cpy #2
    ldy #3                      //; the note's bar + 2 octave ghosts
    bcc !claimLoop+
    //; Two or more SIDs: twice the voices add into the same 40 bars, so a
    //; busy tune saturated them. Claim the bar at 3/4 and start its ghosts
    //; a shift lower.
    sta zpTempByte
    lsr
    lsr
    eor #$ff
    sec
    adc zpTempByte              //; level - level/4
    jsr ClaimBarAtLevel
    lsr
    jmp !nextGhost+
!claimLoop:
    jsr ClaimBarAtLevel
!nextGhost:
    lsr                         //; each ghost at half the previous level
    .for (var i = 0; i < HARMONIC_BAR_STEP; i++) {
        inx
    }
    cpx #NUM_FREQUENCY_BARS
    bcs !ghostsDone+
    dey
    bne !claimLoop-
!ghostsDone:
    rts
#endif

waveFamilyCur: .byte 0

#if SPECTROMETER_HARMONICS
//; X = fundamental bar, A = its level. Claims each harmonic of the voice's
//; waveform at level >> shift, inline (ClaimBarAtLevel's add, saturate and
//; tag). zpRegPtr still points at the voice (for the pulse width).
ClaimHarmonics:
    stx harmBase
    sta harmL                   //; harmL+n = level >> n
    lsr
    sta harmL + 1
    lsr
    sta harmL + 2
    lsr
    sta harmL + 3
    lsr
    sta harmL + 4
    lda waveFamilyCur
    cmp #$18
    beq !noise+
    cmp #$10
    bne !notPulse+
    ldy #3
    lda (zpRegPtr), y
    and #$0f
    tay
    lda pulseKernel, y
    tay
    jmp !next+
!notPulse:
    lsr
    lsr
    lsr
    tay
    lda familyKernel, y
    tay
!next:
    lda harmonicTable, y
    beq !done+
    clc
    adc harmBase
    cmp #NUM_FREQUENCY_BARS
    bcs !done+                  //; offsets ascend: the rest are off the right edge
    sta harmBar
    ldx harmonicTable + 1, y
    lda harmL, x                //; level >> shift
    beq !skip+
    ldx harmBar
    clc
    adc targetBarHeights, x
    bcs !clamp+
    cmp #MAX_BAR_HEIGHT
    bcc !store+
!clamp:
    lda #MAX_BAR_HEIGHT
!store:
    sta targetBarHeights, x
    lda waveFamilyCur
    sta barWaveMap, x
!skip:
    iny
    iny
    bne !next-                  //; (always: the tables are far shorter than 256)
!done:
    rts
!noise:
    lda harmL + 2               //; 3/8 = 1/4 + 1/8
    clc
    adc harmL + 3
    beq !done-
    sta harmBase
    ldy #NOISE_SPREAD
!spread:
    inx
    cpx #NUM_FREQUENCY_BARS
    bcs !done-
    lda harmBase
    clc
    adc targetBarHeights, x
    bcs !nclamp+
    cmp #MAX_BAR_HEIGHT
    bcc !nstore+
!nclamp:
    lda #MAX_BAR_HEIGHT
!nstore:
    sta targetBarHeights, x
    lda waveFamilyCur
    sta barWaveMap, x
    dey
    bne !spread-
    rts

harmBase:   .byte 0
harmBar:    .byte 0
harmL:      .fill 5, 0
#endif

#if SPECTROMETER_VOLUME
//; Once per chip, zpRegPtr at the chip's mirror: follow its volume nibble and
//; set volScale (0..16, sixteenths) for this chip's claims.
VolumeFollow:
    lda volReady                //; low RAM holds KERNAL state after load:
    bne !ready+                 //; clear the follower once, on the first call
    ldy #11
!clear:
    sta volFollow, y
    sta volSeen, y
    dey
    bpl !clear-
    inc volReady
!ready:
    ldy #$18
    lda (zpRegPtr), y
    and #$0f
    ldx zpVoiceIdx
    ldy volSeen, x
    bne !seen+
    tay
    beq !full+                  //; never yet non-zero: volume unknown
    lda #$01
    sta volSeen, x
    tya
!seen:
    cmp volFollow, x
    bcc !falling+
    sta volFollow, x
    lda #VOL_FALL_FRAMES
    sta volFallCtr, x
    bne !scale+                 //; (always)
!falling:
    dec volFallCtr, x
    bne !scale+
    lda #VOL_FALL_FRAMES
    sta volFallCtr, x
    dec volFollow, x
!scale:
    lda volFollow, x
    cmp #$08                    //; 0..15 -> 0..16: +1 from 8 up, so 15 is exact
    adc #$00
    sta volScale
    rts
!full:
    lda #16
    sta volScale
    rts

//; A = level -> A = level * volScale / 16. Preserves X.
ScaleByVolume:
    ldy volScale
    cpy #16
    beq !done+
    sta zpTempByte
    tya
    asl
    asl
    asl
    asl
    sta volBits
    lda #$00
    ldy #4
!bit:
    lsr zpTempByte              //; level/2, /4, /8, /16
    asl volBits                 //; volume bit 3, 2, 1, 0
    bcc !skip+
    clc
    adc zpTempByte
!skip:
    dey
    bne !bit-
!done:
    rts

volScale: .byte 16
volBits:  .byte 0
volReady: .byte 0
#endif

//; X = bar, A = level. Adds the claim into the per-frame accumulator,
//; saturating at MAX_BAR_HEIGHT (UpdateBars consumes and clears it each
//; frame), and tags the bar with the claiming voice's waveform family.
//; Preserves A and X so callers can chain ghosts.
ClaimBarAtLevel:
    sta zpTempByte
#if SPECTROMETER_FILTER
    sec
filterClaim:
    sbc filterLossLow, x
    beq !silent+                //; nothing left: the bar keeps its colour
    bcc !silent+
#endif
    clc
    adc targetBarHeights, x
    bcs !clamp+
    cmp #MAX_BAR_HEIGHT
    bcc !store+
!clamp:
    lda #MAX_BAR_HEIGHT
!store:
    sta targetBarHeights, x
    lda waveFamilyCur
    sta barWaveMap, x
#if SPECTROMETER_FILTER
!silent:
#endif
    lda zpTempByte
    rts

#if SPECTROMETER_FILTER
//; Once per chip, zpRegPtr at the chip's mirror: which voices are filtered and
//; the loss table for its mode and cutoff.
ReadFilter:
    ldy #$17
    lda (zpRegPtr), y
    and #$07
    sta filterRoute
    beq !done+
    iny
    lda (zpRegPtr), y           //; $D418: mode
    lsr
    lsr
    lsr
    lsr
    and #$07
    tax
    lda filterModeHi, x
    beq !flat+
    ldy #$16
    lda (zpRegPtr), y           //; $D416: cutoff, high 8 bits
    lsr
    lsr
    lsr
    ldy SIDModel
    beq !old+
    ora #$20
!old:
    tay
    sec                         //; table + FILTER_CENTRE - cutoff bar: indexing it
    lda #FILTER_CENTRE          //; by bar lands on the bar's distance from it
    sbc cutoffBar, y
    clc
    adc filterModeLo, x
    sta filterTabLo
    lda filterModeHi, x
    adc #$00
    sta filterTabHi
!done:
    rts
!flat:
    sta filterRoute             //; A = 0
    rts

filterRoute: .byte 0
filterTabLo: .byte 0
filterTabHi: .byte 0
#endif

#else

AnalyzeSingleVoice:
    //; Voice is audibly active only when GATE is set, TEST is clear (TEST
    //; halts the oscillator; hard-restart drivers park voices with TEST on
    //; and $FFFE/$FFFF in the frequency registers between notes - analyzing
    //; those lit a phantom top bar on every note that the audio never
    //; contained) and a waveform is selected (wave %0000 outputs silence
    //; even though the envelope keeps running).
    ldy #4
    lda (zpRegPtr), y
    and #$09
    cmp #$01
    beq !gateOn+
    rts
!gateOn:
    lda (zpRegPtr), y
    and #$f0
    bne !analyzeFreq+
    rts

!analyzeFreq:
    // Get frequency high byte (register offset 1)
    ldy #1
    lda (zpRegPtr), y
    cmp #$ff
    bcc !freqOk+
    rts                     //; $FFxx = hard-restart parking, not a note
!freqOk:
    sta zpTempByte          // Save freq high byte
    tay                     // Y = freq high byte for table lookups

    cpy #$40
    bcs !useHighTable+

    cpy #$10
    bcs !useMidTable+

    // Low frequencies (0x0000-0x0FFF)
    // index = (high_byte << 4) | (low_byte >> 4)
    tya
    asl
    asl
    asl
    asl
    sta !tempOra+ + 1       // Self-modify the ORA operand
    ldy #0
    lda (zpRegPtr), y       // Get freq low byte
    lsr
    lsr
    lsr
    lsr
!tempOra:
    ora #$00
    tax
    lda FreqToBarLo, x
    tax
    jmp !gotBar+

!useMidTable:
    // Mid frequencies (0x1000-0x3FFF)
    lda zpTempByte
    sec
    sbc #$10
    asl
    asl
    sta !tempOra2+ + 1
    ldy #0
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    lsr
    lsr
!tempOra2:
    ora #$00
    tax
    lda FreqToBarMid, x
    tax
    jmp !gotBar+

!useHighTable:
    // High frequencies (>= 0x4000)
    ldy zpTempByte
    lda FreqToBarHi, y
    tax

!gotBar:
    // X = bar index
    // Get ADSR register (offset 6) for release rate
    ldy #6
    lda (zpRegPtr), y
    and #$0f
    tay
    lda releaseRateHi, y
    ldy zpVoiceIdx
    sta voiceReleaseHi, y

    ldy #6
    lda (zpRegPtr), y
    and #$0f
    tay
    lda releaseRateLo, y
    ldy zpVoiceIdx
    sta voiceReleaseLo, y

    // Get sustain level (upper nibble of ADSR)
    ldy #6
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    tay
    //; Claims on a shared bar ADD together (saturating at MAX_BAR_HEIGHT):
    //; simultaneous voices reinforce a bar instead of the loudest silently
    //; hiding the rest. UpdateBars consumes and clears the accumulator.
    lda sustainToHeight, y
    clc
    adc targetBarHeights, x
    bcs !clamp+
    cmp #MAX_BAR_HEIGHT
    bcc !store+
!clamp:
    lda #MAX_BAR_HEIGHT
!store:
    sta targetBarHeights, x

    //; Last claimant's release rate drives the bar's fall once abandoned
    lda zpVoiceIdx
    sta barVoiceMap, x

    //; Tag the bar with the voice's waveform family for the Voice Waveform
    //; colour mode (reg 4 is live here - the gate is on)
    ldy #4
    lda (zpRegPtr), y
    lsr
    lsr
    lsr
    lsr
    tay
    lda waveFamilyTable, y
    sta barWaveMap, x
#if SPECTROMETER_NEWEST_NOTE
    //; No note state without the envelope: the family's newest bar is the one
    //; it claimed last.
    lsr
    lsr
    lsr
    tay
    txa
    sta newestBar, y
#endif

    rts

#endif // SPECTROMETER_ADSR
#endif // !SPECTROMETER_BAKED (live SID-register analysis)

//; =============================================================================
//; BAR ANIMATION UPDATE
//;
//; targetBarHeights is a per-frame accumulator: the analysis pass ADDs every
//; live claim into it (saturating at MAX_BAR_HEIGHT) and UpdateBars consumes
//; and clears it here, so gated/ringing voices must re-claim every frame.
//;
//; Motion-shaped to match the site's HVSC-browser visualizer:
//;  * Rising bars ease out - each frame covers half the remaining gap (+1),
//;    instead of a fixed linear step.
//;  * A claim BELOW the current height eases down by ceil(gap/2) per frame,
//;    but never faster than the decay cap (height/8 + 1). Without the cap a
//;    quiet voice claiming a tall bar chopped the loud note's tail in a
//;    couple of frames, and a fast ADSR release ringing down collapsed a
//;    full bar almost instantly - both read as jarring flicker.
//;  * Abandoned bars (no claim this frame) fall at their voice's release
//;    rate, likewise capped at 1/8th of their height per frame (an
//;    exponential-looking tail).
//; =============================================================================

decayFallLo: .byte 0
decayFallHi: .byte 0

UpdateBars:
    ldx #NUM_FREQUENCY_BARS - 1
!loop:
    ldy barHeights, x
    lda targetBarHeights, x
    beq !decay+

    cmp barHeights, x
    beq !consumed+
    bcs !rise+

    //; Claim below current height: ease down by ceil(gap/2) per frame,
    //; capped at the decay rate (height/8 + 1) so a weaker claim can't yank a
    //; tall bar down.
    tya
    sec
    sbc targetBarHeights, x     //; A = gap (>= 1), carry set
    adc #$00                    //; A = gap + 1
    lsr                         //; ceil(gap/2)
    cmp decayFallHiTab + 8, y   //; 8 entries on is height/8 + 1
    bcc !useGapStep+
    lda decayFallHiTab + 8, y
!useGapStep:
    sta !fallAmt+ + 1
    tya
    sec
!fallAmt:
    sbc #$00
    sta barHeights, x

!consumed:
#if !SPECTROMETER_BAKED
    //; Live/shadow: targetBarHeights is a per-frame accumulator the analysis refills
    //; every frame, so consume (clear) it here. BAKED: TickBakedFrame writes every
    //; bar's target every frame (the interpolated column), so there is nothing to
    //; consume and clearing it would only send a bar down the decay path for no
    //; reason.
    lda #$00
    sta targetBarHeights, x
#endif
    dex
    bpl !loop-
    rts

!rise:
    //; A = target (> current height), carry set. bar += (target - bar) / 2 + 1.
    sbc barHeights, x           //; diff >= 1
    lsr                         //; diff/2
    sec                         //; the +1 (carry into ADC)
    adc barHeights, x
    cmp targetBarHeights, x
    bcc !storeRise+
    //; Reached (or passed) the target: snap onto it.
    lda #$00
    sta barHeightsLo, x
    lda targetBarHeights, x
!storeRise:
    sta barHeights, x
#if !SPECTROMETER_BAKED
    lda #$00
    sta targetBarHeights, x     //; live/shadow only - keep baked target latched, see !consumed
#endif
    dex
    bpl !loop-
    rts

!decay:
    tya
    ora barHeightsLo, x
    beq !next+

#if !SPECTROMETER_ADSR && !SPECTROMETER_BAKED
    //; fall = min(voice release rate, proportional cap), the cap being height/8
    //; from the decayFall tables. (In ADSR mode the envelope drives release
    //; explicitly, so the cap alone handles the few genuinely abandoned bars.)
    lda decayFallHiTab, y
    sta decayFallHi
    lda decayFallLoTab, y
    sta decayFallLo
    ldy barVoiceMap, x
    lda voiceReleaseHi, y
    cmp decayFallHi
    bcc !useRelease+
    bne !doFall+
    lda voiceReleaseLo, y
    cmp decayFallLo
    bcs !doFall+
!useRelease:
    lda voiceReleaseLo, y
    sta decayFallLo
    lda voiceReleaseHi, y
    sta decayFallHi

!doFall:
    sec
    lda barHeightsLo, x
    sbc decayFallLo
    sta barHeightsLo, x
    lda barHeights, x
    sbc decayFallHi
#else
    //; Proportional cap alone: fall = height/8 in 8.8 fixed point, from the
    //; decayFall tables.
    sec
    lda barHeightsLo, x
    sbc decayFallLoTab, y
    sta barHeightsLo, x
    tya
    sbc decayFallHiTab, y
#endif
    bcs !storeFall+
    lda #$00
    sta barHeightsLo, x
!storeFall:
    sta barHeights, x

!next:
    dex
    bmi !done+
    jmp !loop-
!done:
    rts

//; =============================================================================
//; SMOOTHING ALGORITHM
//; =============================================================================

//; No player calls this at present: INC/barrender.asm smooths each bar as it
//; draws it.
ApplySmoothing:

    ldx #NUM_FREQUENCY_BARS - 1
!loop:
    clc
    lda barHeights + 0, x
    ldy barHeights - 1, x
    adc neighbourSmoothVals, y
    ldy barHeights + 1, x
    adc neighbourSmoothVals, y
    ldy barHeights - 2, x
    adc neighbourSmoothVals2, y
    ldy barHeights + 2, x
    adc neighbourSmoothVals2, y
    cmp #MAX_BAR_HEIGHT
    bcc !skip+
    lda #MAX_BAR_HEIGHT
!skip:
    sta smoothedHeights, x
    dex
    bpl !loop-
    rts

//; =============================================================================
//; INITIALIZATION HELPER
//; =============================================================================

InitializeBarArrays:
    ldy #$00
    lda #$00
!loop:
    sta barHeights - 2, y
    sta smoothedHeights - 2, y
    iny
    cpy #NUM_FREQUENCY_BARS + 4
    bne !loop-
    rts

#if SPECTROMETER_BAKED
//; =============================================================================
//; BAKED FFT SPECTROMETER PLAYBACK  (split / product vector quantization)
//;
//; Instead of deriving bars from SID registers, replay a precomputed FFT
//; bar-height stream baked into the PRG by the web app. The 40 bars are split into
//; bakedNumSegments segments of bakedSegWidth bars each; every segment carries its
//; OWN 256-entry codebook and its OWN per-keyframe index, so segments animate
//; independently - a slowly-drifting part of the spectrum keeps updating even while
//; another part holds, which stops the whole column freezing on one shared
//; prototype. Total codebook bytes are the same as a single 40-wide book
//; (256 * 40).
//;
//; The exporter chooses the segment count PER TUNE: 5 (x8 bars, best detail) when
//; the index fits RAM at the chosen keyframe rate - which is most tunes, since a
//; looped tune stores just one cycle - dropping to 4/2/1 for a long one so it
//; animates the whole way through instead of stopping at a memory cap. So the
//; decoder reads the count and width from the data block rather than baking them in.
//;
//;   bakedCodebookPtr   ($50/$51)  page-aligned base of the codebook. It is stored
//;                                 TRANSPOSED - one 256-byte page per bar - so bar b's
//;                                 value for entry `index` is at base + b*256 + index,
//;                                 read as `lda base_b,X` (X=index): no multiply, and a
//;                                 consistent 4-cycle access thanks to the page align.
//;   bakedIndexStart    ($52/$53)  index streams, as public/phrase-pack.js packs
//;                                 them. Each segment is a list of 3-byte phrases:
//;                                 a length in keyframes (1..255) and the offset
//;                                 its indices are read from, one byte a keyframe.
//;                                 A passage the tune repeats is stored once and
//;                                 pointed at again. The block opens with four
//;                                 tables of one byte per segment: the offset of
//;                                 its first phrase (lo, hi) and of the phrase
//;                                 that starts at the loop keyframe (lo, hi). All
//;                                 offsets count from bakedIndexStart.
//;   bakedNumKeyframes  ($54/$55)  number of keyframes
//;   bakedLoopStart     ($56/$57)  keyframe to wrap to at end of stream
//;   bakedNumSegments   ($58)      segment count (1,2,4,5)
//;   bakedSegWidth      ($59)      bars per segment (= 40 / bakedNumSegments)
//;   bakedLastKfFrames  ($75)      raster frames the LAST keyframe lasts before
//;                                 the wrap (1..bakedFrameDivisor; 0 = the divisor).
//;                                 A tune's loop is a whole number of frames but
//;                                 not always of keyframes, so the exporter stores
//;                                 ceil(period / divisor) keyframes and shortens
//;                                 the last one: each pass of the stored cycle
//;                                 then lasts exactly the tune's period and the
//;                                 bars never drift against the music.
//;
//; The bars of a segment all share that segment's index; the page just steps by one
//; per bar.
//;
//; Keyframes arrive every bakedFrameDivisor raster frames (1/2/3 = 50/25/16.66
//; Hz). Rather than holding each one until the next lands, the decoder runs one
//; keyframe AHEAD of the display and interpolates: bakedNext holds the keyframe
//; just decoded, the target column walks from the current keyframe to it in
//; equal steps over the frames in between, and lands on it exactly as it
//; becomes current. Held keyframes gave every bar a 25 Hz sawtooth (a jump,
//; then UpdateBars easing toward it for a frame); interpolated ones halve the
//; error against the 50 Hz analysis, and make 16.66 Hz keyframes smoother than
//; held 25 Hz ones - which is what lets a long tune trade frame rate for
//; spectral detail. The walk is 8.8 fixed point per bar, seeded with a half so
//; the shown height rounds to nearest: step = (next - cur) * (65536 / divisor)
//; >> 8, read from a 256-entry signed table built at init (tweenMult, 24-bit
//; accumulate so 1/3 carries its fraction). spectrometer-bake.js tweenColumn()
//; models this bit-exactly and scripts/test-baked-decoder.js diffs the two.
//;
//; No zero page used (self-modifying operands), so it is safe alongside the music.
//; =============================================================================

.var BAKED_MAX_SEGMENTS = 5              //; buffer size only; actual count is runtime

bakedKfCountLo:   .byte $00
bakedKfCountHi:   .byte $00
bakedSegCtr:      .byte $00              //; current segment (0..segments-1) during decode
bakedBarsLeft:    .byte $00              //; bars remaining in the current segment
bakedFrameCtr:    .byte $00              //; frames until the next keyframe (see TickBakedFrame)
bakedKfFrames:    .byte $00              //; frames the keyframe being shown lasts (divisor, or bakedLastKfFrames for the last)
bakedJustLooped:  .byte $00              //; set to 1 on the frame the last keyframe shows; player consumes it
bakedWrapPending: .byte $00              //; the decode ran ahead over the wrap; promoted to bakedJustLooped next keyframe
segIdx:           .fill BAKED_MAX_SEGMENTS, $00
//; Per segment: where the next index byte is, how many keyframes the phrase still
//; has, and where the phrase after it is.
bakedIdxPtrLo:    .fill BAKED_MAX_SEGMENTS, $00
bakedIdxPtrHi:    .fill BAKED_MAX_SEGMENTS, $00
bakedRunLeft:     .fill BAKED_MAX_SEGMENTS, $00
bakedPhrasePtrLo: .fill BAKED_MAX_SEGMENTS, $00
bakedPhrasePtrHi: .fill BAKED_MAX_SEGMENTS, $00
bakedPhrase:      .fill 3, $00           //; the phrase NextPhrase is reading

//; Interpolation state. bakedNext is the keyframe decoded ahead; bakedAcc is the
//; column on show in 8.8 (its high byte is targetBarHeights); bakedStep is the
//; signed 8.8 change per frame toward bakedNext.
bakedNext:        .fill NUM_FREQUENCY_BARS, $00
bakedAccLo:       .fill NUM_FREQUENCY_BARS, $00
bakedAccHi:       .fill NUM_FREQUENCY_BARS, $00
bakedStepLo:      .fill NUM_FREQUENCY_BARS, $00
bakedStepHi:      .fill NUM_FREQUENCY_BARS, $00
//; delta (signed byte, two's complement index) -> per-frame step in 8.8
bakedTweenLo:     .fill 256, $00
bakedTweenHi:     .fill 256, $00
//; 256 / divisor - the 8.8 step for a delta of one - with a fraction byte
//; below it (frac, lo, hi), indexed by divisor 0..3: one frame per keyframe
//; needs no steps at all.
tweenMultLo:      .byte $00, $00, $00, $55
tweenMultMid:     .byte $00, $00, $80, $55
tweenMultHi:      .byte $00, $00, $00, $00
tweenAcc:         .byte $00, $00, $00

//; Call once per frame. Every bakedFrameDivisor frames the keyframe decoded
//; ahead becomes the target and the next one is decoded; the frames between
//; step the target toward that next keyframe. The last keyframe of the stream
//; lasts bakedLastKfFrames instead; when that is shorter, the walk toward the
//; loop keyframe is cut short and the column lands on it a frame or two early.
TickBakedFrame:
    lda bakedFrameCtr
    bne !tween+
    lda bakedFrameDivisor
    sta bakedKfFrames
    jsr AdvanceBakedKeyframe             //; sets bakedKfFrames when it shows the last keyframe
    lda bakedKfFrames
    sta bakedFrameCtr
    dec bakedFrameCtr
    rts
!tween:
    dec bakedFrameCtr
    ldx #NUM_FREQUENCY_BARS - 1
!loop:
    clc
    lda bakedAccLo, x
    adc bakedStepLo, x
    sta bakedAccLo, x
    lda bakedAccHi, x
    adc bakedStepHi, x
    sta bakedAccHi, x
    sta targetBarHeights, x
    dex
    bpl !loop-
    rts

//; The keyframe in bakedNext becomes the column on show; decode the one after
//; it and work out the per-frame step toward it.
AdvanceBakedKeyframe:
    ldx #NUM_FREQUENCY_BARS - 1
!show:
    lda bakedNext, x
    sta bakedAccHi, x
    sta targetBarHeights, x
    dex
    bpl !show-

    //; The wrap the decode ran into last time lands now, with the last keyframe
    //; on show.
    lda bakedWrapPending
    beq !noWrap+
    lda #$00
    sta bakedWrapPending
    lda #$01
    sta bakedJustLooped
    lda bakedLastKfFrames
    beq !noWrap+                         //; 0: the last keyframe lasts the divisor like the rest
    sta bakedKfFrames
!noWrap:

    jsr DecodeBakedFrame

    lda bakedFrameDivisor
    cmp #$02
    bcc !done+                           //; 50 fps: every frame is a keyframe, nothing to step
    ldx #NUM_FREQUENCY_BARS - 1
!step:
    lda bakedNext, x
    sec
    sbc bakedAccHi, x
    tay                                  //; Y = delta as a two's-complement byte
    lda bakedTweenLo, y
    sta bakedStepLo, x
    lda bakedTweenHi, y
    sta bakedStepHi, x
    lda #$80                             //; round to nearest on the way
    sta bakedAccLo, x
    dex
    bpl !step-
!done:
    rts

//; Point every segment at a phrase from the block's tables: A = 0 for its first,
//; twice the segment count for the one at the loop keyframe.
SetPhrasePointers:
    clc
    adc bakedIndexStart
    sta !lo+ + 1
    lda bakedIndexStart + 1
    adc #$00
    sta !lo+ + 2
    clc
    lda !lo+ + 1
    adc bakedNumSegments
    sta !hi+ + 1
    lda !lo+ + 2
    adc #$00
    sta !hi+ + 2
    ldx bakedNumSegments
    dex
!seg:
    clc
!lo:
    lda $ffff, x
    adc bakedIndexStart
    sta bakedPhrasePtrLo, x
!hi:
    lda $ffff, x
    adc bakedIndexStart + 1
    sta bakedPhrasePtrHi, x
    lda #$00
    sta bakedRunLeft, x                  //; the next decode reads the phrase
    dex
    bpl !seg-
    rts

//; Start segment X's next phrase. Keeps X.
NextPhrase:
    lda bakedPhrasePtrLo, x
    sta !read+ + 1
    lda bakedPhrasePtrHi, x
    sta !read+ + 2
    ldy #$02
!read:
    lda $ffff, y
    sta bakedPhrase, y
    dey
    bpl !read-
    sta bakedRunLeft, x                  //; A = its first byte, the length
    clc
    lda bakedPhrase + 1
    adc bakedIndexStart
    sta bakedIdxPtrLo, x
    lda bakedPhrase + 2
    adc bakedIndexStart + 1
    sta bakedIdxPtrHi, x
    clc
    lda bakedPhrasePtrLo, x
    adc #$03
    sta bakedPhrasePtrLo, x
    bcc !done+
    inc bakedPhrasePtrHi, x
!done:
    rts

//; Build the delta -> step table for this export's divisor: entry i is
//; i * 65536 / divisor as 8.8, accumulated in 24 bits so the fraction of a
//; third is carried; the negative half (i >= 128, i.e. delta = i - 256) is
//; accumulated downward from zero so it is exactly the negated positive half.
BuildTweenTable:
    ldx bakedFrameDivisor
    txa
    and #$03
    tax
    lda tweenMultLo, x
    sta !mult0+ + 1
    sta !nmult0+ + 1
    lda tweenMultMid, x
    sta !mult1+ + 1
    sta !nmult1+ + 1
    lda tweenMultHi, x
    sta !mult2+ + 1
    sta !nmult2+ + 1

    lda #$00
    sta tweenAcc
    sta tweenAcc + 1
    sta tweenAcc + 2
    ldx #$00
!pos:
    lda tweenAcc + 1
    sta bakedTweenLo, x
    lda tweenAcc + 2
    sta bakedTweenHi, x
    clc
    lda tweenAcc
!mult0:
    adc #$00
    sta tweenAcc
    lda tweenAcc + 1
!mult1:
    adc #$00
    sta tweenAcc + 1
    lda tweenAcc + 2
!mult2:
    adc #$00
    sta tweenAcc + 2
    inx
    bpl !pos-                            //; 0..127

    lda #$00
    sta tweenAcc
    sta tweenAcc + 1
    sta tweenAcc + 2
    ldx #$ff
!neg:
    sec
    lda tweenAcc
!nmult0:
    sbc #$00
    sta tweenAcc
    lda tweenAcc + 1
!nmult1:
    sbc #$00
    sta tweenAcc + 1
    lda tweenAcc + 2
!nmult2:
    sbc #$00
    sta tweenAcc + 2
    lda tweenAcc + 1
    sta bakedTweenLo, x
    lda tweenAcc + 2
    sta bakedTweenHi, x
    dex
    bmi !neg-                            //; 255 down to 128
    rts

InitBaked:
    lda #$00
    sta bakedKfCountLo
    sta bakedKfCountHi
    sta bakedFrameCtr                    //; 0 -> the first frame shows keyframe 0
    sta bakedWrapPending
    sta bakedJustLooped
    ldx #NUM_FREQUENCY_BARS - 1
!clear:
    sta bakedNext, x
    sta bakedAccLo, x
    sta bakedAccHi, x
    sta bakedStepLo, x
    sta bakedStepHi, x
    dex
    bpl !clear-

    jsr BuildTweenTable

    lda #$00
    jsr SetPhrasePointers
    //; Decode keyframe 0 ahead, so the first TickBakedFrame has it to show.
    jmp DecodeBakedFrame                 //; tail call: its rts returns to our caller

//; Decode the next keyframe of the stream into bakedNext and step the stream on,
//; wrapping to the loop point at its end (flagged in bakedWrapPending).
DecodeBakedFrame:
    //; read this keyframe's index byte for each segment from the phrase it is in,
    //; then step that segment's pointer on by one keyframe
    ldx bakedNumSegments
    dex
!read:
    lda bakedRunLeft, x
    bne !inPhrase+
    jsr NextPhrase
!inPhrase:
    dec bakedRunLeft, x
    lda bakedIdxPtrLo, x
    sta !fetch+ + 1
    lda bakedIdxPtrHi, x
    sta !fetch+ + 2
!fetch:
    lda $ffff                       //; operand = the segment's index for this keyframe
    sta segIdx, x
    inc bakedIdxPtrLo, x
    bne !noCarry+
    inc bakedIdxPtrHi, x
!noCarry:
    dex
    bpl !read-

    //; codebook read pointer starts at the (page-aligned) codebook base; the high
    //; byte steps one page per bar, the low byte stays 0 so `lda base,X` is 4 cycles.
    lda bakedCodebookPtr
    sta bakedRead + 1
    lda bakedCodebookPtr + 1
    sta bakedRead + 2

    ldy #$00                        //; Y = global bar 0..numBars-1 (target offset)
    lda #$00
    sta bakedSegCtr
!segLoop:
    ldx bakedSegCtr
    lda segIdx, x
    tax                             //; X = this segment's codebook index (shared by its bars)
    lda bakedSegWidth
    sta bakedBarsLeft
!barLoop:
bakedRead:
    lda $ffff, x                    //; codebook[bar page + index]  (operand hi = current bar page)
    sta bakedNext, y
    inc bakedRead + 2               //; next bar -> next 256-byte page
    iny
    dec bakedBarsLeft
    bne !barLoop-
    inc bakedSegCtr
    lda bakedSegCtr
    cmp bakedNumSegments
    bne !segLoop-

    //; advance keyframe counter; wrap back to the loop point at end of stream
    inc bakedKfCountLo
    bne !checkWrap+
    inc bakedKfCountHi
!checkWrap:
    lda bakedKfCountLo
    cmp bakedNumKeyframes
    bne !done+
    lda bakedKfCountHi
    cmp bakedNumKeyframes + 1
    bne !done+
    //; End of stream: loop back to the loop point (not the very start) so the
    //; visualization stays in sync with the tune's own audio loop.
    lda bakedLoopStart
    sta bakedKfCountLo
    lda bakedLoopStart + 1
    sta bakedKfCountHi
    lda #$01                        //; flag the wrap; it reaches the player when this keyframe shows
    sta bakedWrapPending
    lda bakedNumSegments            //; re-point every segment at its loop phrase
    asl
    jmp SetPhrasePointers           //; tail call: its rts returns to our caller
!done:
    rts
#endif // SPECTROMETER_BAKED


#endif // !GFX_DONOR
