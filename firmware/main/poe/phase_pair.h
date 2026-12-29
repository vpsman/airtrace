// SPDX-License-Identifier: GPL-3.0-or-later
// Two carriers 4 MHz either side of a 16 MS/s tuning. Each non-overlapping
// eight-sample window produces one phase decision per lane (2 MS/s each).
#pragma once
static struct {
    int li, lq, hi, hq, last_i, last_q;
    unsigned low_power, high_power, blocks;
} pair_state;
static bool pair_mode;

static inline int pair_i(uint32_t w) {
    return (int32_t)(w << 22) >> 22;
}
static inline int pair_q(uint32_t w) {
    return (int32_t)(w << 12) >> 22;
}

static IRAM_ATTR void phase_pair_block(const uint32_t *p) {
    unsigned low = 0, high = 0;
    int last_i = pair_state.last_i, last_q = pair_state.last_q;
    int li = pair_state.li, lq = pair_state.lq, hi = pair_state.hi, hq = pair_state.hq;
    for (unsigned k = 0; k < 64; k += 8) {
        int i = pair_i(p[k+7]), q = pair_q(p[k+7]);
        // Quarter-turn mixing, inverted Q. Share even and odd differences.
        int a = pair_i(p[k]) - pair_i(p[k+2]) + pair_i(p[k+4]) - pair_i(p[k+6]);
        int b = pair_q(p[k]) - pair_q(p[k+2]) + pair_q(p[k+4]) - pair_q(p[k+6]);
        int c = pair_i(p[k+1]) - pair_i(p[k+3]) + pair_i(p[k+5]) - i;
        int d = pair_q(p[k+1]) - pair_q(p[k+3]) + pair_q(p[k+5]) - q;
        // Extra two-tap sum after mixing. Only the edge terms differ.
        int di = last_i - i, dq = last_q - q;
        last_i = i; last_q = q;
        int u = 2*(a+d)-dq, v = 2*(b-c)+di;
        int x = 2*(a-d)+dq, y = 2*(b+c)-di;
        low = (low << 1) | ((uint32_t)(li*v - lq*u) >> 31);
        high = (high << 1) | ((uint32_t)(hi*y - hq*x) >> 31);
        li = u; lq = v; hi = x; hq = y;
    }
    pair_state.li = li; pair_state.lq = lq;
    pair_state.hi = hi; pair_state.hq = hq;
    pair_state.last_i = last_i; pair_state.last_q = last_q;
    iq_pair(&poe_iq, low, high);
    // One power sample per 4 us. Four fit in 32 bits (components <= 8192).
    pair_state.low_power += li*li + lq*lq;
    pair_state.high_power += hi*hi + hq*hq;
    if (++pair_state.blocks == 4) {
        unsigned x = pair_state.low_power, y = pair_state.high_power;
        iq_pair(&poe_iq, x ? 32 - __builtin_clz(x) : 0, y ? 32 - __builtin_clz(y) : 0);
        pair_state.blocks = pair_state.low_power = pair_state.high_power = 0;
    }
}
