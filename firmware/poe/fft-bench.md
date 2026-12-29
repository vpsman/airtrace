# ESP32-S3 wideband FFT experiment

## Dual-core trial with the live collector

The optional `AIRTRACE_WIDEBAND` firmware retains the I/Q, phase and Wi-Fi
protocols. A receiver can run either mode on request. The normal build leaves
this feature disabled. Set `wideband_sweeps = 3` in the chosen `[[receiver]]`
block to interleave three wideband sweeps and one conventional I/Q sweep.
The I/Q sweep retains the continuous burst measurements used for protocol
candidates. Leave the setting out or set it to zero to return to I/Q only.

CPU1 takes individual 1,024-sample snapshots, prepares the windowed input
and measures the previous result while the ADC runs. CPU0 transforms the
other buffer. Sequence counters transfer ownership. A tuning never publishes
partially processed data. Capture retries are limited to four per tuning and
their gaps remain visible in the timings. An invalid response causes the
collector to discard the sweep and start a conventional sweep.

Receiver B ran this schedule on 27 December 2026. The first dual-core build
dropped a report and reverted to the earlier image. On the revised build,
the first two wideband sweeps took 1.70 and 1.67 seconds of spectrum time.
The median gap was 128 µs, down from 3,405 µs in the serial prototype. The
longest gaps were 290 and 1,007 µs. About 16.7% of the time within each
tuning was actually sampled. Both sweeps peaked at 2450.225 MHz. Firmware
confirmation pauses the radio for flash access. This interrupted one sweep,
after which the collector recovered through I/Q.

After confirmation, B completed an I/Q sweep, three wideband sweeps, the
scheduled I/Q sweep and another wideband sweep. All contained 1,670 bins.
Zigbee 15 revisits averaged 12.51 seconds over one complete hybrid sequence,
with intervals around 9.6–9.8 seconds on the wideband passes and 21 seconds
on the I/Q pass. These are short-run measurements. The receiver retried two
incomplete captures and reported no timeouts or overflows in its first 245
seconds. No further sweep errors occurred during that observation period.

The `wideband` object on each wideband signal reports time spent obtaining
the spectra, excluding packet rounds. The gap statistics exclude retunes and
packet rounds too. `missed_128_pct` measures the fraction of possible 128 µs
pulse starts that fall completely between captures within a single tuning,
weighted by the time available at each tuning. It is a lower bound on misses
under uniform timing within that span. A partial overlap may still be too short
or too weak to detect. No calibrated pulse source was used.

On wideband builds `/status` includes cumulative `fft_reports` (complete
tunings), `fft_incomplete` (sentinel checks that failed), `fft_timeouts`
and `fft_last_error`. The last value retains the processed transform count
in the high bits and the bank error code in the low byte. Check whether the
counters are advancing, especially after an update or confirmation.

## Two-receiver follow-up and timing replay

Both receivers confirmed the same signed dual-core image on 27 December
2026. A missed one Wi-Fi channel 13 window during confirmation. Both then
completed 22 consecutive rounds with all five 500 ms phase windows and all
thirteen 400 ms Wi-Fi windows. A and B each produced 12 wideband and three
I/Q results with 1,670 bins apiece in that check. Incomplete ADC captures
were retried. Neither receiver reported a new scan error, timeout or overflow.

The slowest packet revisits occurred during the two 209-hop halves of I/Q.
The [offline replay](scan_replay.py) keeps the first two wide sweeps and
their four packet rounds unchanged. It then models four groups of 110, 85,
109 and 114 consecutive I/Q hops with a packet round after each group.
The second group includes all nine tunings of the third wide sweep just
before its packet round. This keeps eight packet rounds and four published
spectra per cycle. It gives the shorter group room for the extra FFT work.

Two complete cycles per site after confirmation gave the following results.
Revisit time runs from the start of one window to the next on the same
channel. Spectrum updates include both kinds of sweep.

| Metric | A live | A replay | B live | B replay |
|---|---:|---:|---:|---:|
| Mean packet revisit | 12.27 s | 12.28 s | 12.52 s | 12.53 s |
| Longest packet revisit | 20.56 s | 15.20 s | 21.15 s | 15.62 s |
| Longest interval between spectrum updates | 41.05 s | 30.17 s | 42.20 s | 30.87 s |
| Mean time from first I/Q tuning to publication | 32.13 s | 51.29 s | 33.18 s | 52.60 s |

