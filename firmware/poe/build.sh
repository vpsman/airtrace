#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash poe/init-key.sh --existing
idf.py -B build-poe -DIDF_TARGET=esp32s3 -DESP_SDR_POE=ON -DAIRTRACE_WIDEBAND=OFF -DSDKCONFIG=build-poe/sdkconfig -DSDKCONFIG_DEFAULTS=poe/defaults build
(
    cd build-poe
    espsecure verify-signature --version 2 --keyfile ../keys/update.pem sdr_poe.bin
    esptool --chip esp32s3 merge-bin -o first-flash.bin @flash_args
    sha256sum first-flash.bin sdr_poe.bin >SHA256SUMS
)
