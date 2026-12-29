// SPDX-License-Identifier: GPL-3.0-or-later
#include "poe.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "psa/crypto.h"

#if !CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE || !CONFIG_SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT || CONFIG_SECURE_BOOT
#error "PoE requires rollback and software signature verification without burning eFuses"
#endif

extern const uint8_t pub_start[] asm("_binary_update_der_start");
extern const uint8_t pub_end[] asm("_binary_update_der_end");
static psa_key_id_t public_key;
static uint8_t challenge[32];
static bool pending;
static esp_timer_handle_t trial;
#define SIGN_ALG PSA_ALG_RSA_PKCS1V15_SIGN(PSA_ALG_SHA_256)
#define MAX_UPLOAD (4u * 1024u * 1024u)

// A reset while PENDING_VERIFY makes the bootloader select the previous slot.
// This timer is independent of the HTTP task, link and DHCP.
static void expire(void *arg) {
    esp_restart();
}

static void hex32(char *out, const uint8_t *in) {
    const char digits[] = "0123456789abcdef";
    for (unsigned i = 0; i < 32; i++) {
        out[2*i] = digits[in[i] >> 4];
        out[2*i+1] = digits[in[i] & 15];
    }
    out[64] = 0;
}

static esp_err_t status(httpd_req_t *req) {
    char nonce[65], elf[65], json[704];
    hex32(nonce, challenge);
    hex32(elf, esp_app_get_description()->app_elf_sha256);
    snprintf(json, sizeof(json),
             "{\"board\":\"sdr_poe\",\"phase_msps\":4,\"phase_pairs\":1,\"passive_fhs\":1,\"wifi_counts\":6,\"slot\":\"%s\",\"pending\":%s,\"elf\":\"%s\","
             "\"nonce\":\"%s\",\"batches\":%u,\"wifi_reused\":%u,\"errors\":%u,\"internal_free\":%u,"
             "\"streaming\":%s,\"overflows\":%u,\"bank_error\":%u,\"peak_cycles\":%u,\"pair_backlog\":%u,"
#ifdef AIRTRACE_WIDEBAND
             "\"fft_reports\":%u,\"fft_incomplete\":%u,\"fft_timeouts\":%u,\"fft_last_error\":%u,"
#endif
             "\"reset_reason\":%u,\"uptime_s\":%u}",
             esp_ota_get_running_partition()->label, pending ? "true" : "false", elf, nonce,
             atomic_load(&poe_batches), atomic_load(&poe_wifi_reused), atomic_load(&poe_errors),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
             atomic_load(&poe_streaming) ? "true" : "false", atomic_load(&poe_overflows),
             atomic_load(&poe_bank_error), atomic_load(&poe_peak_cycles), atomic_load(&poe_pair_backlog),
#ifdef AIRTRACE_WIDEBAND
             atomic_load(&fft_reports), atomic_load(&fft_incomplete),
             atomic_load(&fft_timeouts), atomic_load(&fft_last_error),
#endif
             (unsigned)esp_reset_reason(), (unsigned)(esp_timer_get_time() / 1000000));
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, json);
}

static bool read_exact(httpd_req_t *req, uint8_t *buf, size_t size, int64_t deadline) {
    while (size) {
        if (esp_timer_get_time() >= deadline) return false;
        int n = httpd_req_recv(req, (char *)buf, size);
        if (n <= 0) return false;
        buf += n;
        size -= n;
    }
    return true;
}

// POST body = digest || RSA-3072 signature || optional image. Domain separate
// the two operations and bind each request to this boot and exact payload.
static bool authorize(httpd_req_t *req, uint8_t action, uint8_t digest[32]) {
    uint8_t signature[384], msg[73] = "SDR-POE1";
    int64_t deadline = esp_timer_get_time() + 5000000;
    if (!read_exact(req, digest, 32, deadline) ||
        !read_exact(req, signature, sizeof(signature), deadline)) return false;
    msg[8] = action;
    memcpy(msg + 9, challenge, 32);
    memcpy(msg + 41, digest, 32);
    if (psa_verify_message(public_key, SIGN_ALG, msg, sizeof(msg),
                           signature, sizeof(signature)) != PSA_SUCCESS) return false;
    esp_fill_random(challenge, sizeof(challenge));
    return true;
}

static esp_err_t reject(httpd_req_t *req, const char *reason) {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, reason);
    return ESP_FAIL; // close connection, discarding any unread body
}

