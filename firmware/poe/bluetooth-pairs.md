# Two Bluetooth frequencies in one receiver visit

**Experimental.** The [collector](../../src/talkers/phase.rs) can request a simultaneous capture from either PoE firmware profile reporting `phase_pairs: 1` in `/status`. The receiver keeps its own full channel plan. Each extra Bluetooth frequency still gets 100 ms. See the [collector settings](../../docs/guide.md#bluetooth-classic-and-le).

## Time per round

With Zigbee 15 and 25 enabled, the regular phase windows cover 2402, 2425, 2426, 2475 and 2480 MHz. For full coverage, take the lowest remaining frequency and pair it with the one 8 MHz above if available. Remove both and repeat. The 74 extra centres initially form 36 pairs and two singles (2467 and 2472 MHz). At full coverage the collector uses the spare Classic-only lane at 2467 MHz to sample 2459 MHz again. It leaves the LE-capable 2472 MHz single at 4 MS/s. The result is 37 pairs and one single. A rotating Zigbee survey can change this mix. On failure the normal single-frequency fallback covers the required centres only. Each pair shares one 20 ms settling interval and one 100 ms observation. This brings extra listening and settling from 8.88 s to 4.56 s per receiver per round. These estimates exclude retuning, processing and network delays. With four extra centres per round, the collector favours pairs while rotating through the band.

Pair matching uses sorted centres, then the collector restores the receiver-specific rotation. Each paired listener also checks peer tunings before each extra visit and prefers an available non-overlapping visit. Independent radios can still change frequency between checks. The last few visits may overlap when there is no other remaining choice. No channel is split between sites or dropped.

Connection reuse is independent. In an uninterrupted phase round with the above five fixed windows, `phase_batch` and `phase_pairs` allow 43 tunings over one connection. A Wi-Fi or spectrum visit ends the group. Wi-Fi counters require a separate radio mode. The [FFT experiment](fft-bench.md) produces power from discontinuous 25.6 µs snapshots. Even the shortest complete Classic inquiry code takes 68 µs. Scheduled Zigbee and Bluetooth visits at a common centre already share the single-frequency phase stream.

## Capture and wire format

The [firmware filter](../main/poe/phase_pair.h) tunes midway between two carriers. At 16 MS/s a carrier 4 MHz off centre rotates a quarter turn per sample. Additions, subtractions and I/Q swaps mix each carrier to baseband. A two-tap moving sum after mixing attenuates the opposite carrier. Its edge correction and the preceding eight-sample sums survive bank switches. Each lane emits the sign of the phase change between adjacent eight-sample sums at 2 MS/s. This halves the decision rate of the single-frequency path to fit more processing into the CPU1 bank interval. The collector holds each decision over two 250 ns decoder ticks. LE 2M has only one independent decision per symbol.

1. Send 0xe9 and a big-endian 32-bit midpoint in whole MHz from 2406 to 2476. On a fresh connection consume the 12-byte RTL0 greeting. On reuse drain the unread part of the previous 1440-byte block.
2. Look for ASCII `AT-PAIR1` plus the requested big-endian midpoint at a block boundary. Skip at most 32 queued blocks. Like 0xe1, repeating the same frequency and mode produces no new marker.
3. Each 16 µs record has ten bytes. Four consecutive groups contain a byte from the lower frequency and a byte from the upper, oldest decision first in the high bit. The last two bytes encode low and high power. Each is the bit length of the sum of four squared complex magnitudes, one sampled every 4 µs. A block holds 144 records at 625,000 bytes/s. Discard 12,500 settling bytes, then read 62,500 bytes for 100 ms.
4. Reject incomplete pairs. The collector retries a failed reused connection once. On pair failure it captures both frequencies separately and disables pairing until the next round. Two consecutive single-frequency failures end the extra Bluetooth visits early. The next round resumes after the last failure and uses single visits in order. Pairing resumes once a round completes without another cutoff. The two completed channel summaries share a timestamp and database transaction. The receiver gets credit for one elapsed interval.

Paired requests are fixed-length. Each returns 53 blocks (76,320 bytes) after the marker. The last 1,320 bytes are outside the listening window. Consume them before reading the next marker. Updated receivers use this space for the optional discovery report below. The radio stops after filling the visit and the connection stays open for another tuning. A continuous paired stream overwhelmed the Ethernet path during hardware tests. CPU0 now buffers up to one visit in PSRAM while CPU1 fills the internal queue. The `pair_backlog` status field reports the maximum number of unsent paired blocks since boot.

A strong signal can leak into the opposite lane. When matching Classic sync words occur within 1 µs, the collector compares approximate power over whole records inside the access code. It keeps the stronger hit if the ratio exceeds 16 and discards both when ambiguous. Independent identical transmissions could be suppressed. A leak without a matching detection can still count. LE packets use channel-specific whitening and CRC validation.

## Passive Classic discovery

Boards reporting `passive_fhs: 1` in `/status` run [a general inquiry response decoder](../main/poe/classic.h) on CPU0 as each block enters the transmit buffer. It scans both lanes of the existing 100 ms window. No extra radio command, tuning, inquiry, page, name request or transmitted packet is involved. The ESP32-S3 controller supports BLE only. The receiver uses phase samples from its SDR path to observe Classic traffic.

A 12-bit portion of the general inquiry sync word must match on one sampling phase. The decoder accepts up to one error elsewhere in the prefix and trailer, then requires a valid FHS header, sender parity, address fields and payload CRC. Short inquiry packets cannot supply an identity. The check covers general inquiry responses only. The collector also decodes FHS packets in the regular single and paired streams, including those sent during connection setup.

Byte 75000 of the 76320-byte paired payload begins the optional report. The first eight bytes are ASCII `AT-FHS01`. Offset 10 holds a count up to 64. Each entry starts at offset `20 + 20*i` with lane (0 or 1), three big-endian bytes giving the last sync decision's zero-based index at 2 MS/s from the beginning of the observation, and the six address bytes in display order at entry offsets 10–15. The power octets at offsets 8 and 9 in each ten-byte record remain untouched. Older firmware sends ordinary padding, and older collectors ignore the entire tail.

The collector merges coincident reports for one lane before comparing mirror power. A missing report from older firmware leaves normal decoding intact. A malformed report rejects the whole paired visit. The `passive_fhs` counter in each collector radio report counts successfully received on-board checks, including windows without a sender address.

## Replay

Run from the repository root.

```sh
cargo test --release --locked paired -- --nocapture
python3 -m unittest discover -s firmware/tests
cargo build --release --locked
python3 tests/integration.py
```

The [model](../../src/decode/bluetooth/paired.rs) combines an LE 1M secondary advertisement at 2404 MHz with a completely overlapping Classic inquiry code at 2412 MHz. It uses Gaussian frequency pulses with BT 0.5 and deviations of 250 kHz for [LE 1M](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/Core_v6.3/out/en/low-energy-controller/radio-physical-layer-specification.html) and 160 kHz for [Classic](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/Core_v6.3/out/en/br-edr-controller/radio-physical-layer-specification.html). Input is signed 10-bit with deterministic uniform noise. Each setting sweeps 32 relative phases with one fixed packet alignment. The control runs each signal alone at the tuning centre.

- Both paired variants recovered both signals in all 64 equal-amplitude trials, including opposing 50 kHz offsets.
- At one quarter Classic amplitude with opposing 50 kHz offsets, Classic detection was 20/32 in isolation, 7/32 paired without filtering and 20/32 filtered. At ten times Classic amplitude with no frequency offset, filtering reduced LE detection to 29/32.
- A separate single-carrier test varied packet timing by one ADC sample across eight alignments. LE 1M decoded in 8/8 on both paths. LE 2M decoded in 8/8 single and 7/8 paired. These are synthetic cases and give no field detection rate.
- With a simulated 5% Q gain error, the filtered path produced 31/64 duplicate Classic hits before power comparison and zero after. The intended hit survived each trial.

The [integration test](../../tests/integration.py) also passes overlapping synthetic carriers through the compiled C filter, fragments input across bank boundaries and sends the resulting bytes to the collector over TCP. It exercises retuning, receiver time accounting, incomplete pairs and unsupported firmware.

## Hardware check

With the collector disconnected from a test receiver, run from the repository root using that receiver's address.

```sh
python3 firmware/poe/stream_check.py RECEIVER_IP --phase-pairs --seconds 60
```

Run the check from the collector host. It checks repeated paired visits between two single-frequency visits on one socket, including the final block, HTTP responsiveness, bank errors, peak cycles and queue overflows. It reports wall time per visit and requires an average below the 240 ms needed to settle and listen twice. At 240 MHz the nominal budget per 12,288 samples is 184,320 cycles including bank handling. The 16-slot internal queue covers about 37 ms.

Two ESP32-S3 PoE receivers running the wideband build completed 381 and 368 paired visits in separate 60-second checks. They averaged 157.6 and 163.4 ms per visit including retuning. Their peak PSRAM backlogs were 15 and 8 blocks out of 53, with zero queue overflows. These measurements cover transport and timing. RF sensitivity, I/Q imbalance and mirror rejection still need calibrated transmitter tests, including LE 2M and Coded. Check the collector's reuse, retry and fallback counters over multiple rounds at each location.

### Passive discovery trial

On 29 December 2026 both boards passed two full nine-centre FFT sweeps with 30 paired visits between them, plus I/Q, phase and Wi-Fi v6 timing probes. Each board retained all 79 Classic and 40 LE centres. The 100 ms listening windows are unchanged. The on-board checks add processing time even though they require no additional radio visits.

Measured from the collector over 30 visits per board, including retuning and transport, the mean time per pair changed from 154.5 to 168.1 ms on one board and 159.3 to 184.7 ms on the other. This implies about 0.50 and 0.94 seconds of extra wall time respectively in a 37-pair round. The trials exercised real RF input and the report transport. Address recovery was tested with synthetic responses, including damaged prefixes, inverted samples and a response crossing a block boundary.
