// Host model of the S3 writer. Use the production rotation and sentinel
// searches, with numbered raw pairs in place of RF and FIR calculations.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <limits.h>
#include "iq_queue.h"
#define CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ 240
#define RING_PAIRS 16384u
#define RING_THRESHOLD 12288u
#define RING_BANKS 3u
#define IRAM_ATTR
#define RING_SWITCH
#define REG_WRITE(addr, value) ((void)(value))
#define REG_READ(addr) cursor_read()
#define DUMP_CTRL_CIRCULAR 0x24000u
#define DUMP_CTRL_RUN 0x80000000u
#define DUMP_CONFIG_IQ 0xc2040u
enum {RING_OK, RING_FAIL_AGE, RING_FAIL_START, RING_FAIL_END, RING_FAIL_LENGTH, RING_FAIL_LATE, RING_FAIL_TRANSPORT};
static uint32_t banks[RING_BANKS][RING_PAIRS];
static uint32_t *bank_ptr(unsigned b) { return banks[b]; }
#include "sentinels.h"

static iq_queue_t poe_iq;
static atomic_bool stop_requested;
static atomic_uint poe_peak_cycles;
static unsigned cursor, cycles, generated, consumed, rotations, bank, fault;
static void advance(unsigned count) {
    while (count--) {
        banks[bank][cursor] = ++generated;
        cursor = (cursor + 1) & RING_MASK;
        cycles += 15;
    }
}
static unsigned esp_cpu_get_cycle_count(void) {
    cycles += 30;
    return cycles;
}
static unsigned cursor_read(void) {
    if (fault == RING_FAIL_AGE) cycles += 250000u;
    else advance(31 + rotations % 17);
    return cursor;
}
static void select_banks(unsigned saved, unsigned mask) {
    if (generated) {
        advance(8); // writer advances between the last cursor read and switch
        rotations++;
        if (fault == RING_FAIL_START && rotations == 1)
            cursor = (cursor + 1) & RING_MASK; // lose one sample at a switch
    }
    bank = __builtin_ctz(mask);
}
static void fir_feed(const uint32_t *p, unsigned first, unsigned count) {
    assert(p != banks[bank] && first + count <= RING_PAIRS);
    for (unsigned i = 0; i < count; i++) assert(p[first+i] == ++consumed);
    advance(fault == RING_FAIL_LATE ? (first ? 14400u : 0u) : count * 4 / 5);
    if (fault == RING_FAIL_TRANSPORT) poe_iq.full = true;
    if (rotations == 3000) stop_requested = true;
}
#include "rotation.h"

static void rotation_test(unsigned failure) {
    bank = generated = consumed = rotations = 0;
    cursor = RING_PAIRS - 55;
    cycles = UINT_MAX - 10000;
    fault = failure;
    stop_requested = false;
    iq_reset(&poe_iq);
    for (unsigned j = 0; j < RING_BANKS; j++) fill_sentinels(j, 0, RING_PAIRS);
    unsigned rc = poe_rotate(0);
    if (rc != failure) fprintf(stderr, "expected %u, got %u at rotation %u\n", failure, rc, rotations);
    assert(rc == failure);
    if (!failure) assert(consumed > 36000000u && rotations == 3000);
}

static void queue_test(void) {
    iq_queue_t *q = &poe_iq;
    iq_reset(q);
    q->head = q->tail = UINT_MAX - 4;
    for (unsigned slot = 0; slot < IQ_SLOTS; slot++) {
        for (int n = 0; n < IQ_BLOCK_BYTES / 2; n++) {
            if (!slot) assert(iq_peek(q) == NULL);
            iq_push(q, slot * 128, -32768);
        }
    }
    iq_push(q, 0, 0);
    assert(q->full);
    for (unsigned slot = 0; slot < IQ_SLOTS; slot++) {
        const uint8_t *data = iq_peek(q);
        assert(data && data == iq_peek(q));
        for (int j = 0; j < IQ_BLOCK_BYTES; j += 2)
            assert(data[j] == 128 + slot && data[j+1] == 255);
        iq_release(q);
        iq_push(q, 0, 0);
        assert(q->fill == 0); // full is terminal until reset
    }
    assert(!iq_peek(q));
    assert(iq_unsigned(-32768) == 0 && iq_unsigned(32767) == 255 && iq_unsigned(0) == 128);
}
static void phase_test(void) {
    uint32_t raw[1024];
    for(unsigned k=0;k<1024;k++) {
        // CW, +/- 500 kHz at 16 MS/s, opposite handedness on the S3.
        static const int wave[8]={300,212,0,-212,-300,-212,0,212};
        unsigned j=(k/4)%8;
        raw[k]=(wave[j]&1023)|(((k<512?1:-1)*wave[(j+2)%8]&1023)<<10);
    }
    iq_reset(&poe_iq);
    phase_feed(raw,0,9);
    phase_feed(raw,9,709);
    phase_feed(raw,718,306);
    assert(phase.used==0 && poe_iq.fill==32);
    for(unsigned k=1;k<32;k++) if(k!=16)
        assert(poe_iq.block[0][k]==(k<16?255:0));
}
int main(void) {
    phase_test();
    queue_test();
    rotation_test(RING_OK);
    rotation_test(RING_FAIL_AGE);
    rotation_test(RING_FAIL_LATE);
    rotation_test(RING_FAIL_START);
    rotation_test(RING_FAIL_TRANSPORT);
}
