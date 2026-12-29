// SPDX-License-Identifier: GPL-3.0-or-later
#include "poe.h"
#ifdef AIRTRACE_WIDEBAND
#include "wideband.h"
#endif
#include <errno.h>
#include <string.h>
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_eth.h"
#include "esp_eth_mac_w5500.h"
#include "esp_eth_phy_w5500.h"
#include "esp_heap_caps.h"
#include "esp_event.h"
#include "esp_timer.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "lwip/sockets.h"
#include "nvs_flash.h"

static const char *TAG = "sdr-poe";
static SemaphoreHandle_t poe_radio_lock;
static atomic_bool pause_requested;

atomic_uint poe_batches, poe_errors, poe_wifi_reused, poe_pair_backlog;

static void got_ip(void *arg, esp_event_base_t event, int32_t id, void *data) {
    ip_event_got_ip_t *ip = data;
    ESP_LOGI(TAG, "http://" IPSTR "/status  rtl_tcp port 1234", IP2STR(&ip->ip_info.ip));
}

static void ethernet_start(void) {
    // Waveshare ESP32-S3-ETH, schematic dated 2024-12-21, U7.
    spi_bus_config_t bus = {.mosi_io_num = 11, .miso_io_num = 12, .sclk_io_num = 13,
                            .quadwp_io_num = -1, .quadhd_io_num = -1};
    ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO));
    ESP_ERROR_CHECK(gpio_install_isr_service(0));
    spi_device_interface_config_t dev = {.mode = 0, .clock_speed_hz = 20000000,
                                         .spics_io_num = 14, .queue_size = 16};
    eth_w5500_config_t wiz = ETH_W5500_DEFAULT_CONFIG(SPI2_HOST, &dev);
    wiz.base.int_gpio_num = 10;
    eth_mac_config_t mc = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t pc = ETH_PHY_DEFAULT_CONFIG();
    pc.reset_gpio_num = 9;
    pc.phy_addr = 1;
    esp_eth_mac_t *mac = esp_eth_mac_new_w5500(&wiz, &mc);
    esp_eth_phy_t *phy = esp_eth_phy_new_w5500(&pc);
    ESP_ERROR_CHECK(mac && phy ? ESP_OK : ESP_ERR_NO_MEM);
    esp_eth_config_t eth = ETH_DEFAULT_CONFIG(mac, phy);
    esp_eth_handle_t handle;
    ESP_ERROR_CHECK(esp_eth_driver_install(&eth, &handle));
    uint8_t address[6];
    ESP_ERROR_CHECK(esp_read_mac(address, ESP_MAC_ETH));
    ESP_ERROR_CHECK(esp_eth_ioctl(handle, ETH_CMD_S_MAC_ADDR, address));
    esp_netif_config_t cfg = ESP_NETIF_DEFAULT_ETH();
    esp_netif_t *iface = esp_netif_new(&cfg);
    ESP_ERROR_CHECK(esp_netif_attach(iface, esp_eth_new_netif_glue(handle)));
    if (esp_netif_set_hostname(iface, "sdr-poe") != ESP_OK) ESP_LOGW(TAG, "Using default hostname");
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, got_ip, NULL));
    ESP_ERROR_CHECK(esp_eth_start(handle));
}

// The HTTP server serializes update/confirm requests. Let the receiver
// return ownership of the radio and all three SRAM banks before flash I/O.
bool poe_pause(void) {
    atomic_store(&pause_requested, true);
    if (xSemaphoreTake(poe_radio_lock, pdMS_TO_TICKS(1000)) == pdTRUE) return true;
    atomic_store(&pause_requested, false);
    return false;
}

void poe_resume(void) {
    atomic_store(&pause_requested, false);
    xSemaphoreGive(poe_radio_lock);
}

typedef struct {
    uint32_t hz, rate, wifi;
#ifdef AIRTRACE_WIDEBAND
    uint32_t spectrum, shots;
#endif
    unsigned wifi_count;
    bool names;
    wifi_inventory_t inv;
    uint8_t cmd[5];
    size_t have;
} receiver_t;

