// psid.js - the PSID/RSID file header, as the JS analysis code reads it.
//
// The analyser itself parses the header in C++ (sid_processor.cpp); this is the
// JS side's one copy, used by the register pre-pass and the shadow/VU scans.
// sid-playback.js is a classic script and keeps its own reader.

const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

// Header field offsets (big-endian words unless noted).
const OFF_VERSION = 0x04;
const OFF_DATA_OFFSET = 0x06;
const OFF_LOAD = 0x08;
const OFF_INIT = 0x0a;
const OFF_PLAY = 0x0c;
const OFF_SONGS = 0x0e;
const OFF_START_SONG = 0x10;
const OFF_SPEED = 0x12;          // 32 bits, one bit per subtune
const OFF_FLAGS = 0x76;          // v2+
const OFF_SECOND_SID = 0x7a;     // v3+, one byte: $Dxx0 middle nybbles; v5: chip layout
const OFF_THIRD_SID = 0x7b;      // v4+; v5: the second chip's address
const V1_HEADER_SIZE = 0x76;

// The text area at $16: name, author and released.
const OFF_TEXT = 0x16;
const TEXT_SIZE = 96;
const FIELD_SIZE = 32;           // each one's share in the fixed layout

// v2+ flags word.
const FLAG_BASIC = 0x02;         // RSID: the tune is a BASIC program
const FLAG_CLOCK_MASK = 0x0c;
const FLAG_CLOCK_NTSC = 0x08;
const MODEL_MASK = 3;            // per-chip model field, two bits each
const MODEL_SHIFT_SID1 = 4;
const MODEL_SHIFT_SID2 = 6;
const MODEL_SHIFT_SID3 = 8;
const FLAG_SONG_LENGTHS = 0x400; // v5: a song length table follows the data
const FLAG_FM = 0x800;           // v5: needs an FM OPL chip at $DF00
const SONG_LENGTH_SIZE = 4;

// v5 chip layouts: the steps from each SID address to the next, alternating.
const SID_STEPS = [
    [0x020, 0x020], [0x040, 0x040], [0x080, 0x080], [0x100, 0x100],
    [0x020, 0x060], [0x020, 0x0e0], [0x100, 0x300],
];

// The $Dxx0 address a header byte names, or 0 for a value the spec does not
// allow (only even ones in $42-$7F and $E0-$FE are).
function sidAddress(b) {
    if ((b & 1) || !((b >= 0x42 && b <= 0x7f) || b >= 0xe0)) return 0;
    return 0xd000 | (b << 4);
}

// The addresses of SID #2 onwards in a v5 header, or null for a layout the spec
// says to refuse. The same rules as wasm/psid_v5.h.
function v5SidAddresses(config, start, needsFm) {
    const extra = (config & 0x0f) - 1;
    if (extra < 1) return [];
    const steps = SID_STEPS[config >> 4];
    if (!steps) return null;
    const list = [];
    let address = sidAddress(start), step = 0;
    if (!address) { address = 0xd400 + steps[0]; step = 1; }
    while (list.length < extra) {
        if (address > 0xdfe0 || (needsFm && address >= 0xdf00)) return null;
        list.push(address);
        const inSidArea = address <= 0xd7e0;
        address += steps[step];
        if (inSidArea && address > 0xd7e0) address += 0x600;   // $D800 on continues at $DE00
        step ^= 1;
    }
    return list;
}

// Where the C64 data ends: the end of the file, less a v5 song length table.
export function musicEnd(bytes) {
    const hasTable = be16(bytes, OFF_VERSION) >= 5 && (be16(bytes, OFF_FLAGS) & FLAG_SONG_LENGTHS);
    return bytes.length - (hasTable ? be16(bytes, OFF_SONGS) * SONG_LENGTH_SIZE : 0);
}

// [name, author, released]. A v5 file packs them one after another, each ended
// by a null and any padding nulls; when that does not give three fields, and in
// every earlier version, they are 32 bytes each.
export function readSidStrings(bytes) {
    const area = String.fromCharCode(...bytes.subarray(OFF_TEXT, OFF_TEXT + TEXT_SIZE));
    if (be16(bytes, OFF_VERSION) >= 5 && area[0] !== '\0') {
        const packed = area.replace(/\0+$/, '').split(/\0+/);
        if (packed.length === 3) return packed;
    }
    return [0, 1, 2].map((i) => area.slice(i * FIELD_SIZE, (i + 1) * FIELD_SIZE).split('\0')[0]);
}

// Fields the analysis code drives a tune from, or null when `bytes` is not a
// PSID/RSID file whose data starts inside it. An init address of 0 is the load
// address, and a load address of 0 means the first two data bytes hold it.
// `flags` is 0 below version 2. `models` are the per-chip model codes from the
// flags (0 unknown, 1 6581, 2 8580, 3 either), and `extraSidAddresses` the
// chips the header names after the one at $D400. Up to v4 that is three chips
// at most, each with its own model; in v5, 15 that share the first's. `needsFm`
// says a v5 tune also drives an FM OPL chip, which nothing here emulates.
export function parseSidHeader(bytes) {
    if (!bytes || bytes.length < V1_HEADER_SIZE) return null;
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== 'PSID' && magic !== 'RSID') return null;
    const version = be16(bytes, OFF_VERSION);
    const dataOffset = be16(bytes, OFF_DATA_OFFSET);
    if (dataOffset + 2 > bytes.length) return null;
    const hdrLoad = be16(bytes, OFF_LOAD);
    const musicStart = hdrLoad === 0 ? dataOffset + 2 : dataOffset;
    const end = musicEnd(bytes);
    if (end < bytes.length && end <= dataOffset) return null;
    const loadAddress = hdrLoad === 0 ? (bytes[dataOffset] | (bytes[dataOffset + 1] << 8)) : hdrLoad;
    const initAddress = be16(bytes, OFF_INIT) || loadAddress;
    const flags = version >= 2 ? be16(bytes, OFF_FLAGS) : 0;
    const needsFm = version >= 5 && (flags & FLAG_FM) !== 0;
    const extraSidAddresses = version >= 5
        ? v5SidAddresses(bytes[OFF_SECOND_SID], bytes[OFF_THIRD_SID], needsFm)
        : [version >= 3 ? sidAddress(bytes[OFF_SECOND_SID]) : 0,
            version >= 4 ? sidAddress(bytes[OFF_THIRD_SID]) : 0].filter(Boolean);
    if (!extraSidAddresses) return null;
    const firstModel = (flags >> MODEL_SHIFT_SID1) & MODEL_MASK;
    return {
        magic, version, dataOffset, loadAddress, musicStart, musicEnd: end,
        initAddress,
        playAddress: be16(bytes, OFF_PLAY),
        songs: be16(bytes, OFF_SONGS),
        startSong: be16(bytes, OFF_START_SONG),
        speed: be32(bytes, OFF_SPEED),
        flags,
        // Nothing here can drive a BASIC tune.
        isBasic: magic === 'RSID' && (flags & FLAG_BASIC) !== 0,
        isNtsc: (flags & FLAG_CLOCK_MASK) === FLAG_CLOCK_NTSC,
        models: version >= 5 ? new Array(extraSidAddresses.length + 1).fill(firstModel) : [
            firstModel,
            version >= 3 ? (flags >> MODEL_SHIFT_SID2) & MODEL_MASK : 0,
            version >= 4 ? (flags >> MODEL_SHIFT_SID3) & MODEL_MASK : 0,
        ],
        extraSidAddresses,
        needsFm,
    };
}
