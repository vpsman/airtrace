// Replay one queue slot through the production bank feeder, crossing
// decision, power and packet boundaries with non-aligned fragments.
#include <assert.h>
#include <stdio.h>
#include "iq_queue.h"
#define IRAM_ATTR
static iq_queue_t poe_iq;
#include "phase.h"

int main(void) {
    pair_mode = phase_mode = true;
    uint32_t words[173];
    size_t n;
    while ((n = fread(words, sizeof(*words), 173, stdin))) {
        phase_feed(words, 0, n);
    }
    assert(!ferror(stdin) && !phase.used && !pair_state.blocks);
    assert(iq_peek(&poe_iq) && !poe_iq.fill && poe_iq.head == 1);
    return fwrite(iq_peek(&poe_iq), 1, IQ_BLOCK_BYTES, stdout) != IQ_BLOCK_BYTES;
}