static bool wifi_command(receiver_t *rx, uint32_t value) {
    // Bit 7 of the channel octet requests timing without changing the
    // inventory mode or any legacy request/report layout.
    rx->inv.airtime = (value & 0x80) != 0;
    value &= ~0x80u;
    if ((rx->cmd[0] == 0xe2 || rx->cmd[0] == 0xe3) && value >= 1 && value <= 13) {
        rx->names = rx->cmd[0] == 0xe3;
        rx->wifi = value;
        return true;
    }
    if (rx->cmd[0] == 0xe6) {
        rx->inv.automatic = true;
        rx->names = true;
        rx->wifi = value;
        return value >= 1 && value <= 13;
    }
    if (rx->cmd[0] == 0xe4 || rx->cmd[0] == 0xe5) {
        rx->inv.discover = rx->cmd[0] == 0xe5;
        rx->wifi = value & 255;
        rx->inv.clients = value >> 16;
        rx->inv.aps = (value >> 8) & 255;
        rx->names = true;
        return rx->wifi >= 1 && rx->wifi <= 13 &&
               rx->inv.clients && rx->inv.clients <= WIFI_MANAGED_CLIENTS &&
               rx->inv.aps && rx->inv.aps <= WIFI_MANAGED_APS;
    }
    return false;
}

static bool commands(int fd, receiver_t *rx) {
    // A Wi-Fi header ends the command stream. While a partial I/Q write
    // drains, leave the following bytes for read_bounded().
    if (rx->wifi || rx->wifi_count) return true;
#ifdef AIRTRACE_WIDEBAND
    if (rx->spectrum) return true;
#endif
    for (unsigned i = 0; i < 32; i++) {
        int n = recv(fd, rx->cmd + rx->have, sizeof(rx->cmd) - rx->have, MSG_DONTWAIT);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
        if (n <= 0) return false;
        rx->have += n;
        if (rx->have != sizeof(rx->cmd)) continue;
        rx->have = 0;
        uint32_t value;
        memcpy(&value, rx->cmd + 1, sizeof(value));
        value = ntohl(value);
        // Airtrace extension. An ordinary rtl_tcp sample-rate request
        // must never switch to a different wire format.
#ifdef AIRTRACE_WIDEBAND
        if (rx->cmd[0] == 0xe7) {
            rx->spectrum = value & 0xffff;
            rx->shots = value >> 16;
            return (rx->shots == 240 || rx->shots == FFT_SHOTS) &&
                   rx->spectrum >= 2400 && rx->spectrum <= 2483;
        }
#endif
        // Prefix a bounded sequence of otherwise ordinary Wi-Fi commands.
        if (rx->cmd[0] == 0xe8) {
            if (value < 2 || value > 13) return false;
            rx->wifi_count = value;
            return true;
        }
        if (rx->cmd[0] >= 0xe2 && rx->cmd[0] <= 0xe6)
            return wifi_command(rx, value);
        if (rx->cmd[0] == 0xe9) {
            if (value < 2406 || value > 2476) return false;
            rx->hz = value * 1000000u;
            rx->rate = 2000000;
        }
        if (rx->cmd[0] == 0xe1 && value >= 2402 && value <= 2480) {
            rx->hz = value * 1000000u;
            rx->rate = 4000000;
        }
        if (rx->cmd[0] == 1 && value >= 2204000000u && value <= 2804000000u)
            rx->hz = value / 1000 * 1000;
        if (rx->cmd[0] == 2 && (value == 250000 || value == 125000 || value == 62500))
            rx->rate = value;
    }
    return true;
}

static bool read_bounded(int fd, uint8_t *dst, size_t bytes) {
    int64_t deadline = esp_timer_get_time() + 500000;
    while (bytes) {
        if (atomic_load(&pause_requested) || esp_timer_get_time() > deadline) return false;
        int n = recv(fd, dst, bytes, MSG_DONTWAIT);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            vTaskDelay(1);
            continue;
        }
        if (n <= 0) return false;
        dst += n;
        bytes -= n;
    }
    return true;
}

