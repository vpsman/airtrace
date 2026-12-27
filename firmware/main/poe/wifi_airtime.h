// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdbool.h>
#include <stdint.h>

// ESP32-S3 RX metadata, including FCS. Estimate transmitted microseconds,
// excluding idle intervals and the silent 2.4 GHz signal extension.
// Zero means counts only. No floating point in the driver callback.
static inline unsigned wifi_airtime_us(unsigned bytes, unsigned mode, unsigned rate,
                                       unsigned mcs, bool wide, bool sgi, bool aggregate,
                                       unsigned stbc, bool ldpc) {
    if (!bytes || bytes > 4095) return 0;
    unsigned bits = bytes * 8;
    if (mode == 0 && !aggregate) {
        // ESP-IDF WIFI_PHY_RATE_* encodings, in units of 0.5 Mb/s.
        static const uint8_t rates[] = {2,4,11,22,0,4,11,22,96,48,24,12,108,72,36,18};
        if (rate >= sizeof(rates) || !rates[rate]) return 0;
        unsigned half = rates[rate];
        if (rate < 8) return (rate < 4 ? 192 : 96) + (2 * bits + half - 1) / half;
        // Legacy OFDM: 16 service bits, six tail bits and whole symbols.
        unsigned ndbps = 2 * half;
        return 20 + 4 * ((bits + 22 + ndbps - 1) / ndbps);
    }
    // HT mixed format, one spatial stream, binary convolutional coding.
    if (mode != 1 || mcs > 7 || stbc > 1 || ldpc) return 0;
    static const uint16_t ht[2][8] = {
        {26,52,78,104,156,208,234,260}, {54,108,162,216,324,432,486,540}
    };
    unsigned ndbps = ht[wide][mcs];
    unsigned tenths = sgi ? 36 : 40;
    if (aggregate) {
        // Assume sig_len covers one MPDU. Without aggregate boundaries,
        // include its delimiter but omit shared preamble and padding.
        return ((bits + 32) * tenths + 5 * ndbps) / (10 * ndbps);
    }
    unsigned symbols = (bits + 22 + ndbps - 1) / ndbps;
    if (stbc) symbols += symbols & 1;
    // HT mixed TXTIME rounds the full data field up to a 4 us boundary
    // even with short GI (IEEE 802.11-2012, equations 20-91 and 20-92).
    return (stbc ? 40 : 36) + 4 * ((symbols * tenths + 39) / 40);
}