The replay preserves recorded packet timings, estimates equal time per
tuning within each mode and charges 50 ms per extra I/Q connection. With
250 ms instead, each affected revisit grows by another 200 ms. The model
does not predict packet counts or prove that more interference is detected.
The proposed schedule is offline only. Before a live trial, timestamp each
I/Q group separately so earlier bursts can be matched to the right events.

From the firmware directory, use Python 3 and a readable collector database.
The tool opens SQLite read-only and prints timing summaries. Receiver indices
start at zero. It skips incomplete cycles and requires the above profile
with Zigbee 15 and 25, BLE advertising and Wi-Fi channels 1 through 13.

```sh
python3 poe/test_scan_replay.py
python3 poe/scan_replay.py /path/to/airtrace.sqlite3 --minutes 15
python3 poe/scan_replay.py /path/to/airtrace.sqlite3 --minutes 15 --reconnect-ms 250
```

## Whole-sweep trial on B, 27 December 2026

The live experiment uses `wideband_sweeps = 1`, `whole_sweeps = true` and
`wifi_batch = true` on B. A retains the previous schedule for comparison.
Both include Zigbee 26 alongside BLE 39. Each complete scan on B is followed
by two [packet rounds](../../docs/guide.md#alternating-complete-sweeps).
There is no extra 250 ms pause after the rounds. Each spectrum has one
completion time.

B's first three sweeps took 1.77 s wideband, 24.45 s I/Q and 1.78 s
wideband. All 1,670 bins were present in each. Four rounds of packet
listening passed before firmware confirmation. Forty of 52 Wi-Fi reports
reused a connection. Flash confirmation then interrupted the first group
of four Wi-Fi channels. The revised collector retries a failed first report
on a fresh connection and finishes the group with individual requests.

After the retry change the three BLE advertising windows began about
0, 2.9 and 5.8 s into the first packet round. The I/Q pass still blocks
all packet capture for its entire duration. The longest observed return
to BLE 37 grew from 21.3 s in the preceding ten-minute baseline to 33.6 s
in the first complete cycle. Connection reuse reduces connection count,
but the small changes in per-channel time were within normal variation.
This trial does not establish an improvement in packet detection.

### Matching A to B

A subsequently confirmed the same signed image and adopted B's whole-sweep
schedule and Wi-Fi connection reuse. After the collector restart both sites
completed six packet rounds with all 18 windows per round, including the
shared BLE 39 and Zigbee 26 window. The first conventional sweeps took
23.49 s on A and 24.83 s on B.

Conventional I/Q measures burst duration during each tuning. The Signals
view compares repeated bursts near channel centres with nearby frequencies
to flag candidate protocols, including on channels outside the packet list.
Wideband snapshots still show energy across the band. Neither a peak nor
a burst pattern identifies a transmitter. Confirm a candidate by listening
for valid packets on that channel.

## Offline comparison with split I/Q

The objective is to minimise the longest routine wait for each packet
channel at each location, keeping every dwell and all 418 I/Q tunings.
Both receivers run the same sequence independently. One local receiver
cannot listen in two modes at once.

Use this order in each of eight rounds. The spectrum block changes in
length by only a few tenths of a second. Splitting the Wi-Fi list spreads
the three BLE visits through the round.

| Order | Work |
|---|---|
| 1 | BLE 37, then Wi-Fi 1–7 |
| 2 | Zigbee 15, then BLE 38 |
| 3 | Spectrum work from the table below |
| 4 | BLE 39 and Zigbee 26 together, then Zigbee 25 |
| 5 | Wi-Fi 8–13 |

| Round | Complete nine-tuning wideband sweep first | Next consecutive I/Q hops |
|---|---|---:|
| 1 | Yes | 32 |
| 2 | No | 65 |
| 3 | No | 65 |
| 4 | Yes | 32 |
| 5 | No | 65 |
| 6 | No | 65 |
| 7 | Yes | 32 |
| 8 | No | 62 |

Keep 400 ms per Wi-Fi channel, 500 ms per phase window, 720 snapshots per
wideband tuning and the existing I/Q settle and dwell. Retain discovery,
roaming, network labels and the existing per-site receiver settings.
The 2480 MHz decoder already checks both protocols. Include 26 alongside
15 and 25 to retain those results using the existing BLE 39 capture.
In this model, channel 26 is an additional monitored channel with no network label.

### Timing and tradeoffs

In a longer recording, the replay found eight routine cycles for A and ten
for B. A further cycle on A had a 33.81 s revisit. A also reported two
stream overflows. Their exact timing is unknown. The tool keeps observed
gaps and excludes cycles with at least one second of unexplained time
from projections. Neither Wi-Fi counter reported table drops in 2,328
windows. That counter cannot count transmissions outside a dwell.

| Time between starts on the same channel | A mean | A longest | B mean | B longest |
|---|---:|---:|---:|---:|
| Live, routine cycles | 12.25 s | 20.56 s | 12.51 s | 21.33 s |
| Two wideband scans, one full I/Q pass and one packet round, model | 35.31 s | 35.55 s | 36.64 s | 36.96 s |
| Four I/Q groups, model | 12.27 s | 15.20 s | 12.53 s | 15.74 s |
| Eight I/Q groups, model | 12.29 s | 12.41 s | 12.55 s | 12.71 s |

The serial estimate adds two wide sweeps, one measured I/Q pass and one
average packet round without extra pauses. The eight-group replay reorders
measured channel costs, assumes equal cost per I/Q hop and repeats each
cycle to include the wraparound interval. It keeps four 250 ms pauses and
adds 50 ms for each of six extra stream starts. It assumes unchanged
switching overhead. Extra switches, network stalls or retries can raise
these estimates. The typical interval to **any** BLE advertising channel
is about 4.1 s. A device heard on only one channel still gets one 500 ms
window per round. Detection probability depends on transmission timing.

The mean revisit changes little. Some short intervals get longer. The
eight-group I/Q scan spans 88–90 s instead of 32–33 s. Full wideband scans
finish in about 1.7 s apiece and occur at uneven intervals of roughly 25–38 s.
Use the four-group alternative if short I/Q completion time is more important.

### Possible follow-up for split I/Q

The collector already supports Zigbee 26 alongside BLE 39 in a single
2480 MHz window and separate Wi-Fi reports over one connection with
`wifi_batch`. The eight-group I/Q schedule below remains a replay model.

1. Add a collector option for the eight rounds. Save per-group times and
   coverage as each block arrives. Publish the wideband scans immediately.
   Keep partial I/Q data separate from full spectra. Use acquisition times
   for burst correlation. Never fill missing bins from an earlier cycle.
2. On a stream failure, mark the affected block incomplete, serve the next
   packet windows on time and retry only the missing work when the radio
   recovers. Test dropped connections, malformed reports and recovery on
   the simulator. Keep the existing schedule available for rollback.
3. Compare B with its own baseline over matched periods with A unchanged.
   Record every scheduled and completed window, per-channel revisit percentiles,
   overflow deltas, drop counters, full-band coverage and valid decodes per
   listening second. Keep fault intervals in the trial results. Check the
   same metrics on A before retaining the new schedule at both sites.
4. To recover the extra connection time, test reducing the four post-sweep
   pauses first. Saving 75 ms each would offset six 50 ms connections.
   Compare actual listening seconds per hour with Wi-Fi batching enabled
   before claiming unchanged coverage.

## Earlier single-core baseline, 27 December 2026

One cycle of each mode ran on the same PoE board in an unconfirmed OTA slot.
Each cycle included two rounds of five 500 ms phase windows, thirteen 400 ms
Wi-Fi windows per round, and a final 250 ms pause. Measurements include socket
setup and transfers. The client consumed phase data and basic Wi-Fi reports.
It did not run the production decoders, roaming, discovery or database writes.
The collector retried the unavailable receiver, which can add connection delay.

| Mode | Spectrum only within cycle | Listening rounds | Total cycle | Sample time per tuning |
|---|---:|---:|---:|---:|
| 418 I/Q tunings | 24.71 s | 21.80 s | 46.76 s | 16.384 ms contiguous |
| 9 tunings × 16 snapshots | 2.53 s | 20.60 s | 23.38 s | 6.144 ms split |
| 9 tunings × 48 snapshots | 2.63 s | 22.90 s | 25.78 s | 18.432 ms split |

Additional spectrum-only runs took 1.57 s and 3.62 s for 16 and 48 snapshots
respectively. These are individual measurements. Timing varies, and neither
setting achieved a sub-second sweep. B reported zero errors and overflows at
the end of the trial. Its timeout restored the original image. Fresh recordings
confirmed both receivers resumed their shared schedule.

All 1,670 output bins had measurements. The strongest bin was 2450.225 MHz
in all five sweeps. This does not identify a transmitter. In the 48-snapshot
cycle, 1,434 bins had overlapping views. Their median strongest-to-weakest
spread was 2.61 dB and the 90th percentile was 6.43 dB. Views are taken at
different times with automatic gain. A calibrated source is still needed to
separate changing traffic from passband error and establish usable bandwidth.

Each snapshot captures 384 µs. The median gap between snapshots in the
48-snapshot cycle was 3,405 µs, with a maximum of 4,866 µs. Only 10.3% of
the time between the first sample and last sample of each tuning was sampled.
For a 128 µs pulse placed uniformly inside that span, 86.4% of start times
would put the entire pulse inside a gap. This is a timing model. It excludes
time on other frequencies and does not predict real packet or burst counts.
The narrowband detector needs contiguous 64 µs power histories. A peak and
its FFT index cannot recover duration or distinguish repeated bursts.

## Reproducing on a bench board

Use the [pinned SDK, DSP dependency and board key](../README.md#build-and-test).
Build separately from the production profile. From the firmware directory run

```sh
bash poe/init-key.sh --existing
idf.py -B build-fft -DIDF_TARGET=esp32s3 -DESP_SDR_POE=ON -DAIRTRACE_WIDEBAND=ON \
  -DSDKCONFIG=build-fft/sdkconfig -DSDKCONFIG_DEFAULTS=poe/defaults build
espsecure verify-signature --version 2 --keyfile keys/update.pem build-fft/sdr_poe.bin
```

Follow the [signed update and rollback procedure](../README.md#safe-updates-and-rollback-drill)
with the image in `build-fft`. The normal OTA probes exercise compatibility
with existing clients. Check wideband separately. Use an idle receiver with
no other clients attached, Python 3 and NumPy. Each command saves linear
power and timings to a new JSON file.

```sh
python3 poe/test_fft_bench.py
python3 poe/fft_bench.py --host BOARD_IP --shots 720 --cycle --output wide720.json
python3 poe/fft_bench.py --host BOARD_IP --shots 240 --cycle --output wide240.json
python3 poe/fft_bench.py --host BOARD_IP --narrow --cycle --output narrow.json
```

Omit `--cycle` for the spectrum phase alone. No I/Q samples, Wi-Fi
identifiers or phase data are saved.

## Measurement format

Use the regular rtl_tcp port and send command `0xe7` followed by two
big-endian 16-bit integers for snapshot count (240 or 720) and centre MHz.
The receiver returns the RTL0 greeting, any complete 1,440-byte I/Q blocks
already queued and one [AT-FFT02 report](../main/poe/wideband.h), then closes.
It reports relative trigger times, gain codes, mean and peak linear power
and the transform index of the maximum for each frequency. Unused snapshot
slots are zero. The times are relative to the first trigger, in 240 MHz CPU cycles.

Each snapshot supplies one 1,024-point Hann FFT at 40 MS/s.
The client integrates power by fractional overlap onto the 50 kHz grid, using
the nearest of nine centres from 2406 through 2478 MHz at 9 MHz spacing.
It masks the central ±250 kHz and frequencies beyond ±9.5 MHz, leaving a margin
for the FFT cell width. Five or six contiguous 20 MHz views would leave
centre gaps with that mask. The overlap test rejects uncovered output bins.

### Phase-to-FFT transitions

During the passive discovery rollout, trial firmware reported incomplete ADC writes at the start of a wideband sweep. The final build reads back the bank selection before arming each dump and waits at least 6,384 CPU cycles from trigger before releasing the bank. At 240 MHz this allows 25.6 µs for 1,024 samples at 40 MS/s plus 1 µs for the final writes. The sentinel test, timeout and retry limits remain in effect. Both receivers subsequently completed the two nine-centre sweeps in the [combined trial](bluetooth-pairs.md#passive-discovery-trial).