static bool send_bytes_bounded(int fd, const uint8_t *header, size_t length) {
    size_t pos = 0;
    int64_t deadline = esp_timer_get_time() + 2000000;
    while (pos < length) {
        if (atomic_load(&pause_requested) || esp_timer_get_time() > deadline) return false;
        int n = send(fd, header + pos, length - pos, MSG_DONTWAIT);
        if (n > 0) pos += n;
        else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) vTaskDelay(1);
        else return false;
    }
    return true;
}

static bool send_header(int fd, uint32_t phase_mhz, bool paired) {
    uint8_t header[12] = {'R','T','L','0'};
    if (phase_mhz) {
        memcpy(header, paired ? "AT-PAIR1" : "AT-PHS4!", 8);
        uint32_t mhz = htonl(phase_mhz);
        memcpy(header+8, &mhz, 4);
    }
    return send_bytes_bounded(fd, header, sizeof(header));
}

// The paired stream fills the internal queue in 37 ms. During TCP stalls
// CPU0 can keep draining it into PSRAM. CPU1 must only touch internal RAM.
// One 0xe9 request covers 20 ms of settling and 100 ms of listening.
// Finish the last TCP block so the next tuning marker stays aligned.
#include "classic.h"
enum { PAIR_SLOTS = (120 * 625 + IQ_BLOCK_BYTES - 1) / IQ_BLOCK_BYTES };
typedef uint8_t pair_block_t[IQ_BLOCK_BYTES];
typedef struct {
    pair_block_t *blocks;
    unsigned head, tail;
    classic_scan_t discovery;
} pair_queue_t;

static void buffer_pair(pair_queue_t *q) {
    while (q->head < PAIR_SLOTS) {
        const uint8_t *block = iq_peek(&poe_iq);
        if (!block) break;
        memcpy(q->blocks[q->head++], block, IQ_BLOCK_BYTES);
        iq_release(&poe_iq);
    }
    unsigned used = q->head - q->tail;
    if (used > atomic_load(&poe_pair_backlog)) atomic_store(&poe_pair_backlog, used);
}

