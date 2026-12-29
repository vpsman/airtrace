#include <assert.h>
#include <stdio.h>
#include "classic.h"
static uint8_t block[76320];
static const char *packet = "2aaea331e3cca2e7543ff0ff387efcc0686b0457fbecf7b91ff70f2b7d20dab2b157019b8a5ec964b646d1d65f29";

static void flip(unsigned lane, unsigned i) {
    block[12500+lane+(i/32)*10+(i/8%4)*2] ^= 128 >> (i%8);
}

static unsigned classic_report(uint8_t *data) {
    classic_scan_t scan = {0};
    for (unsigned n=1440;n<=76320;n+=1440) classic_feed(&scan,data,n);
    assert(!memcmp(data+75000,"AT-FHS01",8));
    return data[75010];
}

int main(int argc, char **argv) {
    for (unsigned lane = 0; lane < 2; lane++)
    for (unsigned inv = 0; inv < 2; inv++)
    for (unsigned off = 0; off < 10; off++) {
        memset(block,0,sizeof(block));
        unsigned start = off == 9 ? 200000-731 : off == 8 ? 0 : 4256+off;
        for (unsigned i = 0; i < 366; i++) {
            unsigned value;
            assert(sscanf(packet+(i/8)*2,"%2x",&value)==1);
            if (((value >> (i%8)) & 1) ^ inv) flip(lane,start+2*i);
        }
        assert(classic_report(block) == 1);
        uint8_t *row = block+75020;
        assert(row[0] == lane && (row[1]*65536u+row[2]*256u+row[3]) == start+134);
        assert(!memcmp(row+10,(uint8_t[]){2,18,52,86,120,154},6));
        flip(lane,start+82);
        flip(lane,start+260);
        assert(classic_report(block) == 1);
        if (argc == 2 && !strcmp(argv[1], "--fixture") && lane == 1 && off == 9 && !inv) {
            assert(fwrite(block, 1, sizeof(block), stdout) == sizeof(block));
            return 0;
        }
        flip(lane,start+262);
        assert(!classic_report(block));
    }
    memset(block,0,sizeof(block));
    assert(!classic_report(block));
    return 0;
}
