// Test the actual two-slot handoff with a synthetic ADC and transform.
#include <assert.h>
#include <pthread.h>
#include <string.h>
#include <sched.h>
#include "wideband.h"
#define CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ 240
#define RING_SPEC_NFFT_MAX 1024
#define RING_BANK_STRIDE 65536
#define IRAM_ATTR
#define DUMP_CTRL_REG 1
#define DUMP_CONFIG_REG 2
#define DUMP_BANK_SELECT_REG 3
#define DUMP_CONFIG_IQ 0
#define DUMP_CTRL_RUN (1u<<31)
#define SENTINEL 0xa5c33c5au
enum { IDLE, FFT_RUNNING, RING_OK=0, RING_FAIL_LENGTH, RING_FAIL_AGE, ESP_OK=0 };
static atomic_uint worker_state, poe_bank_error;
static atomic_bool stop_requested;
static uint32_t banks[3][16384];
static uint16_t bin_of[FFT_BINS];
static unsigned samples, fault, ticks;
static uint32_t *bank_ptr(unsigned bank) { return banks[bank]; }
static void fill_sentinels(unsigned bank, unsigned at, unsigned n) {
    while (n--) banks[bank][at++] = SENTINEL;
}
static void reg_write(unsigned reg, unsigned v) {
    if (reg != DUMP_CTRL_REG || !(v & (1u<<19))) return;
    // One interval per capture attempt, independent of host scheduling.
    ticks += 24000;
    if (fault == 2 || (fault == 1 && samples == 7)) {
        if (fault == 1) fault = 0;
        return;
    }
    samples++;
    for (unsigned i=0; i<FFT_BINS; i++) banks[2][i] = samples;
}
#define REG_WRITE(reg,v) reg_write(reg,v)
#define REG_READ(reg) (1u<<18)
#define select_banks(saved, mask) ((void)saved)
// Let the other worker run during polling even on a single host CPU.
#define esp_cpu_get_cycle_count() (sched_yield(), ticks)
#define esp_timer_get_time() (sched_yield(), 0)
#define dsps_fft2r_init_sc16(t,n) ((void)t,0)
#define spec_setup(n) ((void)0)
static void unpack(const uint32_t *iq, int16_t *x) {
    memset(x, 0, 4*FFT_BINS);
    x[0] = iq[0];
}
#define s3_unpack_iq10_win(iq,x,w,n) unpack(iq,x)
static unsigned transformed;
static int transform(int16_t *x) {
    transformed++;
    assert(x[0]==transformed);
    sched_yield();
    x[0]++;
    return 0;
}
#define S3_FFT(x,n) transform(x)
static void wait_for_idle(void) { while (atomic_load(&worker_state)!=IDLE) sched_yield(); }
#include "fft_worker.h"
static void *producer(void *unused) {
    while (atomic_load(&worker_state)!=FFT_RUNNING) sched_yield();
    atomic_store(&poe_bank_error, fft_capture(0));
    atomic_store(&worker_state,IDLE);
    return NULL;
}
int main(void) {
    for (unsigned i=0; i<FFT_BINS; i++) bin_of[i] = i;
    for (unsigned mode=0; mode<3; mode++) {
        atomic_bool pause = false;
        pthread_t t;
        fft_report_t r={0};
        samples = transformed = ticks = 0;
        fault = mode;
        assert(!pthread_create(&t, NULL, producer, NULL));
        bool ok=poe_fft_collect(720,&r,&pause);
        assert(!pthread_join(t,NULL));
        if (mode == 2) {
            assert(!ok && !r.transforms && poe_bank_error == RING_FAIL_LENGTH);
        } else {
            assert(ok && r.transforms == 720 && transformed == 720 && samples == 720);
            assert(r.peak[0] == 721*721 && r.peak_index[0]==719);
            float sum=0;
            for (unsigned i=2;i<=721;i++) sum+=i*i;
            assert(r.mean[0]==sum/720);
            assert(r.ticks[7]-r.ticks[6]==(mode == 1 ? 48000 : 24000));
        }
    }
}
