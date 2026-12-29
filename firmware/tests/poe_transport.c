// Exercise the production TCP loop with short writes and fragmented commands.
#include <assert.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include "iq_queue.h"
#include "wifi_counts.h"

static atomic_bool pause_requested, poe_streaming;
static atomic_uint poe_errors, poe_batches, poe_wifi_reused, poe_pair_backlog;
static iq_queue_t poe_iq;
static unsigned starts, stops, received, polls, writes;
#ifdef AIRTRACE_WIDEBAND
#include "wideband.h"
static uint8_t output[12 + IQ_BLOCK_BYTES + sizeof(fft_report_t)];
bool poe_fft_report(unsigned mhz, unsigned shots, fft_report_t *r, const atomic_bool *pause) {
    assert(!poe_streaming && !atomic_load(pause) && mhz == 2425 && shots == 720);
    memcpy(r->magic, "AT-FFT02", 8);
    r->peak_index[FFT_BINS-1] = 719;
    return true;
}
#else
static uint8_t output[36 + 2 * IQ_BLOCK_BYTES];
#endif
static uint8_t request[] = {0, 0, 1, 1, 6, 2,0,0,0,0,1, 2,0,0,0,0,2};
static size_t consumed;
static uint8_t batch[] = {0xe8,0,0,0,2, 0xe6,0,0,0,0x86, 0xe2,0,0,0,11};
static bool batching, stall_first, phase_batch;
static const uint8_t phase_commands[] = {0xe1,0,0,9,108, 0xe9,0,0,9,104}; // 2412, 2408
static int64_t esp_timer_get_time(void) { return polls * (stall_first ? 10000 : 100); }
static void vTaskDelay(unsigned ticks) { assert(ticks == 1); }

static size_t poe_wifi_report(unsigned ch, bool names, wifi_inventory_t inv, uint8_t *out, size_t cap) {
    if (batching) {
        assert(!poe_streaming && !inv.addresses && !inv.aps && !inv.clients);
        assert(inv.airtime == (ch == 6));
        assert((ch == 6 && names && inv.automatic) ||
               (ch == 11 && !names && !inv.automatic));
        out[0] = ch;
        return 1;
    }
    assert(request[0] && ch == 6 && names && !poe_streaming);
    assert(cap >= 2 && inv.automatic == (request[0] == 0xe6));
    if (inv.automatic) {
        assert(!inv.clients && !inv.aps && !inv.addresses);
    } else {
        assert(inv.clients == 1 && inv.aps == 1 && inv.discover == (request[0] == 0xe5));
        assert(!memcmp(inv.addresses, request + 5, sizeof(request) - 5));
    }
    memcpy(out, "OK", 2);
    return 2;
}
static bool poe_radio_start(uint32_t hz, unsigned rate) {
    assert(!poe_streaming);
    if (phase_batch) {
        assert(hz == (starts ? 2408000000u : 2412000000u));
        assert(rate == (starts ? 2000000 : 4000000));
    } else {
        assert(hz == 2412000000u);
        assert(rate == (starts ? 125000 : 250000));
    }
    starts++;
    poe_streaming = true;
    iq_reset(&poe_iq);
    for (int i = 0; i < IQ_BLOCK_BYTES / 2; i++) iq_push(&poe_iq, starts * 128, 0);
    return true;
}
static void poe_radio_stop(void) {
    assert(poe_streaming);
    if (phase_batch) {
        assert(received == 12 + starts * 12 + (starts == 1 ? IQ_BLOCK_BYTES : 2 * IQ_BLOCK_BYTES));
    } else if (request[0] != 0xe7 || request[2] != 49) assert(received == 12 + starts * IQ_BLOCK_BYTES);
    stops++;
    poe_streaming = false;
}
static int control(void *data, size_t n) {
    static const uint8_t command[] = {2, 0, 1, 0xe8, 0x48}; // 125000
    assert(n && ++polls < 500);
    if (phase_batch) {
        // Request the pair part-way through sending the single-frequency block.
        if (consumed < 5 || (received > 24 && consumed < sizeof(phase_commands))) {
            *(uint8_t *)data = phase_commands[consumed++];
            return 1;
        }
        if (received == 36 + 2 * IQ_BLOCK_BYTES) pause_requested = true;
        errno = EAGAIN;
        return -1;
    }
    if (batching) {
        if (stall_first && consumed == 7) {
            errno = EAGAIN;
            return -1;
        }
        assert(consumed < sizeof(batch));
        *(uint8_t *)data = batch[consumed++];
        return 1;
    }
    if (request[0]) {
        if (received == 12) {
            errno = EAGAIN;
            return -1;
        }
        // Deliver the header mid-block. Only read the following addresses
        // once the I/Q block has been sent and the producer has stopped.
        assert(consumed < sizeof(request));
        if (consumed < 5) assert(received < 12 + IQ_BLOCK_BYTES && poe_streaming);
        else assert(received == 12 + IQ_BLOCK_BYTES && !poe_streaming);
        *(uint8_t *)data = request[consumed++];
        return 1;
    }
    if (received > 12 && polls % 2 && polls <= 11) {
        *(uint8_t *)data = command[(polls - 3) / 2];
        return 1;
    }
    if (received == 12 + 2 * IQ_BLOCK_BYTES) pause_requested = true;
    errno = EAGAIN;
    return -1;
}
static int transmit(const void *data, size_t n) {
    if (++writes % 4 == 0) {
        errno = EAGAIN;
        return -1;
    }
    if (n > 37) n = 37;
    if (received < 12 && n > 7) n = 7;
    assert(received + n <= sizeof(output));
    memcpy(output + received, data, n);
    received += n;
    return n;
}
#define setsockopt(...) ((void)one)
#define recv(fd, data, n, flags) control(data, n)
#define send(fd, data, n, flags) transmit(data, n)
#define heap_caps_malloc(n, caps) malloc(n)
#include "transport.h"