static esp_err_t confirm(httpd_req_t *req) {
    uint8_t elf[32];
    if (!pending || !atomic_load(&poe_batches) || req->content_len != 416 ||
        !authorize(req, 'C', elf) || memcmp(elf, esp_app_get_description()->app_elf_sha256, 32))
        return reject(req, "confirmation rejected");
    if (!poe_pause()) return reject(req, "receiver busy");
    esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    poe_resume();
    if (err != ESP_OK) return reject(req, "commit failed");
    pending = false;
    esp_timer_stop(trial);
    return httpd_resp_sendstr(req, "confirmed");
}

static bool install_image(const uint8_t *image, size_t len, const esp_partition_t *slot) {
    esp_ota_handle_t handle;
    if (esp_ota_begin(slot, OTA_WITH_SEQUENTIAL_WRITES, &handle) != ESP_OK) return false;
    // Keep the flash writer's input in internal RAM while caches are disabled.
    uint8_t chunk[2048];
    for (size_t pos = 0; pos < len; pos += sizeof(chunk)) {
        size_t n = len - pos < sizeof(chunk) ? len - pos : sizeof(chunk);
        memcpy(chunk, image + pos, n);
        if (esp_ota_write(handle, chunk, n) != ESP_OK) {
            esp_ota_abort(handle);
            return false;
        }
    }
    // IDF checks the image layout, target and RSA signature before activation.
    return esp_ota_end(handle) == ESP_OK && esp_ota_set_boot_partition(slot) == ESP_OK;
}

static esp_err_t upload(httpd_req_t *req) {
    const esp_partition_t *slot = esp_ota_get_next_update_partition(NULL);
    uint8_t digest[32];
    if (pending || !slot || req->content_len < 416 + 288 ||
        req->content_len > 416 + MAX_UPLOAD || req->content_len - 416 > slot->size ||
        !authorize(req, 'U', digest)) return reject(req, "update rejected");
    size_t len = req->content_len - 416;
    uint8_t *image = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!image) return reject(req, "insufficient PSRAM");
    // Buffer first. A truncated or tampered upload never touches either slot.
    esp_app_desc_t desc;
    bool ok = read_exact(req, image, len, esp_timer_get_time() + 90000000);
    if (ok) {
        memcpy(&desc, image + 32, sizeof(desc));
        ok = desc.magic_word == ESP_APP_DESC_MAGIC_WORD &&
             !strncmp(desc.project_name, "sdr_poe", sizeof(desc.project_name)) &&
             psa_hash_compare(PSA_ALG_SHA_256, image, len, digest, 32) == PSA_SUCCESS;
    }
    if (!ok || !poe_pause()) {
        free(image);
        return reject(req, "invalid image or receiver busy");
    }
    ok = install_image(image, len, slot);
    free(image);
    if (!ok) {
        poe_resume();
        return reject(req, "image verification or activation failed");
    }
    httpd_resp_sendstr(req, "rebooting");
    vTaskDelay(pdMS_TO_TICKS(500));
    esp_restart();
}

void poe_update_init(void) {
    esp_ota_img_states_t state;
    ESP_ERROR_CHECK(esp_ota_get_state_partition(esp_ota_get_running_partition(), &state));
    pending = state == ESP_OTA_IMG_PENDING_VERIFY;
    if (pending) {
        esp_timer_create_args_t args = {.callback = expire, .name = "trial"};
        ESP_ERROR_CHECK(esp_timer_create(&args, &trial));
        ESP_ERROR_CHECK(esp_timer_start_once(trial, 120000000));
    }
    ESP_ERROR_CHECK(psa_crypto_init() == PSA_SUCCESS ? ESP_OK : ESP_FAIL);
    psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attr, PSA_KEY_TYPE_RSA_PUBLIC_KEY);
    psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_VERIFY_MESSAGE);
    psa_set_key_algorithm(&attr, SIGN_ALG);
    ESP_ERROR_CHECK(psa_import_key(&attr, pub_start, pub_end - pub_start, &public_key) == PSA_SUCCESS
                        ? ESP_OK : ESP_FAIL);
    esp_fill_random(challenge, sizeof(challenge));
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.stack_size = 10240;
    cfg.max_open_sockets = 3;
    cfg.lru_purge_enable = true;
    httpd_handle_t server;
    ESP_ERROR_CHECK(httpd_start(&server, &cfg));
    const httpd_uri_t routes[] = {
        {.uri = "/status", .method = HTTP_GET, .handler = status},
        {.uri = "/update", .method = HTTP_POST, .handler = upload},
        {.uri = "/confirm", .method = HTTP_POST, .handler = confirm},
    };
    for (unsigned i = 0; i < sizeof(routes)/sizeof(routes[0]); i++)
        ESP_ERROR_CHECK(httpd_register_uri_handler(server, &routes[i]));
}
