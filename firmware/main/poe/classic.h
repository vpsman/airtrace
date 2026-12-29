// SPDX-License-Identifier: GPL-3.0-or-later
// Passive general inquiry responses, Bluetooth Core Vol 2 Part B §§6.5,7.
// CPU0 searches complete data in the transmit buffer, off the ADC path.
#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <string.h>

enum { CLASSIC_SAMPLES = 200000, CLASSIC_LIMIT = 64 };

static unsigned classic_bit(const uint8_t *p, unsigned i) {
    return (p[(i / 32) * 10 + (i / 8 % 4) * 2] >> (7 - i % 8)) & 1;
}

static uint32_t classic_field(const uint8_t *bits, unsigned n) {
    uint32_t v = 0;
    while (n) v = (v << 1) | bits[--n];
    return v;
}

static unsigned classic_check(const uint8_t *bits, unsigned n, unsigned width, unsigned poly) {
    unsigned state = 0;
    for (unsigned i = 0; i < n; i++) {
        unsigned feedback = ((state >> (width - 1)) & 1) ^ bits[i];
        state <<= 1;
        if (feedback) state ^= poly;
    }
    return state & ((1u << width) - 1);
}

static uint64_t classic_response(const uint8_t *src, unsigned start, unsigned inv) {
    // Four trailer bits follow the 68-bit inquiry code. DCI is zero.
    uint8_t header[18], payload[160], plain[160];
    for (unsigned i = 0; i < 18; i++) {
        unsigned n = start + 144 + i * 6;
        unsigned ones = classic_bit(src,n) + classic_bit(src,n+2) + classic_bit(src,n+4);
        header[i] = (ones >= 2) ^ inv;
    }
    unsigned state = 0;
    for (unsigned seed = 96; seed < 128; seed++) {
        unsigned s = seed;
        for (unsigned i = 0; i < 18; i++) {
            unsigned bit = s >> 6;
            plain[i] = header[i] ^ bit;
            s = ((s << 1) & 127) ^ (bit * 17);
        }
        if (classic_field(plain+3,4) == 2 && !classic_check(plain,18,8,0xa7)) {
            state = s;
            break;
        }
    }
    if (!state) return 0;
    static const uint8_t columns[15] = {26,13,28,14,7,25,22,11,31,21,16,8,4,2,1};
    for (unsigned i = 0; i < 16; i++) {
        unsigned syndrome = 0;
        for (unsigned j = 0; j < 15; j++) {
            unsigned b = classic_bit(src,start+252+30*i+2*j) ^ inv;
            if (b) syndrome ^= columns[j];
            if (j < 10) payload[10*i+j] = b;
        }
        if (syndrome) {
            unsigned j = 0;
            while (j < 15 && columns[j] != syndrome) j++;
            if (j == 15) return 0;
            if (j < 10) payload[10*i+j] ^= 1;
        }
    }
    for (unsigned i = 0; i < 160; i++) {
        unsigned bit = state >> 6;
        plain[i] = payload[i] ^ bit;
        state = ((state << 1) & 127) ^ (bit * 17);
    }
    if (classic_field(plain+62,2) != 2 || classic_check(plain,160,16,0x1021)) return 0;
    uint32_t lap = classic_field(plain+34,24);
    if ((lap & 0xffffc0u) == 0x9e8b00) return 0;
    uint64_t sync = (uint64_t)((lap & 0x800000) ? 0x13 : 0x2c) << 58;
    for (unsigned i = 0; i < 58; i++) sync |= (uint64_t)plain[i] << i;
    sync ^= UINT64_C(0x83848d96bbcc54fc);
    for (int i = 29; i >= 0; i--)
        if ((sync >> (34+i)) & 1) sync ^= UINT64_C(0x585713da9) << i;
    uint64_t id = ((uint64_t)classic_field(plain+64,24) << 24) | lap;
    return sync || id == UINT64_C(0xffffffffffff) ? 0 : id;
}

