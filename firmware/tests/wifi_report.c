// Exercise the actual callback and report encoder with simulated SDK metadata.
#include <assert.h>
#include "wifi_counts.h"

typedef struct {
    unsigned channel, rx_state, sig_len, sig_mode, rate, mcs, cwb, sgi, aggregation, stbc, fec_coding;
} wifi_pkt_rx_ctrl_t;
typedef struct {
    wifi_pkt_rx_ctrl_t rx_ctrl;
    uint8_t payload[100];
} wifi_promiscuous_pkt_t;
typedef enum { WIFI_PKT_MGMT, WIFI_PKT_DATA } wifi_promiscuous_pkt_type_t;
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(m) ((void)(m))
#define portEXIT_CRITICAL(m) ((void)(m))
#define ESP_OK 0
#define pdMS_TO_TICKS(t) (t)
static int64_t esp_timer_get_time(void) { return 1000; }
static bool poe_wifi_tune(unsigned ch) { return ch == 6; }
static int esp_wifi_set_promiscuous_rx_cb(void (*cb)(void *, wifi_promiscuous_pkt_type_t)) {
    return ESP_OK;
}
static void vTaskDelay(unsigned ticks);
#include "report.h"

enum beacon_name { EMPTY, ZERO_FILLED, INVALID_UTF8, PUBLIC_NAME };
static enum beacon_name beacons[2] = {PUBLIC_NAME, PUBLIC_NAME};

static void vTaskDelay(unsigned ticks) {
    if (ticks < WIFI_DWELL_MS) return;
    wifi_promiscuous_pkt_t pkt = {
        .rx_ctrl = {.channel = 6, .sig_len = 100},
        .payload = {0x80, [10]=2, [16]=2, [37]=3, [38]='L', [39]='a', [40]='b'}
    };
    for (unsigned i = 0; i < 2; ++i) {
        pkt.payload[37] = beacons[i] == EMPTY ? 0 : 3;
        memcpy(pkt.payload+38, "Lab", 3);
        if (beacons[i] == INVALID_UTF8) pkt.payload[38] = 0xff;
        if (beacons[i] == ZERO_FILLED) memset(pkt.payload+38, 0, 3);
        // First beacon takes 992 us. The second has an unknown rate.
        pkt.rx_ctrl.rate = i ? 4 : 0;
        statistics(&pkt, WIFI_PKT_MGMT);
    }
    pkt.rx_ctrl.rate = 12;
    pkt.payload[0] = 8;
    pkt.payload[1] = 9;
    pkt.payload[4] = 2;
    pkt.payload[15] = 1;
    statistics(&pkt, WIFI_PKT_DATA); // 36 us
}

// First qualifying data/ACK pair at each OFDM rate from the published
// trace described in firmware/README.md. Only timing metadata is needed.
static void check_trace_timing(void) {
    static const struct { unsigned bytes, rate, ack_delta_us; } pairs[] = {
        {1514, 12, 265}, // Frame 16, 54 Mb/s
        {  72,  8,  54}, // Frame 524, 48 Mb/s
        { 116, 13,  65}, // Frame 527, 36 Mb/s
        { 124,  9,  81}, // Frame 773, 24 Mb/s
        {1544, 14, 725}, // Frame 1094, 18 Mb/s
    };
    for (size_t i = 0; i < sizeof(pairs) / sizeof(pairs[0]); i++) {
        unsigned estimate = wifi_airtime_us(pairs[i].bytes, 0, pairs[i].rate, 0,
                                            false, false, false, 0, false);
        unsigned observed = pairs[i].ack_delta_us - 6 - 10; // Signal extension and SIFS.
        assert(estimate <= observed + 2 && observed <= estimate + 2);
    }
}

int main(void) {
    check_trace_timing();
    uint8_t out[5000];
    wifi_inventory_t inv = {.automatic=true, .airtime=true};
    assert(!poe_wifi_report(6, true, inv, out, 16 + 54 * WIFI_ROWS - 1));
    assert(poe_wifi_report(6, true, inv, out, sizeof(out)) == 16 + 44 + 3 + 6);
    assert(!memcmp(out, "AT-WIFI5", 8) && out[9] == 0x86 && out[13] == 2);
    const uint8_t ap[] = {2,0,0,0,0,0,1,3,0,0,0,2,0,0,0,0,0,1,0,0,3,224,'L','a','b'};
    const uint8_t client[] = {2,0,0,0,0,1,2,6,0,1,0,0,0,1,0,0,0,1,0,0,0,36,2,0,0,0,0,0};
    assert(!memcmp(out+16, ap, sizeof(ap)));
    assert(!memcmp(out+16+sizeof(ap), client, sizeof(client)));
    // A hidden beacon wins in either order. Preserve counts and timing,
    // omit SSID bytes, and accept a fresh broadcast in the next dwell.
    for (enum beacon_name hidden = EMPTY; hidden <= ZERO_FILLED; ++hidden) {
        for (enum beacon_name other = INVALID_UTF8; other <= PUBLIC_NAME; ++other) {
            for (unsigned first = 0; first < 2; ++first) {
                beacons[first] = hidden;
                beacons[1-first] = other;
                assert(poe_wifi_report(6, true, inv, out, sizeof(out)) == 16 + 44 + 6);
                assert(out[23] == WIFI_HIDDEN && !memcmp(out+24, ap+8, 14));
                assert(!memcmp(out+38, client, sizeof(client)));
            }
        }
    }
    beacons[0] = beacons[1] = PUBLIC_NAME;
    assert(poe_wifi_report(6, true, inv, out, sizeof(out)) == 16 + 44 + 3 + 6);
    assert(!memcmp(out+16, ap, sizeof(ap)));
    inv = (wifi_inventory_t){.airtime=true};
    assert(poe_wifi_report(6, false, inv, out, sizeof(out)) == 16 + 44);
    assert(!memcmp(out, "AT-WIFI1", 8) && !out[23] && !out[45]);
    inv.airtime = false;
    assert(poe_wifi_report(6, false, inv, out, sizeof(out)) == 16 + 32);
    assert(out[9] == 6 && !out[23] && !out[39]);
}
