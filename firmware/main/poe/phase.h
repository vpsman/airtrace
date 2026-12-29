// SPDX-License-Identifier: GPL-3.0-or-later
// Four signed 10-bit samples per boxcar. Compare adjacent nonoverlapping
// 8-sample windows, offset by 8 raw samples, every 250 ns. The rolling
// windows improve out-of-band rejection without sending multi-MB/s I/Q.
#pragma once
typedef struct {
    int i[4], q[4];
    uint32_t pending[64];
    unsigned used;
} phase_state_t;
static phase_state_t phase;
static bool phase_mode;
#include "phase_pair.h"

static inline __attribute__((always_inline)) void phase_block(const uint32_t *p) {
    if (pair_mode) { phase_pair_block(p); return; }
    unsigned bits = 0;
    int a=phase.i[0], b=phase.q[0], c=phase.i[1], d=phase.q[1];
    int x=phase.i[2], y=phase.q[2];
    for(unsigned k=0;k<64;k+=4) {
        int i=0,q=0;
#pragma GCC unroll 4
        for(unsigned j=0;j<4;j++){
            uint32_t w=p[k+j];
            i+=(int32_t)(w<<22)>>22;
            q+=(int32_t)(w<<12)>>22;
        }
        int u=i+x,v=q+y;
        // S3 Q has opposite polarity. A rising RF phase sets a one.
        bits=(bits<<1)|((uint32_t)(a*v-b*u)>>31);
        a=c; b=d; c=u; d=v; x=i; y=q;
    }
    phase.i[0]=a;phase.q[0]=b;phase.i[1]=c;phase.q[1]=d;
    phase.i[2]=x;phase.q[2]=y;
    iq_pair(&poe_iq,bits>>8,bits);
}
static IRAM_ATTR void phase_feed(const uint32_t *p, unsigned start, unsigned count){
    p+=start;
    while(count){
        if(!phase.used && count>=64){
            phase_block(p); p+=64; count-=64;
        }else{
            phase.pending[phase.used++]=*p++;
            count--;
            if(phase.used==64){phase_block(phase.pending); phase.used=0;}
        }
    }
}
