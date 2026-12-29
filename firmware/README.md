# Airtrace receiver for ESP32-S3-POE-ETH

Experimental receive-only firmware for the [Waveshare ESP32-S3-POE-ETH](https://docs.waveshare.com/ESP32-S3-ETH) with 16 MiB flash and 8 MiB octal PSRAM. Check the label before flashing. The industrial I/O variants have different wiring. The [schematic, U7](https://files.waveshare.com/wiki/ESP32-S3-ETH/ESP32-S3-ETH-Schematic.pdf) connects W5500 reset, interrupt, MOSI, MISO, SCLK and CS to GPIO 9 through 14 respectively. SPI2 runs at 20 MHz.

## Build and test

Use a Linux development machine with Git, OpenSSL, Python 3, a C compiler, GNU coreutils, `flock` from util-linux and the [ESP-IDF prerequisites](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/get-started/linux-macos-setup.html). Run the following from the Airtrace project root in Bash. The first build needs network access. These commands put the SDK next to Airtrace and the pinned ESP-DSP component in an ignored directory. Choose an unused SDK path.

```sh
sdk="$PWD/../esp-idf-airtrace"
git clone --no-checkout https://github.com/espressif/esp-idf.git "$sdk"
git -C "$sdk" checkout --detach 25fe69f946311abdaf9ad56591f25fedbc20ac98
git -C "$sdk" submodule update --init --recursive
(cd "$sdk" && ./install.sh esp32s3)
source "$sdk/export.sh"

cd firmware
git clone --no-checkout https://github.com/espressif/esp-dsp.git components/esp-dsp
git -C components/esp-dsp checkout --detach a53a0756833c045311ea1d79a2badf495cdfde4c
```

Leave the IDF component manager enabled. It fetches the W5500 driver and its dependency using [the lockfile](poe/dependencies.lock). The remaining commands run from `firmware/`. Source the SDK export script again in each new shell.

**New boards only** — run `bash poe/init-key.sh` once and securely back up `keys/update.pem` outside the project. **Existing installations** need the original private key at that path. A different key requires USB reprovisioning. The build derives the public key locally and never creates a private key.

If first-time setup is interrupted, run `bash poe/init-key.sh` again. It installs the private key only after generation and public key export succeed. If `keys/update.der` exists but the private key is missing or empty, setup stops. Restore the original private key from backup. For a new, unprovisioned board you can instead start in a fresh checkout.

You can run the host tests without the ESP-IDF toolchain. The OTA client suite needs the built images and signing key.

```sh
bash poe/build.sh
python3 -m unittest discover -s tests
python3 poe/test_ota.py
(cd build-poe && sha256sum -c SHA256SUMS)
```

The build produces a merged USB image and a signed application for OTA updates. The tests check buffer rotation, transport, the image layout and simulated updates. An intentional signature failure for a corrupted image is expected in the test output. Check the final test result.

**Validation status.** We cross-compiled the standard and wideband profiles for the ESP32-S3 with pinned dependencies. Signature verification, image checksums, five host tests and ten OTA client tests passed.

On 27 December 2026 (UTC), two ESP32-S3 receivers installed the signed wideband build with Wi-Fi counters v6 over the air. Both passed live I/Q, phase and Wi-Fi checks before confirmation. The v6 probes covered channels 1–13 and returned timing for all 325 frames observed across both trials. One receiver missed its first wideband report after confirmation. It then passed an I/Q check and two complete wideband sweeps. Both resumed alternating sweeps and batched Wi-Fi collection. The dashboard ranked estimated Wi-Fi airtime alongside BLE and 802.15.4 and retained earlier counts. Hardware rollback and power loss remain untested. See [Wi-Fi counters](#airtrace-wi-fi-counters) for the limits of the timing checks.

Keep `keys/`, `build-poe/` and all images private. See [Wi-Fi activity](../docs/guide.md#wi-fi-activity) to enable optional discovery of additional clients.

## First installation

Use the merged `build-poe/first-flash.bin` only for USB installation or recovery. It replaces the bootloader, partition table, NVS area, OTA metadata and initial application. Back up the existing flash first if it contains anything needed. Check the detected chip, flash size and security state before writing. The instructions assume a normal development board without hardware Secure Boot or flash encryption.

Run from the airtrace/firmware directory with the ESP-IDF environment active. Replace PORT and BOARD_IP with the actual serial device and DHCP address.

```sh
(cd build-poe && sha256sum -c SHA256SUMS)
esptool --chip esp32s3 --port PORT flash-id
esptool --chip esp32s3 --port PORT get-security-info
esptool --chip esp32s3 --port PORT write-flash 0x0 build-poe/first-flash.bin
python3 poe/ota.py BOARD_IP
```

Look for `sdr-poe` in DHCP leases or read the USB Serial/JTAG log. Reserve the address for reliable updates. The board uses Ethernet for DHCP, HTTP and samples. Wi-Fi hardware is dedicated to RF capture.

## Receiving

Connect one rtl_tcp client to TCP 1234. Start at 2412 MHz, 250000 complex samples/s and automatic gain. The minimal server implements frequency and sample-rate commands, unsigned 8-bit interleaved I/Q, and automatic gain. Frequency requests from 2204 to 2804 MHz are truncated to 1 kHz steps. Actual lock and sensitivity depend on the RF hardware. The other supported rates are 125000 and 62500. Unsupported commands leave settings unchanged.

The [wideband FFT experiment](poe/fft-bench.md) adds an optional dual-core mode to the normal receiver protocol. The standard build leaves it disabled.

Receivers with a `wifi_reused` status counter accept a five-byte prefix `0xe8 00 00 00 count` for 2–13 Wi-Fi requests on one TCP connection. Send a normal Wi-Fi command and any inventory for each channel. Read the complete response before sending the next command. Each response includes its own RTL0 greeting and counter report. Only the first response can have queued I/Q blocks. Inventory and counters reset between channels. Each command, including the first after the prefix, must arrive within 500 ms of the receiver starting to read it. The receiver closes after the final report or on an invalid command.

### Continuous capture

The Ethernet receiver runs the bank switching and both FIR stages on core 1, which uses internal memory and polls the radio directly. Core 0 runs FreeRTOS, Ethernet, HTTP and the TCP sender with interrupts enabled. The filter history and decimation phase survive bank switches. Retuning or changing the rate intentionally restarts capture.

The queue holds 16 blocks of 1440 bytes, about 46 ms at 250 kS/s. TCP backpressure never waits on the radio core. A full queue or a failed bank continuity check stops the run and closes the connection. Reconnect after inspecting the error. There are no scheduled pauses during a steady run. Keep reading the socket while processing samples. A receiver doing slow analysis inline can exhaust its own TCP buffers and then the board's queue.

With other SDR clients disconnected, run the following to measure 60 seconds per rate and check that HTTP stays responsive.

```sh
python3 poe/stream_check.py BOARD_IP
```

The test checks throughput within 5% of the target and reads device diagnostics during each stream. It cannot independently establish RF phase continuity. For that, use a known continuous test tone and examine the recorded phase across many switches.

The JSON at `/status` includes the following diagnostics.

| Field | Meaning |
| --- | --- |
| `streaming` | Radio worker active |
| `batches` | Complete TCP payload blocks submitted since boot |
| `errors`, `overflows` | Receiver errors and full queues since boot |
| `pair_backlog` | Peak number of unsent paired blocks in PSRAM since boot, out of 53 per visit |
| `bank_error` | Latest run result. 0 means no detected fault, 2 late switch, 3 bank timeout, 4–6 invalid sample boundaries or length, 7 output queue full |
| `peak_cycles` | Maximum work before polling the next switch in this run. The nominal 12,288-pair interval at 16 MS/s gives 184,320 CPU cycles at 240 MHz |
| `uptime_s`, `reset_reason` | Seconds since boot and ESP-IDF's numeric `esp_reset_reason_t`. A software restart reports 3 |

## Safe updates and rollback drill

Keep the private RSA-3072 key in `keys/update.pem` backed up securely outside the checkout. It is ignored by Git and never belongs on the board or in a release. Loss of the key requires USB reprovisioning. Keep a known-good merged image for recovery.

Restrict TCP ports 80 and 1234 to trusted management and collector hosts. HTTP and rtl_tcp are unencrypted. Port 80 exposes receiver status without a login. Anyone who can reach port 1234 can tune the receiver, supply an inventory, collect I/Q and phase samples and request Wi-Fi reports containing sender MAC addresses and broadcast network names. The receiver does not authenticate the collector. Anyone with access to port 1234 can request observed client–AP links, including those on nearby networks.

The update tool signs requests with a per-boot challenge and a SHA-256 digest. This authenticates the update to the board. The tool does not authenticate the HTTP server. The build enables ESP-IDF signed app verification on update and leaves hardware Secure Boot, flash encryption and irreversible anti-rollback eFuses untouched.

Close any SDR client before updating. Keep USB available for the first two tests. Use the same signed app for a rollback drill, then for a normal update. Run each command separately and check the resulting slot.

```sh
python3 poe/ota.py BOARD_IP build-poe/sdr_poe.bin --rollback-test
python3 poe/ota.py BOARD_IP build-poe/sdr_poe.bin
```

1. The device checks the signed request, buffers the whole upload in PSRAM and validates its digest and project name. The upload cap is 4 MiB. The two app slots are 7 MiB each.
2. It requests a stop and waits for the radio worker to release its banks before writing the inactive slot. ESP-IDF checks the image and signature before selecting the trial boot. OTA leaves the bootloader and partition table unchanged.
3. The client checks the alternate slot, expected ELF hash and trial flag, then reads 4096 varying I/Q pairs over rtl_tcp. For the continuous build it also measures two seconds at 250 kS/s and checks live HTTP status for faults before signing confirmation. The board also requires a successful sample batch. A successful confirmation marks the new slot valid.
4. The rollback drill deliberately skips confirmation and waits for the original slot, original ELF and working sample stream. A trial reset or a 120-second confirmation timeout should restore the previous slot. Allow extra time for reboot and DHCP. If the tool loses contact, check `/status` again before retrying. Power-cycle a hung trial if necessary. A confirmed firmware defect or a damaged bootloader may require USB recovery.

The first USB boot has no previous image to fall back to. Prove both rollback and normal confirmation on the actual hardware before remote deployment. Keep this partition layout and signing key across upgrades.

### Updating through an SSH host

If only the flashing host can reach the board, allow TCP 80 and 1234 from that host. Keep the private key on the build machine. Open both local forwards there and leave this terminal running for the whole update.

```sh
ssh -N -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes \
    -L 127.0.0.1:38181:BOARD_IP:80 -L 127.0.0.1:38182:BOARD_IP:1234 USER@FLASH_HOST
```

In a second terminal on the build machine, check the running image and slot before uploading. These examples assume the ESP-IDF environment is active. Append `--rollback-test` to the upload command to rehearse a failed confirmation.

```sh
python3 poe/ota.py 127.0.0.1 --http-port 38181 --rtl-port 38182
python3 poe/ota.py 127.0.0.1 build-poe/sdr_poe.bin --http-port 38181 --rtl-port 38182
```

Close the tunnel with Ctrl+C when finished. The final hop from the SSH host to the board uses plain HTTP and TCP. Avoid serial monitors that toggle DTR/RTS on reconnect during a trial. An extra reset triggers rollback.

## Experimental phase decisions for Airtrace

The build reporting `phase_msps: 4` adds a receive-only extension for counting frames. Normal rtl_tcp rate and tuning commands retain the I/Q format. To request phase mode on a fresh TCP connection, send byte 0xe1 followed by an unsigned big-endian 32-bit centre in whole MHz from 2402 through 2480. Consume the 12-byte RTL0 greeting. Skip any complete 1440-byte queued I/Q blocks until the 12-byte marker consisting of ASCII `AT-PHS4!` and the requested big-endian MHz. Abort if the marker is absent. Reconnect to return to normal I/Q.

At 16 MS/s CPU1 removes the gain bits and forms overlapping eight-sample boxcar sums every four raw samples. The sign of the complex cross product at an eight-sample lag produces a hard frequency decision after correcting the S3 spectrum inversion. Four million decisions per second pack MSB first into 500 kB/s. They discard amplitude information. The consumer must drain this stream just like the 250 kS/s I/Q mode. The first 20 ms are discarded by Airtrace after each switch.

The OTA helper additionally tests three seconds of phase streaming and a return to ordinary I/Q before confirming a trial that reports the extension. This test checks stream health. Airtrace separately checks each decoded frame's checksum.

A second 0xe1 command can retune an open connection. Finish reading the old 1440-byte block and check subsequent block boundaries for the new marker. Request a different frequency or mode to trigger a marker. The collector enables this with `phase_batch = true`.

Firmware with `phase_pairs: 1` also accepts 0xe9 for [experimental two-frequency Bluetooth reception](poe/bluetooth-pairs.md). This works independently of the FFT build option. The OTA phase test covers single-frequency streaming. Run the separate paired hardware check before enabling `phase_pairs = true` in the collector.

## Airtrace Wi-Fi counters

This build reports `wifi_counts: 6` and supports the five existing report formats with optional timing. Each Wi-Fi interval is receive-only and lasts 400 ms. Airtrace requests it after the SDR worker releases its sample banks. The driver callback counts infrastructure data frames and AP beacons by transmitter role and MAC, including how many have the retry bit set. It retains only bounded counters for up to 80 entries. The original v1 command returns the same counter-only report. Airtrace can request v2 with `broadcast_names = true`. It adds only the advertised name from ordinary AP beacons. Hidden SSIDs are marked separately from absent observations. Versions 1 and 2 omit client relationships. All versions omit user data payloads. The next connection returns to normal I/Q. The signed OTA helper checks all 13 listening windows on channels 1–13 and requires a successful return to I/Q before confirming this build. The v6 trial requires at least one timed Wi-Fi frame across those channels. A quiet test environment can trigger a rollback.

Version 3 retains the v1 and v2 reports. An optional Airtrace roaming request supplies a temporary list of up to 512 managed clients and 64 saved radio addresses via Ethernet. For matching uplinks only, v3 reports the matching AP index in the existing counter record. The inventory is scoped to that window. The board sends no Wi-Fi frames and uses the same 400 ms window. The OTA helper exercises the managed mode with a synthetic inventory and checks the return to SDR capture.

Version 4 remains available for older collectors. It returns inventory slots for clients transmitting to a BSSID in the request.

Version 5 learns client links from infrastructure uplinks without an inventory. The five-byte command is `0xe6 00 00 00 channel`. The `AT-WIFI5` report uses the same counters and beacon names as v2. For client rows, byte 7 is zero for no link or six for a six-byte BSSID immediately after the fixed row. The receiver uses the last uplink per client in the window. It never infers a peer from an SSID, channel or downlink.

**Version 6 adds optional airtime estimates.** Use the existing update key and [OTA procedure](#safe-updates-and-rollback-drill). After confirming `wifi_counts: 6`, enable [Wi-Fi airtime](../docs/guide.md#airtime-leaders) on this receiver in the collector. Earlier collectors continue to receive unchanged reports.

**Timing check.** We tested the firmware estimator offline against [a published 2.4 GHz trace](https://kevincurran.org/com320/labs/wireshark/trace-80211.pcap) from [Kevin Curran’s Wireshark lab](https://kevincurran.org/com320/labs/wireshark/lab-80211.pdf). We used 1,332 adjacent pairs of infrastructure data frames and matching acknowledgements with valid checksums and legacy OFDM on both frames. Both have the same preamble duration. From the difference in [radiotap TSFT timestamps](https://radiotap.org/fields/TSFT.html) we subtracted the [6 µs signal extension and 10 µs interframe space](https://labs.ece.uw.edu/funlab/802/802.11g-2003.pdf#page=32). The median absolute difference from the estimate was 1 µs, the 95th percentile was 2 µs and the maximum was 4 µs. The [host test](tests/wifi_report.c) checks the first pair at each of the five observed data rates. This offline comparison covers legacy OFDM only. It cannot verify ESP32-S3 metadata or 802.11n aggregate lengths.

**Live beacon check.** One board reported v6 counters while we measured burst widths in 32 µs blocks of 250 kS/s I/Q from the other board. We swapped roles halfway through 24 listening windows on channels 1 and 6. An initial exploratory run had ambiguous matches. For this repeat we selected isolated groups of at least three bursts spaced about 102.4 ms apart, with widths varying by at most 96 µs. We matched them to beacon-only reports by time, without using the estimated duration to select matches.

Four groups qualified, totalling 15 likely beacons. The three groups of four had mean widths of 2,024, 1,992 and 2,008 µs against estimates of 2,000 µs each. The group of three averaged 533 µs against 508 µs. The median absolute difference between group means and estimates was 16 µs. Timing alone cannot confirm packet identity. This small sample of regular bursts gives a rough cross-check only. It cannot establish accuracy for general traffic or aggregated frames.

Set bit 7 of the channel octet on a Wi-Fi command to request timing. The response echoes that bit in the channel field. The marker still identifies the inventory mode. Each 16-byte row gains a big-endian 16-bit timed frame count and 32-bit total estimated microseconds before any variable-length SSID or BSSID. Unsupported frames still increment their original counters. The callback uses RX metadata locally and discards it with the packet. No raw frames, lengths or rates are sent to the collector.

**Upgrading discovery receivers.** [Build](#build-and-test) and [install the updated firmware](#safe-updates-and-rollback-drill) using the existing signing key before upgrading the server. Check for `wifi_counts: 5` or later in `/status`. Airtrace requests automatic links only from receivers listed in `discover_receivers` while discovery is enabled. An existing discovery setting resumes on upgrade and now covers all observed BSSIDs. See [Wi-Fi activity](../docs/guide.md#wi-fi-activity).

## Licence and upstream

This is a modified version of [ESPARGOS/ESP-SDR at 3ab3b65](https://github.com/ESPARGOS/esp-sdr/tree/3ab3b65bb62f2d9427ee33c2c3b627427e729294). The [licence statement at that revision](https://github.com/ESPARGOS/esp-sdr/blob/3ab3b65bb62f2d9427ee33c2c3b627427e729294/README.md#L169-L184) explicitly grants GPL-3.0-or-later. Credit for the original radio implementation belongs to the upstream contributors. The firmware and Airtrace receiver tools are distributed under the [GNU General Public License, version 3 or later](../LICENSE), without warranty.

Airtrace contributors modified the S3 capture and core handoff on 25–26 December 2026 and added Ethernet streaming, phase capture, Wi-Fi counters, signed updates, a partition layout, host tools and tests. On 27 December 2026 we scoped both CMake files and this source distribution to the ESP32-S3 Ethernet profile. Other upstream targets, the SDK, downloaded components and build outputs are omitted. On 27 December we also fixed request handling during partial TCP writes in `network.c`, added regression coverage in `poe_transport.c` and corrected source references in `s3_core1.S`, `rx_bandwidth.h` and `burst_commands.h`.

The [S3 source list](main/CMakeLists.txt) selects the continuous capture implementation. A few files stay alongside the shared headers for upstream reference. The portable spectrum implementation (`spectrum.c` and `spectrum_fft.h`), table-based gain helpers (`burst_gain_table.c` and its header) and the optional `ring_probe.h` diagnostic are outside the S3 build.

The pinned upstream source already credits [h0m3us3r/eSpDR](https://github.com/h0m3us3r/eSpDR) for capture and startup work (0BSD) and [inlanger/esp-sdr](https://github.com/inlanger/esp-sdr) for FIFO handling. See the original comments in [ring_capture.c](main/common/ring_capture.c), [ring_io.h](main/common/ring_io.h) and [s3_core1.S](main/targets/esp32s3/s3_core1.S).

The [FFT kernel](main/targets/esp32s3/s3_fft_rnd.S) derives from Espressif's ESP-DSP and retains its copyright and [Apache License 2.0](LICENSE-Apache-2.0). ESP-IDF, ESP-DSP and managed dependencies retain their own terms. Review the licences of linked components, including the SDK radio libraries, before distributing compiled firmware.
