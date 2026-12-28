// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdint.h>
#include <string.h>
#include <stdbool.h>
#include "wifi_airtime.h"

// Fixed-size telemetry only. Discard the frame before leaving the driver callback.
// Only the advertised SSID of a normal beacon is eligible for display.
#define WIFI_HIDDEN 255
#define WIFI_SSID_MAX 32
// The collector supplies both lists for this dwell only.
#define WIFI_MANAGED_CLIENTS 512
#define WIFI_MANAGED_APS 64
typedef struct {
    const uint8_t *addresses; // sorted clients, followed by sorted APs
    unsigned clients, aps;
    bool discover; // v4 inventory slots
    bool automatic; // v5 observed BSSID
    bool airtime;   // v6 timed frames and estimated microseconds
} wifi_inventory_t;

static inline bool wifi_unicast(const uint8_t *id) {
    return !(id[0] & 1) && memcmp(id, (uint8_t[6]){0}, 6);
}

static inline unsigned inventory_index(const uint8_t *list, unsigned n, const uint8_t *id) {
    if (!list || !wifi_unicast(id)) return 0;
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

// Legacy v3/v4 requests expect a one-based slot in the supplied inventory.
static inline unsigned wifi_ap_slot(const wifi_inventory_t *inv, const uint8_t *client,
                                    const uint8_t *bssid) {
    if (!inv->addresses || !inv->clients || !inv->aps) return 0;
    const uint8_t *aps = inv->addresses + 6 * inv->clients;
    unsigned slot = inventory_index(aps, inv->aps, bssid);
    if (!slot) return 0;
    if (inventory_index(inv->addresses, inv->clients, client)) return slot;
    if (!inv->discover || !wifi_unicast(client) || inventory_index(aps, inv->aps, client)) return 0;
    return slot;
}

#define WIFI_ROWS 80
#define WIFI_DWELL_MS 400
typedef struct {
    uint8_t mac[6], role, ap_slot, ssid_len;
    union {
        uint8_t ssid[WIFI_SSID_MAX]; // AP beacon
        uint8_t bssid[6];           // client uplink in automatic mode
    };
    uint16_t data, beacons, retries, last_ms, timed;
    uint32_t us;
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
    // A row carries only one name. Keep any hidden beacon for this dwell,
    // even if a later beacon carries an SSID the collector cannot decode.
    if (r->ssid_len == WIFI_HIDDEN) return;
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

static inline wifi_stat_t *count_wifi(wifi_counts_t *c, const uint8_t *h, size_t n, unsigned ms) {
    if (n < 28 || ms >= WIFI_DWELL_MS || (h[0] & 3) || (h[10] & 1)) return NULL;
    const unsigned ds = h[1] & 3;
    bool beacon = h[0] == 0x80 && ds == 0;
    if (!beacon && ((h[0] & 12) != 8 || (ds != 1 && ds != 2))) return NULL;
    const uint8_t role = ds == 1 ? 2 : 1; // Infrastructure uplink or AP.
    unsigned i = 0;
    while (i < c->n && (role != c->row[i].role || memcmp(h + 10, c->row[i].mac, 6))) i++;
    if (i == WIFI_ROWS) {
        if (c->dropped < UINT16_MAX) c->dropped++;
        return NULL;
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
        if (role == 2) {
            // To DS only: address 1 is the serving BSSID, address 2 the client.
            const uint8_t *bssid = h + 4;
            if (c->inventory.automatic) {
                if (wifi_unicast(r->mac) && wifi_unicast(bssid) && memcmp(r->mac, bssid, 6))
                    memcpy(r->bssid, bssid, 6);
                else
                    memset(r->bssid, 0, 6);
            } else {
                r->ap_slot = wifi_ap_slot(&c->inventory, r->mac, bssid);
            }
        }
    }
    if (h[1] & 8) r->retries++;
    r->last_ms = ms;
    return r;
}