static void paired_backpressure(void) {
    pair_queue_t q = {.blocks = malloc(PAIR_SLOTS * sizeof(pair_block_t))};
    assert(q.blocks);
    iq_reset(&poe_iq);
    // A blocked sender must retain the complete visit across SRAM wraps.
    // No part of the next block belongs to this window.
    assert(PAIR_SLOTS == 53);
    for (unsigned n = 0; n <= PAIR_SLOTS; n++) {
        for (unsigned j = 0; j < IQ_BLOCK_BYTES / 2; j++) iq_pair(&poe_iq, n, n + 1);
        buffer_pair(&q);
    }
    assert(q.head == PAIR_SLOTS && poe_pair_backlog == PAIR_SLOTS);
    assert(iq_peek(&poe_iq) && iq_peek(&poe_iq)[0] == (uint8_t)PAIR_SLOTS);
    for (unsigned n = 0; n < PAIR_SLOTS; n++) {
        const uint8_t *block = q.blocks[q.tail++];
        assert(block[0] == (uint8_t)n && block[IQ_BLOCK_BYTES - 1] == (uint8_t)(n + 1));
        buffer_pair(&q);
    }
    assert(q.head == q.tail && iq_peek(&poe_iq) && !poe_iq.full);
    free(q.blocks);
}