static void stream_receiver(int fd, pair_queue_t *q) {
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    if (!send_header(fd, 0, false)) return;
    receiver_t rx = {.hz = 2412000000u, .rate = 250000};
    uint32_t hz = 0, rate = 0;
    size_t offset = 0;
    bool active = false;
    int64_t progress = esp_timer_get_time();
    while (!atomic_load(&pause_requested)) {
        // Read control messages even if no data has been produced. Complete
        // any partial send before switching frequency to preserve I/Q framing.
        if (!commands(fd, &rx)) break;
        if (active && !atomic_load(&poe_streaming)) {
            poe_errors++;
            break; // rtl_tcp cannot signal a gap, so never splice a failed run
        }
        if (esp_timer_get_time() - progress > 2000000) {
            poe_errors++;
            break;
        }
#ifdef AIRTRACE_WIDEBAND
        if (!offset && rx.spectrum) {
            if (active) poe_radio_stop();
            fft_report_t *report = calloc(1, sizeof(*report));
            if (!report || !poe_fft_report(rx.spectrum, rx.shots, report, &pause_requested) ||
                !send_bytes_bounded(fd, (const uint8_t *)report, sizeof(*report))) {
                poe_errors++;
            }
            free(report);
            return;
        }
#endif
        if (!offset && (rx.wifi || rx.wifi_count)) {
            if (active) poe_radio_stop();
            unsigned count = rx.wifi_count ? rx.wifi_count : 1;
            for (unsigned i = 0; i < count; i++) {
                if (count > 1) {
                    // Bound every command after the prefix, including the first.
                    rx = (receiver_t){0};
                    if (!read_bounded(fd, rx.cmd, sizeof(rx.cmd))) return;
                    uint32_t value;
                    memcpy(&value, rx.cmd + 1, sizeof(value));
                    if (!wifi_command(&rx, ntohl(value)) || (i && !send_header(fd, 0, false))) return;
                }
                // The producer is stopped. The v2 report can span several idle slots.
                uint8_t *out = (uint8_t *)&poe_iq.block;
                size_t bytes = 6 * (rx.inv.clients + rx.inv.aps);
                size_t cap = sizeof(poe_iq.block) - bytes;
                uint8_t *ids = out + cap;
                if (bytes) rx.inv.addresses = ids;
                bool ready = read_bounded(fd, ids, bytes);
                size_t n = ready ? poe_wifi_report(rx.wifi, rx.names, rx.inv, out, cap) : 0;
                if (bytes) memset(ids, 0, bytes);
                if (!n || !send_bytes_bounded(fd, out, n)) return;
                if (i) poe_wifi_reused++;
            }
            return;
        }
        if (!offset && (rx.hz != hz || rx.rate != rate)) {
            if (active) poe_radio_stop();
            active = false;
            // Only whole, unsent blocks from the previous tuning remain.
            q->head = q->tail = 0;
            q->discovery = (classic_scan_t){0};
            if (rx.rate == 2000000 && !q->blocks) {
                q->blocks = heap_caps_malloc(PAIR_SLOTS * sizeof(pair_block_t),
                                             MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
                if (!q->blocks) break;
            }
            if (rx.rate >= 2000000 &&
                !send_header(fd, rx.hz / 1000000u, rx.rate == 2000000)) break;
            hz = rx.hz;
            rate = rx.rate;
            active = poe_radio_start(hz, rate);
            if (!active) {
                poe_errors++;
                break;
            }
        }
        bool paired = rate == 2000000;
        if (paired && active) {
            unsigned previous = q->head;
            buffer_pair(q);
            if (q->head == PAIR_SLOTS) {
                poe_radio_stop();
                active = false;
            }
            // The transmit buffer retains sent blocks through the visit.
            // Scan new data before its last block can leave the queue.
            _Static_assert(PAIR_SLOTS * IQ_BLOCK_BYTES == 76320, "pair layout");
            if (q->head != previous)
                classic_feed(&q->discovery, (uint8_t *)q->blocks, q->head * IQ_BLOCK_BYTES);
        }
        const uint8_t *data = paired ? (q->tail == q->head ? NULL : q->blocks[q->tail])
                                     : iq_peek(&poe_iq);
        if (data) {
            int n = send(fd, data + offset, IQ_BLOCK_BYTES - offset, MSG_DONTWAIT);
            if (n > 0) {
                progress = esp_timer_get_time();
                offset += n;
                if (offset == IQ_BLOCK_BYTES) {
                    if (paired) q->tail++;
                    else iq_release(&poe_iq);
                    offset = 0;
                    poe_batches++;
                }
                continue;
            }
            if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) break;
        }
        vTaskDelay(1);
    }
    if (active) poe_radio_stop();
}

static void serve_receiver(int fd) {
    pair_queue_t queue = {0};
    stream_receiver(fd, &queue);
    free(queue.blocks);
}

void poe_main(void) {
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    poe_radio_lock = xSemaphoreCreateMutex();
    ESP_ERROR_CHECK(poe_radio_lock ? ESP_OK : ESP_ERR_NO_MEM);
    xSemaphoreTake(poe_radio_lock, portMAX_DELAY);
    poe_update_init();
    ethernet_start();
    // Keep the update service reachable even if radio startup fails.
    bool ready = nvs_flash_init() == ESP_OK && poe_radio_init();
    xSemaphoreGive(poe_radio_lock);
    if (!ready) {
        ESP_LOGE(TAG, "Radio startup failed, OTA remains available");
        return;
    }
    int sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(1234)};
    if (sock < 0 || bind(sock, (struct sockaddr *)&addr, sizeof(addr)) || listen(sock, 1)) {
        ESP_LOGE(TAG, "rtl_tcp listener failed");
        if (sock >= 0) close(sock);
        return;
    }
    for (;;) {
        int fd = accept(sock, NULL, NULL);
        if (fd < 0) {
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        if (xSemaphoreTake(poe_radio_lock, 0) == pdTRUE) {
            serve_receiver(fd);
            xSemaphoreGive(poe_radio_lock);
        }
        close(fd);
    }
}