// The sync prefilter must match. Tolerate one bad decision elsewhere
// in the access code only if all independent FHS checks subsequently pass.
static uint64_t classic_candidate(const uint8_t *src, unsigned start, unsigned inv) {
    unsigned errors = 0;
    for (unsigned i = 0; i < 72; i++) {
        unsigned expected = i < 4 ? i % 2 : i >= 68 ? 1 - i % 2 :
            (UINT64_C(0x4e7a2cce331a3ae2) >> (i-4)) & 1;
        errors += (classic_bit(src,start+2*i) ^ inv) != expected;
        if (errors > 1) return 0;
    }
    return classic_response(src,start,inv);
}

// Test eight alignments and both polarities in parallel. Each table
// compares four interleaved GIAC bits for all offsets within one byte.
// Only the network task calls this, after copying complete ADC blocks.
static uint16_t classic_masks[3][256];
static void classic_init(void) {
    static bool ready;
    if (ready) return;
    for (unsigned j = 0; j < 3; j++) {
        for (unsigned shift = 0; shift < 8; shift++) {
            unsigned key = 0, mask = 0xAAu >> (shift & 1);
            for (unsigned k = 0; k < 4; k++) {
                unsigned i = 16 + 8*j + (shift & 1) + 2*k;
                unsigned b = (0x331a3ae2u >> ((i-shift)/2-4)) & 1;
                key |= b << (7-2*k-(shift & 1));
            }
            for (unsigned b = 0; b < 256; b++) {
                if ((b & mask) == key) classic_masks[j][b] |= 1u << shift;
                if ((b & mask) == (key ^ mask)) classic_masks[j][b] |= 256u << shift;
            }
        }
    }
    ready = true;
}

typedef struct {
    unsigned cursor, next[2], count;
    uint8_t rows[CLASSIC_LIMIT][10];
} classic_scan_t;

static unsigned classic_byte(const uint8_t *src, unsigned n) {
    return src[(n/4)*10 + (n%4)*2];
}

static void classic_feed(classic_scan_t *s, uint8_t *visit, unsigned bytes) {
    if (bytes < 12500 + 240) return;
    unsigned available = bytes >= 75000 ? CLASSIC_SAMPLES : (bytes-12500)/10 * 32;
    // Defer the last seven possible alignments until the next block.
    unsigned limit = available == CLASSIC_SAMPLES ? available-730 : available-737;
    classic_init();
    for (; s->cursor < limit; s->cursor += 8) {
        for (unsigned lane = 0; lane < 2; lane++) {
            const uint8_t *src = visit + 12500 + lane;
            unsigned n = s->cursor/8 + 2;
            unsigned candidates = classic_masks[0][classic_byte(src,n)] &
                                  classic_masks[1][classic_byte(src,n+1)] &
                                  classic_masks[2][classic_byte(src,n+2)];
            while (candidates && s->count < CLASSIC_LIMIT) {
                unsigned index = __builtin_ctz(candidates);
                candidates &= candidates-1;
                unsigned start = s->cursor + (index & 7);
                if (start < s->next[lane] || start+730 >= available) continue;
                uint64_t id = classic_candidate(src,start,index/8);
                if (!id) continue;
                s->next[lane] = start + 2;
                uint8_t *row = s->rows[s->count++];
                unsigned end = start + 134;
                row[0] = lane;
                row[1] = end >> 16;
                row[2] = end >> 8;
                row[3] = end;
                for (unsigned k = 0; k < 6; k++) row[4+k] = id >> (40 - 8*k);
            }
        }
    }
    if (bytes < 76320) return;
    // Leave the two power bytes of every record intact for legacy clients.
    uint8_t *out = visit + 75000;
    memcpy(out, "AT-FHS01", 8);
    out[10] = s->count;
    for (unsigned i = 0; i < s->count; i++) {
        memcpy(out+20+20*i,s->rows[i],4);
        memcpy(out+30+20*i,s->rows[i]+4,6);
    }
}
