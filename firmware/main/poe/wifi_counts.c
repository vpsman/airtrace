// SPDX-License-Identifier: GPL-3.0-or-later
#include "poe.h"
#include "wifi_counts.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/task.h"

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static wifi_counts_t counts;
static int64_t started;
static unsigned listening;

static void statistics(void *buf, wifi_promiscuous_pkt_type_t type) {
    if (type != WIFI_PKT_MGMT && type != WIFI_PKT_DATA) return;
    const wifi_promiscuous_pkt_t *pkt = buf;
    if (pkt->rx_ctrl.rx_state != 0) return;
    portENTER_CRITICAL(&lock);
    const wifi_pkt_rx_ctrl_t *rx = &pkt->rx_ctrl;
    if (listening && rx->channel == listening) {
        wifi_stat_t *s = count_wifi(&counts, pkt->payload, rx->sig_len,
                                    (esp_timer_get_time() - started) / 1000);
        if (s && counts.inventory.airtime) {
            unsigned us = wifi_airtime_us(rx->sig_len, rx->sig_mode, rx->rate, rx->mcs,
                                          rx->cwb, rx->sgi, rx->aggregation, rx->stbc,
                                          rx->fec_coding);
            if (us) {
                s->timed++;
                s->us += us;
            }
        }
    }
    portEXIT_CRITICAL(&lock);
}

static void put16(uint8_t *p, unsigned v) {
    p[0] = v >> 8;
    p[1] = v;
}

// Called with the receiver lock held after CPU1 has returned the sample banks.
size_t poe_wifi_report(unsigned ch, bool names, wifi_inventory_t inv, uint8_t *out, size_t cap) {
    if (inv.automatic) names = true;
    size_t row_size = (names ? 48 : 16) + (inv.airtime ? 6 : 0);
    if (!ch || ch > 13 || cap < 16 + row_size * WIFI_ROWS || !poe_wifi_tune(ch)) return 0;
    if (esp_wifi_set_promiscuous_rx_cb(statistics) != ESP_OK) return 0;
    vTaskDelay(pdMS_TO_TICKS(8));
    portENTER_CRITICAL(&lock);
    counts.n = counts.dropped = 0;
    counts.inventory = inv;
    started = esp_timer_get_time();
    listening = ch;
    portEXIT_CRITICAL(&lock);
    vTaskDelay(pdMS_TO_TICKS(WIFI_DWELL_MS + 1));
    portENTER_CRITICAL(&lock);
    listening = 0;
    counts.inventory = (wifi_inventory_t){0};
    portEXIT_CRITICAL(&lock);
    esp_wifi_set_promiscuous_rx_cb(NULL);
    const char *version = inv.automatic ? "AT-WIFI5" : inv.discover ? "AT-WIFI4" :
                          inv.clients ? "AT-WIFI3" : names ? "AT-WIFI2" : "AT-WIFI1";
    memcpy(out, version, 8);
    put16(out + 8, ch | (inv.airtime ? 0x80 : 0));
    put16(out + 10, WIFI_DWELL_MS);
    put16(out + 12, counts.n);
    put16(out + 14, counts.dropped);
    size_t used = 16;
    for (unsigned i = 0; i < counts.n; i++) {
        wifi_stat_t *s = &counts.row[i];
        uint8_t *p = out + used;
        memcpy(p, s->mac, 6);
        p[6] = s->role;
        p[7] = names ? s->ssid_len : 0;
        put16(p + 8, s->data);
        put16(p + 10, s->beacons);
        put16(p + 12, s->retries);
        put16(p + 14, s->last_ms);
        if (inv.clients && s->role == 2) p[7] = s->ap_slot;
        used += 16;
        if (inv.airtime) {
            put16(p + 16, s->timed);
            put16(p + 18, s->us >> 16);
            put16(p + 20, s->us);
            used += 6;
        }
        if (inv.automatic && s->role == 2 && wifi_unicast(s->bssid)) {
            p[7] = 6;
            memcpy(out + used, s->bssid, 6);
            used += 6;
        } else if (s->role == 1 && p[7] && p[7] <= WIFI_SSID_MAX) {
            memcpy(out + used, s->ssid, p[7]);
            used += p[7];
        }
    }
    return used;
}
