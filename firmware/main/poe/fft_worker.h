// SPDX-License-Identifier: GPL-3.0-or-later
// Included by worker.h. CPU1 owns the ADC and prepares Hann-windowed inputs.
// CPU0 transforms the preceding input while the next is being captured.
// The radio lock excludes rtl_tcp, phase, Wi-Fi and OTA during this operation.
#include "wideband.h"
_Static_assert(CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ == 240, "AT-FFT02 clock");
_Static_assert(FFT_BINS <= RING_SPEC_NFFT_MAX, "SPEC buffers too small");
_Static_assert(sizeof(fft_report_t) <= RING_BANK_STRIDE, "scratch bank overflow");
_Static_assert(2 * FFT_BINS * sizeof(uint32_t) <= RING_BANK_STRIDE, "input bank overflow");

static unsigned fft_count;
static atomic_uint produced, consumed;

// Only bank 2 is selected for the dump. Bank 0 holds statistics and bank 1
// holds two aligned FFT buffers. Nothing on CPU1 accesses PSRAM or flash.
static inline __attribute__((always_inline)) int16_t *fft_slot(unsigned seq) {
    return (int16_t *)(bank_ptr(1) + (seq & 1u) * FFT_BINS);
}

atomic_uint fft_incomplete, fft_timeouts, fft_reports, fft_last_error;

static IRAM_ATTR void fft_accumulate(fft_report_t *stats, unsigned n) {
    const int16_t *x = fft_slot(n);
    // Accumulate in native FFT slot order, reorder only once per tuning.
    for (unsigned i = 0; i < FFT_BINS; i++) {
        int32_t re = x[2*i], im = x[2*i+1];
        uint32_t power = (uint32_t)(re * re) + (uint32_t)(im * im);
        stats->mean[i] += power;
        if (power > stats->peak[i]) {
            stats->peak[i] = power;
            stats->peak_index[i] = n;
        }
    }
}

static IRAM_ATTR unsigned fft_capture(uint32_t saved) {
    fft_report_t *stats = (fft_report_t *)bank_ptr(0);
    const uint32_t ctrl = DUMP_CTRL_RUN | (1u << 15) | FFT_BINS; // 40 MS/s
    uint32_t epoch = esp_cpu_get_cycle_count();
    uint32_t first = 0;
    unsigned retries = 0;
    // Drain both slots after the last trigger. CPU0 publishes each completed
    // transform before CPU1 reads its power and reuses the slot.
    for (unsigned n = 0; n < fft_count + 2; n++) {
        while (n - atomic_load_explicit(&consumed, memory_order_acquire) >= 2) {
            if (atomic_load(&stop_requested) || esp_cpu_get_cycle_count() - epoch > 120000000u)
                return RING_FAIL_AGE;
        }
        if (atomic_load(&stop_requested)) return RING_FAIL_AGE;
        if (n >= fft_count) {
            fft_accumulate(stats, n - 2);
            continue;
        }
        const uint32_t *iq = bank_ptr(2);
        uint32_t trigger;
        for (unsigned attempt = 0; ; attempt++) {
            fill_sentinels(2, 0, FFT_BINS);
            REG_WRITE(DUMP_CTRL_REG, 0);
            REG_WRITE(DUMP_CONFIG_REG, DUMP_CONFIG_IQ);
            select_banks(saved, 4u);
            // Complete the bank ownership change before arming the dump.
            (void)REG_READ(DUMP_BANK_SELECT_REG);
            REG_WRITE(DUMP_CTRL_REG, ctrl);
            trigger = esp_cpu_get_cycle_count();
            REG_WRITE(DUMP_CTRL_REG, ctrl | (1u << 19));
            REG_WRITE(DUMP_CTRL_REG, ctrl);
            // While the ADC fills bank 2, reduce the previous result from
            // this slot. Never accumulate it again when retrying a short dump.
            if (n >= 2 && !attempt) fft_accumulate(stats, n - 2);
            while (!(REG_READ(DUMP_CTRL_REG) & (1u << 18)) &&
                   esp_cpu_get_cycle_count() - trigger < 240000u) {}
            // Even if DONE is already asserted after a mode transition,
            // keep the bank selected for at least 1024 samples at 40 MS/s
            // plus a microsecond for the final writes. Still verify every
            // sentinel and retain the existing retry and deadline limits.
            while (esp_cpu_get_cycle_count() - trigger < 6u * FFT_BINS + 240u) {}
            bool done = REG_READ(DUMP_CTRL_REG) & (1u << 18);
            REG_WRITE(DUMP_CTRL_REG, 0);
            REG_WRITE(DUMP_BANK_SELECT_REG, saved);
            unsigned i = 0;
            while (i < FFT_BINS && iq[i] != SENTINEL) i++;
            if (done && i == FFT_BINS) break;
            if (done) fft_incomplete++;
            else fft_timeouts++;
            if (++retries > 4 || atomic_load(&stop_requested))
                return done ? RING_FAIL_LENGTH : RING_FAIL_AGE;
        }
        if (!n) first = trigger;
        stats->ticks[n] = trigger - first;
        stats->gain[n] = (iq[0] >> 20) & 255;
        s3_unpack_iq10_win(iq, fft_slot(n), win2, FFT_BINS / 8);
        atomic_store_explicit(&produced, n + 1, memory_order_release);
    }
    return RING_OK;
}

bool poe_fft_collect(unsigned count, fft_report_t *r, const atomic_bool *pause) {
    static int16_t twiddles[FFT_BINS] __attribute__((aligned(16)));
    if ((count != 240 && count != FFT_SHOTS) || atomic_load(&worker_state) != IDLE ||
        dsps_fft2r_init_sc16(twiddles, FFT_BINS) != ESP_OK) return false;
    spec_setup(FFT_BINS);
    fft_report_t *stats = (fft_report_t *)bank_ptr(0);
    memset(stats, 0, sizeof(*stats));
    fft_count = count;
    atomic_store(&produced, 0);
    atomic_store(&consumed, 0);
    atomic_store(&stop_requested, false);
    int64_t deadline = esp_timer_get_time() + 500000;
    atomic_store_explicit(&worker_state, FFT_RUNNING, memory_order_release);
    unsigned n = 0;
    while (n < count && !atomic_load(pause) && esp_timer_get_time() < deadline) {
        if (atomic_load_explicit(&produced, memory_order_acquire) == n) {
            if (atomic_load(&worker_state) == IDLE && atomic_load(&produced) == n) break;
            continue;
        }
        int16_t *x = fft_slot(n);
        if (S3_FFT(x, FFT_BINS) != ESP_OK) break;
        n++;
        atomic_store_explicit(&consumed, n, memory_order_release);
    }
    if (n != count) atomic_store(&stop_requested, true);
    wait_for_idle();
    if (n != count || atomic_load(&poe_bank_error)) {
        atomic_store(&fft_last_error, atomic_load(&poe_bank_error) | (n << 8));
        return false;
    }
    fft_reports++;
    r->transforms = n;
    memcpy(r->ticks, stats->ticks, sizeof(r->ticks));
    memcpy(r->gain, stats->gain, sizeof(r->gain));
    for (unsigned i = 0; i < FFT_BINS; i++) {
        unsigned k = (FFT_BINS - bin_of[i]) % FFT_BINS; // inverted S3 spectrum
        r->mean[k] = stats->mean[i] / count;
        r->peak[k] = stats->peak[i];
        r->peak_index[k] = stats->peak_index[i];
    }
    return true;
}
