// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdatomic.h>
#include <stdbool.h>

// One producer on the APP CPU, one consumer on the PRO CPU. Each slot
// holds one TCP MSS. Only publish complete slots, and keep the consumer's
// slot reserved through partial socket writes. 16 slots = 46 ms at 250 kS/s.
#define IQ_BLOCK_BYTES 1440u
#define IQ_SLOTS 16u
_Static_assert(sizeof(atomic_uint) == 4 && _Alignof(atomic_uint) == 4, "aligned 32-bit cursors");
_Static_assert((IQ_SLOTS & (IQ_SLOTS - 1)) == 0, "power of two for counter wrap");

typedef struct {
    atomic_uint head, tail;
    unsigned fill;
    bool full;
    uint8_t block[IQ_SLOTS][IQ_BLOCK_BYTES];
} iq_queue_t;

static inline void iq_reset(iq_queue_t *q) {
    atomic_store(&q->head, 0);
    atomic_store(&q->tail, 0);
    q->fill = 0;
    q->full = false;
}

static inline uint8_t iq_unsigned(int sample) {
    int x = ((sample + 64) >> 7) + 128;
    return x < 0 ? 0 : x > 255 ? 255 : x;
}

static inline __attribute__((always_inline)) void iq_pair(iq_queue_t *q, uint8_t a, uint8_t b) {
    unsigned head = atomic_load_explicit(&q->head, memory_order_relaxed);
    if (!q->fill && (q->full || head - atomic_load_explicit(&q->tail, memory_order_acquire) == IQ_SLOTS)) {
        q->full = true;
        return;
    }
    uint8_t *out = q->block[head & (IQ_SLOTS - 1)] + q->fill;
    out[0] = a;
    out[1] = b;
    q->fill += 2;
    if (q->fill == IQ_BLOCK_BYTES) {
        q->fill = 0;
        atomic_store_explicit(&q->head, head + 1, memory_order_release);
    }
}

static inline __attribute__((always_inline)) void iq_push(iq_queue_t *q, int i, int quadrature) {
    iq_pair(q, iq_unsigned(i), 255 - iq_unsigned(quadrature)); // S3 spectrum is inverted
}

static inline const uint8_t *iq_peek(iq_queue_t *q) {
    unsigned tail = atomic_load_explicit(&q->tail, memory_order_relaxed);
    if (tail == atomic_load_explicit(&q->head, memory_order_acquire)) return NULL;
    return q->block[tail & (IQ_SLOTS - 1)];
}

static inline void iq_release(iq_queue_t *q) {
    unsigned tail = atomic_load_explicit(&q->tail, memory_order_relaxed);
    atomic_store_explicit(&q->tail, tail + 1, memory_order_release);
}
