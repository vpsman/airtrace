#pragma once
#include <stdbool.h>
#include <stdatomic.h>
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "iq_queue.h"
#include "wifi_counts.h"

void poe_main(void);
bool poe_radio_init(void);
bool poe_wifi_tune(unsigned ch);
size_t poe_wifi_report(unsigned ch, bool names, wifi_inventory_t inv, uint8_t *out, size_t cap);
bool poe_radio_start(uint32_t hz, unsigned rate);
void poe_radio_stop(void);
bool poe_worker_init(void);
bool poe_worker_start(unsigned rate);
void poe_worker_stop(void);
void poe_update_init(void);
bool poe_pause(void);
void poe_resume(void);
extern iq_queue_t poe_iq;
extern atomic_uint poe_batches, poe_errors, poe_wifi_reused, poe_overflows, poe_bank_error, poe_peak_cycles;
extern atomic_bool poe_streaming;
extern atomic_uint poe_pair_backlog;
#ifdef AIRTRACE_WIDEBAND
extern atomic_uint fft_incomplete, fft_timeouts, fft_reports, fft_last_error;
#endif
