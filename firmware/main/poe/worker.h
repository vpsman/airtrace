// SPDX-License-Identifier: GPL-3.0-or-later
// Included by ring_capture.c. Only core 0 configures/frees the filters.
// RUNNING publishes the initialized buffers, IDLE returns their ownership.
#include "esp_system.h"
enum { STARTING, IDLE, RUNNING, FFT_RUNNING };
static atomic_uint worker_state;
static atomic_bool stop_requested;
iq_queue_t poe_iq;
atomic_uint poe_bank_error, poe_overflows, poe_peak_cycles;
atomic_bool poe_streaming;

#include "rotation.h"

static void wait_for_idle(void) {
    int64_t deadline = esp_timer_get_time() + 100000;
    while (atomic_load_explicit(&worker_state, memory_order_acquire) != IDLE) {
        // Never free a live buffer or let OTA write flash under a stuck worker.
        if (esp_timer_get_time() > deadline) esp_restart();
        vTaskDelay(1);
    }
}

#ifdef AIRTRACE_WIDEBAND
#include "fft_worker.h"
#endif

IRAM_ATTR void poe_core1_main(void) {
    for (;;) {
        atomic_store_explicit(&worker_state, IDLE, memory_order_release);
        unsigned mode;
        do {
            mode = atomic_load_explicit(&worker_state, memory_order_acquire);
        } while (mode == IDLE);
        uint32_t saved = REG_READ(DUMP_BANK_SELECT_REG);
        unsigned err;
#ifdef AIRTRACE_WIDEBAND
        if (mode == FFT_RUNNING) err = fft_capture(saved);
        else
#endif
            err = poe_rotate(saved);
        REG_WRITE(DUMP_CTRL_REG, 0);
        REG_WRITE(DUMP_BANK_SELECT_REG, saved);
        atomic_store(&poe_bank_error, err);
        atomic_store(&poe_streaming, false);
    }
}

// IDF's unicore restart path only resets CPU0. Stop the manually started
// CPU1 before the bootloader can overwrite its IRAM with a different image.
static void poe_worker_shutdown(void) {
    ets_set_appcpu_boot_addr(0);
    esp_cpu_reset(1);
    esp_cpu_stall(1);
}

bool poe_worker_init(void) {
    if (esp_register_shutdown_handler(poe_worker_shutdown) != ESP_OK) return false;
    start_app_cpu();
    int64_t deadline = esp_timer_get_time() + 50000;
    while (atomic_load(&worker_state) == STARTING && esp_timer_get_time() < deadline) {}
    return atomic_load(&worker_state) == IDLE;
}

bool poe_worker_start(unsigned rate) {
    if (atomic_load(&worker_state) != IDLE ||
        (rate != 2000000 && rate != 4000000 && rate != 250000 && rate != 125000 && rate != 62500)) return false;
    pair_mode = rate == 2000000;
    if (pair_mode) memset(&pair_state, 0, sizeof(pair_state));
    phase_mode = pair_mode || rate == 4000000;
    if (phase_mode) memset(&phase, 0, sizeof(phase));
    else if (!fir_setup(16000000u / rate)) {
        fir_free();
        return false;
    }
    if (!phase_mode) fir_reset(0);
    iq_reset(&poe_iq);
    for (unsigned b = 0; b < RING_BANKS; b++) fill_sentinels(b, 0, RING_PAIRS);
    atomic_store(&poe_bank_error, RING_OK);
    atomic_store(&poe_peak_cycles, 0);
    atomic_store(&stop_requested, false);
    atomic_store(&poe_streaming, true);
    atomic_store_explicit(&worker_state, RUNNING, memory_order_release);
    return true;
}

void poe_worker_stop(void) {
    atomic_store_explicit(&stop_requested, true, memory_order_release);
    wait_for_idle();
    if (atomic_load(&poe_bank_error) == RING_FAIL_TRANSPORT) poe_overflows++;
    if (!phase_mode) fir_free();
}
