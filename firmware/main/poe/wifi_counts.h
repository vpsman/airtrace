// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdint.h>
#include <string.h>
#include <stdbool.h>

// Fixed-size telemetry only. Discard the frame before leaving the driver callback.
// Only the advertised SSID of a normal beacon is eligible for display.
#define WIFI_HIDDEN 255
#define WIFI_SSID_MAX 32
// Both lists are supplied by the owner for this dwell only. No wildcard.
#define WIFI_MANAGED_CLIENTS 512
#define WIFI_MANAGED_APS 64
typedef struct {
    const uint8_t *addresses; // sorted clients, followed by sorted APs
    unsigned clients, aps;
    bool discover;
    const uint8_t *pinned;
    unsigned pinned_count;
} wifi_inventory_t;

static inline unsigned inventory_index(const uint8_t *list, unsigned n, const uint8_t *id) {
    if (!list || (id[0] & 1) || !memcmp(id, (uint8_t[6]){0}, 6)) return 0;
    unsigned left = 0;
    while (left < n) {
        unsigned mid = left + (n - left) / 2;
        int cmp = memcmp(list + mid * 6, id, 6);
        if (!cmp) return mid + 1;
        if (cmp < 0) left = mid + 1;
        else n = mid;
    }
    return 0;
}

#define WIFI_ROWS 80
#define WIFI_DWELL_MS 400
typedef struct {
    uint8_t mac[6], role, approved_ap, ssid_len, ssid[WIFI_SSID_MAX];
    uint16_t data, beacons, retries, last_ms;
} wifi_stat_t;
typedef struct {
    wifi_inventory_t inventory;
    unsigned n, dropped;
    wifi_stat_t row[WIFI_ROWS];
} wifi_counts_t;

// The SDK includes the four FCS bytes in sig_len. An infrastructure
// beacon has 12 fixed bytes after its header and the SSID is its first IE.
// Never look for names in other management frames or user data.
static inline void wifi_beacon_name(wifi_stat_t *r, const uint8_t *h, size_t n) {
    if (n < 42 || h[36] != 0 || memcmp(h+10, h+16, 6)) return;
    const unsigned len = h[37];
    if (len > WIFI_SSID_MAX || len > n - 42) return;
    unsigned nonzero = 0;
    for (unsigned i = 0; i < len; i++) nonzero |= h[38+i];
    if (!nonzero) {
        r->ssid_len = WIFI_HIDDEN;
        return;
    }
    memcpy(r->ssid, h+38, len);
    r->ssid_len = len;
}

static inline void count_wifi(wifi_counts_t *c, const uint8_t *h, size_t n, unsigned ms) {
    if (n < 28 || ms >= WIFI_DWELL_MS || (h[0] & 3) || (h[10] & 1)) return;
    const unsigned ds = h[1] & 3;
    bool beacon = h[0] == 0x80 && ds == 0;
    if (!beacon && ((h[0] & 12) != 8 || (ds != 1 && ds != 2))) return;
    const uint8_t role = ds == 1 ? 2 : 1; // Infrastructure uplink or AP.
    unsigned i = 0;
    while (i < c->n && (role != c->row[i].role || memcmp(h + 10, c->row[i].mac, 6))) i++;
    if (i == WIFI_ROWS) {
        if (c->dropped < UINT16_MAX) c->dropped++;
        return;
    }
    wifi_stat_t *r = &c->row[i];
    if (i == c->n) {
        *r = (wifi_stat_t){.role = role};
        memcpy(r->mac, h + 10, 6);
        c->n++;
    }
    if (beacon) {
        r->beacons++;
        wifi_beacon_name(r, h, n);
    } else {
        r->data++;
        // Only match a managed station's own uplink against its enrolled
        // radios. Store a one-based inventory slot, never an unknown peer.
        const wifi_inventory_t *inv = &c->inventory;
        if (role == 2 && inv->aps && inv->clients) {
            // Discovery requires both the deployment's signed radio list and
            // the active owner inventory. Never return a peer address.
            unsigned slot = inventory_index(inv->addresses + 6 * inv->clients, inv->aps, h + 4);
            bool managed = slot && inv->discover && inv->pinned_count &&
                           inventory_index(inv->pinned, inv->pinned_count, h + 4);
            r->approved_ap = slot && (managed || inventory_index(inv->addresses, inv->clients, r->mac))
                             ? slot : 0;
        }
    }
    if (h[1] & 8) r->retries++;
    r->last_ms = ms;
}
