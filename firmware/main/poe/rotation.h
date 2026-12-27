// SPDX-License-Identifier: GPL-3.0-or-later
// Included by ring_capture.c to share the hardware guards and PIE FIR.
// At 16 MS/s a bank interval is ~768 us. Process bank B while B+1 fills,
// and prepare B+2 for the next switch. No OS, SPI, flash or heap calls here.
#include "phase.h"
static inline __attribute__((always_inline)) void feed_bank(const uint32_t *p, unsigned off, unsigned len) {
    if (phase_mode) phase_feed(p,off,len);
    else fir_feed(p,off,len);
}
static IRAM_ATTR unsigned poe_rotate(uint32_t saved) {
    const unsigned cpp = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ / 16;
    const uint32_t ctrl = DUMP_CTRL_CIRCULAR | (1u << 16);
    REG_WRITE(DUMP_CTRL_REG, 0);
    REG_WRITE(DUMP_CONFIG_REG, DUMP_CONFIG_IQ);
    REG_WRITE(DUMP_CTRL_REG, ctrl);
    select_banks(saved, 1u);
    REG_WRITE(DUMP_CTRL_REG, ctrl | DUMP_CTRL_RUN);
    uint32_t epoch = esp_cpu_get_cycle_count();
    const unsigned w0 = REG_READ(DUMP_WRITE_INDEX_REG) & RING_MASK;
    unsigned expected = (w0 - 256u) & RING_MASK;
    unsigned start_probe = 0, end_probe = 0, bank = 0;
    bool initial = true;
    while (!atomic_load_explicit(&stop_requested, memory_order_acquire)) {
        unsigned next = (bank + 1u) % RING_BANKS;
        unsigned start = (expected + THRESHOLD) & RING_MASK;
        unsigned end = (start + THRESHOLD) & RING_MASK;
        fill_sentinels(next, start, START_GUARD);
        fill_sentinels(next, end, END_GUARD);
        unsigned busy = esp_cpu_get_cycle_count() - epoch;
        if (busy > atomic_load_explicit(&poe_peak_cycles, memory_order_relaxed))
            atomic_store_explicit(&poe_peak_cycles, busy, memory_order_relaxed);

        unsigned cursor, written;
        do {
            cursor = REG_READ(DUMP_WRITE_INDEX_REG) & RING_MASK;
            written = (cursor - expected) & RING_MASK;
            if (esp_cpu_get_cycle_count() - epoch > (RING_PAIRS - 128u) * cpp)
                return RING_FAIL_AGE;
        } while (written < THRESHOLD);
        if (written - THRESHOLD > LATE_LIMIT) return RING_FAIL_LATE;
        select_banks(saved, 1u << next);
        epoch = esp_cpu_get_cycle_count();
        while (esp_cpu_get_cycle_count() - epoch < 16u * cpp) {}

        unsigned first = initial ? find_first(bank, (w0 - 1024u) & RING_MASK, 3072u)
                                 : find_first(bank, start_probe, START_GUARD);
        unsigned last = initial ? find_end(bank, cursor, cursor, UNIT0_END_GUARD)
                                : find_end(bank, end_probe, cursor, END_GUARD);
        if (first == NOT_FOUND || (!initial && first != expected)) return RING_FAIL_START;
        if (last == NOT_FOUND) return RING_FAIL_END;
        unsigned count = (last - first) & RING_MASK;
        if (count < (initial ? MIN_PAIRS - 1024u : MIN_PAIRS) || count > MAX_PAIRS)
            return RING_FAIL_LENGTH;

        // Preserve FIR history and decimation phase across every bank and wrap.
        unsigned n = RING_PAIRS - first;
        if (n > count) n = count;
        feed_bank(bank_ptr(bank), first, n);
        if (n < count) feed_bank(bank_ptr(bank), 0, count - n);
        if (poe_iq.full) return RING_FAIL_TRANSPORT;
        initial = false;
        expected = last;
        start_probe = start;
        end_probe = end;
        bank = next;
    }
    return RING_OK;
}
