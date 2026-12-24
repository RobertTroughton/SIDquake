//; =============================================================================
//; SpectrumHarmonicsTest.asm - assembles the live ADSR bar analysis on its own
//; so scripts/test-spectrum-harmonics.js can run it in the 6510 emulator and
//; check the harmonic series each waveform claims and the $D418 volume scale.
//;
//; Build:  java -jar KickAss.jar SIDPlayers/tests/SpectrumHarmonicsTest.asm \
//;                 -binfile -o <out>.bin
//; The .bin loads at $0800. Fixed entry points (see the runner):
//;   $0800  jmp AnalyzeSIDRegisters  - one frame of analysis
//;   $0803  .word sidRegisterMirror   - chip 1's 25 registers
//;   $0805  .word targetBarHeights    - the claims of the frame
//;   $0807  .word volScale            - the volume scale (sixteenths)
//;   $0809  .word harmonicTable       - the series, for the runner to read
//; -define NO_HARMONICS assembles the octave ghosts instead of the series
//; ($0809 is then 0), -define SPECTROMETER_FILTER the filter roll-off,
//; -define SPECTROMETER_ENVELOPE_CURVE the SID's decay and release curve.
//; =============================================================================

//; Constants the spectrometer module expects from its host player. These match
//; RaistlinBars.
.const NUM_FREQUENCY_BARS   = 40
.const TOP_SPECTRUM_HEIGHT  = 14
.const MAX_BAR_HEIGHT       = TOP_SPECTRUM_HEIGHT * 8 - 1
.const BAR_INCREASE_RATE    = 1
.const BAR_DECREASE_RATE    = 1
.const DATA_ADDRESS         = $0700

#define SPECTROMETER_ADSR
#if !NO_HARMONICS
#define SPECTROMETER_HARMONICS
#endif
#define SPECTROMETER_VOLUME

* = $0800 "test entry"

    jmp AnalyzeSIDRegisters             //; $0800
    .word sidRegisterMirror             //; $0803
    .word targetBarHeights              //; $0805
    .word volScale                      //; $0807
#if SPECTROMETER_HARMONICS
    .word harmonicTable                 //; $0809
#else
    .word $0000                         //; $0809
#endif

#import "../INC/common.asm"
#import "../INC/spectrometer.asm"
#import "../INC/freqtable.asm"

sidRegisterMirror: .fill SIDMIRROR_SIZE, 0

* = DATA_ADDRESS "data block"
    .fill $100, 0
