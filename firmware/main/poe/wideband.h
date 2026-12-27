// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdbool.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

// One bounded response per connection, little endian. Each capture contains
// one FFT. Timestamps are CPU1 cycles relative to the first trigger at 240 MHz.
#define FFT_BINS 1024u
#define FFT_SHOTS 720u
typedef struct {
    char magic[8];
    uint32_t mhz, elapsed_us, transforms;
    uint32_t ticks[FFT_SHOTS];
    uint8_t gain[FFT_SHOTS];
    float mean[FFT_BINS];
    uint32_t peak[FFT_BINS];
    uint16_t peak_index[FFT_BINS];
} fft_report_t;
_Static_assert(sizeof(fft_report_t) == 13860, "AT-FFT02 layout");

bool poe_fft_report(unsigned mhz, unsigned count, fft_report_t *r, const atomic_bool *pause);
bool poe_fft_collect(unsigned count, fft_report_t *r, const atomic_bool *pause);