int main(void) {
    paired_backpressure();
    phase_batch = true;
    serve_receiver(0);
    assert(starts == 2 && stops == 2 && consumed == 10 && !poe_errors);
    assert(!memcmp(output + 12, "AT-PHS4!", 8));
    assert(!memcmp(output + 20, phase_commands + 1, 4));
    assert(!memcmp(output + 24 + IQ_BLOCK_BYTES, "AT-PAIR1", 8));
    assert(!memcmp(output + 32 + IQ_BLOCK_BYTES, phase_commands + 6, 4));
    phase_batch = pause_requested = false;
    consumed = starts = stops = received = polls = writes = poe_batches = 0;
    batching = true;
    serve_receiver(0);
    assert(!starts && consumed == 15 && received == 26 && poe_wifi_reused == 1);
    assert(output[12] == 6 && !memcmp(output + 13, "RTL0", 4) && output[25] == 11);
    batch[4] = 14;
    consumed = received = polls = writes = 0;
    serve_receiver(0);
    assert(!starts && received == 12 && consumed == 5);
    batch[4] = 2;
    stall_first = true;
    consumed = received = polls = writes = 0;
    serve_receiver(0);
    // Five prefix polls, then the 500 ms deadline at 10 ms per poll.
    assert(!starts && received == 12 && consumed == 7 && polls >= 55 && polls < 60);
    stall_first = false;
    batch[10] = 1;
    consumed = received = polls = writes = 0;
    serve_receiver(0);
    assert(!starts && received == 13 && consumed == 15 && poe_wifi_reused == 1);
    consumed = received = polls = writes = 0;
    batching = false;
    // Known PHY durations, including FCS. A 100-byte 1 Mb/s beacon,
    // 11 Mb/s short preamble, 6 and 54 Mb/s legacy OFDM.
    #define legacy_us(rate) wifi_airtime_us(100, 0, rate, 0, false, false, false, 0, false)
    assert(legacy_us(0) == 992 && legacy_us(7) == 169);
    assert(legacy_us(11) == 160 && legacy_us(12) == 36);
    assert(!legacy_us(4) && !legacy_us(16));
    #define ht_us(mcs, wide, sgi, agg, stbc, ldpc) wifi_airtime_us(100, 1, 0, mcs, wide, sgi, agg, stbc, ldpc)
    assert(ht_us(0,0,0,0,0,0) == 164);
    assert(ht_us(7,1,1,0,0,0) == 44); // Short GI, 2 symbols round up to 8 us.
    assert(ht_us(0,0,1,0,0,0) == 152); // 32 symbols round up to 116 us.
    assert(ht_us(7,1,1,1,0,0) == 6);
    assert(ht_us(1,1,0,0,1,0) == 72);
    assert(!ht_us(8,0,0,0,0,0) && !ht_us(1,0,0,0,0,1));
    wifi_counts_t named = {0};
    uint8_t b[74] = {0x80};
    b[10] = b[16] = 2;
    b[37] = 32;
    memset(b+38, 'x', 32);
    count_wifi(&named,b,sizeof(b)-1,0);
    assert(named.row[0].ssid_len == 0);
    count_wifi(&named,b,sizeof(b),1);
    assert(named.row[0].ssid_len == 32 && named.row[0].ssid[31] == 'x');
    b[37] = 0;
    count_wifi(&named,b,sizeof(b),2);
    assert(named.row[0].ssid_len == WIFI_HIDDEN);
    b[37] = 8;
    memset(b+38,0,8);
    count_wifi(&named,b,sizeof(b),3);
    assert(named.row[0].ssid_len == WIFI_HIDDEN);
    b[37] = 33;
    count_wifi(&named,b,sizeof(b),4);
    assert(named.row[0].ssid_len == WIFI_HIDDEN);
    b[0] = 0x50;
    b[37] = 3;
    memcpy(b+38, "abc", 3);
    count_wifi(&named,b,sizeof(b),5);
    assert(named.row[0].ssid_len == WIFI_HIDDEN && named.row[0].beacons == 5);
    wifi_counts_t counts = {0};
    uint8_t h[28] = {0x80};
    h[10] = 2;
    count_wifi(&counts, h, sizeof(h), 2);
    h[0] = 0x88;
    h[1] = 2;
    count_wifi(&counts, h, sizeof(h), 100);
    h[1] = 9;
    count_wifi(&counts, h, sizeof(h), 300);
    count_wifi(&counts, h, 20, 300);
    count_wifi(&counts, h, sizeof(h), 400);
    h[1] = 3;
    count_wifi(&counts, h, sizeof(h), 301);
    h[0] = 0x40;
    count_wifi(&counts, h, sizeof(h), 304);
    assert(counts.n == 2 && counts.row[0].beacons == 1 && counts.row[0].data == 1);
    assert(counts.row[1].role == 2 && counts.row[1].retries == 1 && counts.row[1].data == 1);
    h[0] = 8;
    h[1] = 1;
    for (unsigned i=1; i<=WIFI_ROWS; i++) {
        h[15] = i;
        count_wifi(&counts,h,sizeof(h),350);
    }
    assert(counts.n == WIFI_ROWS && counts.dropped == 2);
    const uint8_t inventory[] = {2,0,0,0,0,1, 2,0,0,0,0,2, 2,0,0,0,0,3};
    wifi_counts_t managed = {.inventory = {inventory, 1, 2}};
    uint8_t up[28] = {8,1};
    memcpy(up+10, inventory, 6);
    memcpy(up+4, inventory+6, 6);
    count_wifi(&managed, up, sizeof(up), 0);
    assert(managed.row[0].ap_slot == 1);
    up[9] = 3;
    count_wifi(&managed, up, sizeof(up), 1);
    assert(managed.row[0].ap_slot == 2 && managed.row[0].data == 2);
    up[9] = 4;
    count_wifi(&managed, up, sizeof(up), 2);
    assert(!managed.row[0].ap_slot);
    up[15] = 4;
    up[9] = 2;
    count_wifi(&managed, up, sizeof(up), 3);
    assert(!managed.row[1].ap_slot);
    // The same unenrolled station can roam across the entire active AP list.
    managed.inventory.discover = true;
    count_wifi(&managed, up, sizeof(up), 4);
    assert(managed.row[1].ap_slot == 1);
    up[9] = 3;
    count_wifi(&managed, up, sizeof(up), 5);
    assert(managed.row[1].ap_slot == 2);
    up[9] = 5; // Outside the active AP list.
    count_wifi(&managed, up, sizeof(up), 6);
    assert(!managed.row[1].ap_slot && managed.row[1].data == 4);
    // The server rejects discovery slots for AP identities and zero MACs.
    up[9] = 2;
    up[15] = 3;
    count_wifi(&managed, up, sizeof(up), 7);
    assert(managed.n == 3 && !managed.row[2].ap_slot);
    memset(up+10, 0, 6);
    count_wifi(&managed, up, sizeof(up), 8);
    assert(managed.n == 4 && !managed.row[3].ap_slot);
    memcpy(up+10, inventory, 6);
    count_wifi(&managed, up, sizeof(up), 9);
    assert(managed.row[0].ap_slot == 1);
    managed.inventory.aps = 0;
    count_wifi(&managed, up, sizeof(up), 10);
    assert(!managed.row[0].ap_slot);
    managed.inventory = (wifi_inventory_t){0};
    count_wifi(&managed, up, sizeof(up), 11);
    assert(!managed.row[0].ap_slot);
    // v5 learns from the uplink alone, even before either AP sends a beacon.
    wifi_counts_t automatic = {.inventory = {.automatic = true}};
    up[9] = 77;
    count_wifi(&automatic, up, sizeof(up), 1);
    assert(!memcmp(automatic.row[0].bssid, up+4, 6));
    up[9] = 88;
    count_wifi(&automatic, up, sizeof(up), 2);
    assert(automatic.n == 1 && !memcmp(automatic.row[0].bssid, up+4, 6));
    up[4] = 1;
    count_wifi(&automatic, up, sizeof(up), 3);
    assert(!wifi_unicast(automatic.row[0].bssid));
    memcpy(up+4, up+10, 6);
    count_wifi(&automatic, up, sizeof(up), 4);
    assert(!wifi_unicast(automatic.row[0].bssid));
#ifdef AIRTRACE_WIDEBAND
    memcpy(request, (uint8_t[]){0xe7,2,208,9,121}, 5);
    serve_receiver(0);
    assert(consumed == 5 && starts == 1 && stops == 1 && !poe_streaming && !poe_errors);
    assert(received == sizeof(output) && !memcmp(output+12+IQ_BLOCK_BYTES, "AT-FFT02", 8));
    assert(output[received-2] == 207 && output[received-1] == 2);
    request[2] = 49;
    consumed = starts = stops = received = polls = writes = 0;
    serve_receiver(0);
    assert(consumed == 5 && received <= 12 + IQ_BLOCK_BYTES && stops == 1);
    return 0;
#endif
    serve_receiver(0);
    assert(starts == 2 && stops == 2 && pause_requested && !poe_streaming);
    assert(poe_batches == 2 && !poe_errors);
    assert(!memcmp(output, "RTL0", 4));
    for (unsigned j = 12; j < 12 + 2 * IQ_BLOCK_BYTES; j += 2) {
        assert(output[j] == 129 + (j - 12) / IQ_BLOCK_BYTES);
        assert(output[j+1] == 127);
    }
    for (unsigned mode = 0xe4; mode <= 0xe6; mode++) {
        request[0] = mode;
        if (mode == 0xe6) request[2] = request[3] = 0;
        consumed = starts = stops = received = polls = writes = 0;
        pause_requested = false;
        poe_batches = 0;
        serve_receiver(0);
        assert(consumed == (mode == 0xe6 ? 5 : sizeof(request)) && starts == 1 && stops == 1);
        assert(poe_batches == 1 && !poe_errors && !poe_streaming);
        assert(received == 12 + IQ_BLOCK_BYTES + 2);
        assert(!memcmp(output + received - 2, "OK", 2));
    }
}
