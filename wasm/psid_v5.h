// psid_v5.h - the parts of the PSID/RSID header that version 5 redefines: the
// SID chip layout, the shared text area, embedded song lengths and the FM flag.
// Shared by c64_env.h (analyser and reSID engine) and the vendored libsidplayfp
// (PSID.cpp). public/psid.js is the JS side's copy; scripts/test-psid-v5.js
// holds them all to the same answers. The spec is SID_file_format.txt in
// HVSC's DOCUMENTS.

#pragma once

#include <cstdint>
#include <cstring>

namespace psid5 {

constexpr int MAX_SIDS = 15;                    // the one at $D400 included

constexpr uint16_t FLAG_SONG_LENGTHS = 0x0400;  // a table follows the C64 data
constexpr uint16_t FLAG_FM           = 0x0800;  // needs an FM OPL chip at $DF00
constexpr uint32_t SONG_LENGTH_SIZE  = 4;       // one table entry

constexpr uint16_t SID_AREA_LAST  = 0xD7E0;     // SIDs sit in $D400-$D7E0...
constexpr uint16_t IO_AREA_FIRST  = 0xDE00;     // ...and $DE00-$DFE0
constexpr uint16_t IO_AREA_LAST   = 0xDFE0;
constexpr uint16_t IO_AREA_OFFSET = 0x0600;     // $D800 onwards continues at $DE00
constexpr uint16_t FM_PAGE        = 0xDF00;

// The bytes embedded song lengths take at the end of the file.
inline uint32_t song_lengths_size(uint16_t version, uint16_t flags, uint16_t songs) {
    return version >= 5 && (flags & FLAG_SONG_LENGTHS) ? songs * SONG_LENGTH_SIZE : 0;
}

// The addresses of SID #2 onwards that header bytes $7A (`config`) and $7B
// (`start`) describe, into `out`. Returns how many, or -1 for a layout the spec
// says to refuse: a reserved configuration, more chips than it has addresses
// for, or a chip in the FM chip's page.
inline int extra_sids(uint8_t config, uint8_t start, uint16_t flags, uint16_t out[MAX_SIDS - 1]) {
    // From each chip to the next; a pair of steps alternates.
    static const uint16_t STEPS[][2] = {
        { 0x020, 0x020 }, { 0x040, 0x040 }, { 0x080, 0x080 }, { 0x100, 0x100 },
        { 0x020, 0x060 }, { 0x020, 0x0E0 }, { 0x100, 0x300 },
    };
    const int extra = (config & 0x0F) - 1;
    const int layout = config >> 4;
    if (extra < 1) return 0;
    if (layout >= (int)(sizeof(STEPS) / sizeof(STEPS[0]))) return -1;

    const bool hasStart = !(start & 1) && ((start >= 0x42 && start <= 0x7E) || start >= 0xE0);
    uint32_t address = hasStart ? 0xD000 | (start << 4) : 0xD400 + STEPS[layout][0];
    int step = hasStart ? 0 : 1;
    for (int i = 0; i < extra; i++) {
        if (address > IO_AREA_LAST) return -1;
        if ((flags & FLAG_FM) && address >= FM_PAGE) return -1;
        out[i] = (uint16_t)address;
        const bool inSidArea = address <= SID_AREA_LAST;
        address += STEPS[layout][step];
        if (inSidArea && address > SID_AREA_LAST) address += IO_AREA_OFFSET;
        step ^= 1;
    }
    return extra;
}

// ---- Text ------------------------------------------------------------------

constexpr int TEXT_SIZE  = 96;    // name, author and released share this area
constexpr int FIELD_SIZE = 32;    // each one's share in the fixed layout

struct Text { const char* at[3]; int length[3]; };

// Find name, author and released in the header's text area. A v5 file packs
// them one after another, each ended by a null and any padding nulls; when that
// does not give three fields, and in every earlier version, they are 32 bytes
// each.
inline Text find_text(uint16_t version, const char* area) {
    auto lengthWithin = [](const char* s, int max) {
        int n = 0;
        while (n < max && s[n]) n++;
        return n;
    };
    Text text;
    if (version >= 5) {
        int at = 0, found = 0;
        while (found < 3 && at < TEXT_SIZE && area[at]) {
            text.at[found] = area + at;
            text.length[found] = lengthWithin(area + at, TEXT_SIZE - at);
            at += text.length[found++];
            while (at < TEXT_SIZE && !area[at]) at++;
        }
        if (found == 3 && at == TEXT_SIZE) return text;
    }
    for (int i = 0; i < 3; i++) {
        text.at[i] = area + i * FIELD_SIZE;
        text.length[i] = lengthWithin(text.at[i], FIELD_SIZE);
    }
    return text;
}

} // namespace psid5
