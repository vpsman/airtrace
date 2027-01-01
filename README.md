# Airtrace

**Find out when the 2.4 GHz band gets busy and where to look for interference.**

Airtrace is a self-hosted spectrum monitor for networked radio receivers. Compare live traces, rewind the waterfall to a dropout, then check which channels were busy at the time. A single Rust process serves the dashboard and records measurements in SQLite. Collection continues when you close the browser.

**[Try the live demo](https://vpsman.github.io/airtrace/)** · [Build the firmware](firmware/README.md) · [Connect a receiver](#connect-a-receiver) · [Install on Debian](#install-on-debian-13) · [User guide](docs/guide.md)

The project includes two programs. The experimental **ESP32-S3 receiver** captures radio samples and streams them over Ethernet. The **Rust server** collects those samples, stores history and serves the dashboard. You can run the demo without hardware or use a compatible third-party receiver.

## Try the demo

[Open the interactive demo](https://vpsman.github.io/airtrace/) to explore two simulated receivers with a day of sweeps and 30 days of sender history. Everything runs in your browser. You can try the dashboard without hardware or an installation.

Try **Pause** to freeze the sender list, filter by radio type and step back through the waterfall. Select a peak under **Recent events** to replay it, or select a channel below the spectrum to zoom both plots. **Resume** returns to the moving simulation.

To try it offline, open [web/index.html](web/index.html) from a local checkout. To make a single file you can share, run this from the project directory with Python 3.

```sh
python3 packaging/demo.py
```

Open `dist/airtrace-demo.html` in your browser. For a static site, serve only the contents of [web](web/). The demo generates its own data in the browser and keeps edits separate from your live profile.

If Airtrace is already running, [open its demo](http://127.0.0.1:8787/?demo) and use **Demo · Exit** to return to live data. Collection continues in the background. Keep the server private because anyone who can reach it can switch to live data.

## What you can see

| View | What to look for |
| --- | --- |
| Monitor | Compare receivers on the same frequency scale. A moving edge separates fresh samples from the previous sweep. |
| [Airtime](docs/guide.md#airtime-leaders) | Find the largest share of observed airtime, compare senders over days or weeks and expand a Wi-Fi AP to rank tracked client uploads. |
| [Topology](https://vpsman.github.io/airtrace/#topology) | Explore recent Wi-Fi client links and Zigbee or Thread radio hops, inspect Bluetooth Classic and LE senders and check the wireless audio link. |
| Channels | Compare energy across Wi-Fi, Zigbee, Thread and Bluetooth channels. Check [Bluetooth Classic and LE sampling](docs/guide.md#bluetooth-classic-and-le) separately from energy. |
| Events | Inspect new peaks in context and export the displayed events as CSV. |
| Location | Place receivers on a floor plan and compare relative signal levels at a selected frequency. |
| Devices | With compatible firmware, compare sampled sender counts and match addresses to local device names. |

**[Find your Thread network](docs/guide.md#thread)** by saving its channel and PAN ID under **Devices → Known devices → Zigbee and Thread network IDs**. The dashboard uses existing 802.15.4 samples, so this adds no listening time.

**[Track Matter devices](docs/guide.md#matter-over-thread-and-wi-fi)** by tagging a known Thread sender or Wi-Fi client. Filter by **Matter over Thread** or **Matter over Wi-Fi** to see all activity from those devices. The radio summaries cannot identify individual Matter messages.

For example, if a Zigbee sensor drops out every evening, select its channel and check the waterfall around a dropout. Compare the same frequency at a second receiver. If one area consistently shows a stronger signal, move a receiver closer and repeat the measurement with a suspected source switched off.

**Measurement limits.** A sweep samples one narrow slice at a time. At the default settings, a complete sweep takes at least 15 seconds. A faster dashboard refresh shows progress within that sweep. Short bursts can be missed. Channel occupancy measures energy from any source, and the map gives a relative comparison. Neither identifies a transmitter by itself.

## Connect a receiver

**Hardware status.** Two ESP32-S3 receivers installed the signed wideband build with Wi-Fi counters v6 over the air. Both reported estimated Wi-Fi airtime alongside live BLE and 802.15.4 observations. See the [firmware guide](firmware/README.md#build-and-test) for test results and measurement limits.

For a Waveshare **ESP32-S3-POE-ETH** with 16 MiB flash and 8 MiB octal PSRAM, follow the [receiver guide](firmware/README.md) to build the firmware, generate your own signing key, install over USB and test signed updates with rollback. Our Ethernet receiver is based on [ESP-SDR](https://github.com/ESPARGOS/esp-sdr). This project provides source and build instructions only. Each installation generates and keeps its own update key. Connect Ethernet, find `sdr-poe` in your DHCP leases and use its address on TCP port 1234. Keep the receiver and its HTTP management port on a trusted network.

| Capability | Receiver requirements |
| --- | --- |
| Spectrum, history, channel occupancy and events | An `rtl_tcp` endpoint with an `RTL0` greeting, 250 kS/s unsigned 8-bit I/Q and tuning across 2400–2483.5 MHz |
| [Bluetooth Classic access codes and sender identification](docs/guide.md#bluetooth-classic-and-le), BLE frame counts, and sender airtime for Bluetooth and 802.15.4 | Airtrace phase capture with `phase_msps = 4`. Enable [connection reuse](docs/guide.md#bluetooth-classic-and-le) with `phase_batch = true`. |
| [Experimental simultaneous Bluetooth frequencies](firmware/poe/bluetooth-pairs.md) | Receiver reporting `phase_pairs: 1` and collector setting `phase_pairs = true` |
| Wi-Fi activity | Airtrace Wi-Fi counters. Version 2 adds broadcast names, version 3 adds managed client links and version 5 adds automatic discovery with no AP or client list. |
| Estimated Wi-Fi airtime | Wi-Fi counter firmware v6 and `wifi_airtime = true` on each upgraded receiver. [How to enable it](docs/guide.md#airtime-leaders). |

The optional extensions are specific to the companion firmware. Leave them disabled on a standard `rtl_tcp` source. Receiver support depends on tuning range and supported sample rates.

1. For a foreground installation, run `umask 077` in your shell before creating any files. Copy [airtrace.example.toml](airtrace.example.toml) to `airtrace.toml`. Keep your settings in the copy. Set `database` to a path in a private directory outside the source tree. Check permissions on existing databases and backups separately.
2. Configure one to eight receivers, each with a unique name and IP address/port pair. Remove unused receiver blocks. Keep the order stable because historical measurements use receiver indices.
3. Run `cargo run --release --locked -- airtrace.toml` and open [Monitor](http://127.0.0.1:8787/).

An example receiver block using a documentation address follows. Replace the address with your receiver's endpoint.

```toml
[[receiver]]
name = "Receiver A"
description = "Living room" # optional dashboard label
address = "192.0.2.10:1234"
```

Each receiver runs independently. Start with the spectrum alone, then enable optional features in the [user guide](docs/guide.md). It covers [balancing spectrum and packet scans](docs/guide.md#balance-spectrum-and-packet-scans), [device matching](docs/guide.md#automatic-device-matching), [Wi-Fi activity](docs/guide.md#wi-fi-activity), [Home Assistant and MQTT](docs/guide.md#home-assistant-and-mqtt), backups and the HTTP API.

## Install on Debian 13

Stop any foreground collector first. The package may start the service during installation using loopback defaults on a new system. Build on the architecture you intend to run. The bundled SQLite dependency requires Rust 1.89 or later. On Debian 13, enable [trixie-backports](https://backports.debian.org/Instructions/) for Rust and Cargo. The script runs the Rust tests and writes a Debian package for the server, a source archive containing both programs and checksums to `dist/`.

```sh
sudo apt install build-essential dpkg-dev python3
sudo apt install -t trixie-backports rustc cargo
bash packaging/build.sh
(cd dist && sha256sum -c SHA256SUMS)
sudo apt install "./dist/airtrace_0.27.0_$(dpkg --print-architecture).deb"
sudoedit /etc/airtrace/airtrace.toml
sudo systemctl enable --now airtrace
sudo systemctl restart airtrace
```

The service runs as the `airtrace` user. Its default database is `/var/lib/airtrace/airtrace.sqlite3`. Check `systemctl status airtrace` and `journalctl -u airtrace` if a receiver stays offline. The Ethernet receiver accepts one client at a time.

The installed documentation under `/usr/share/doc/airtrace/` includes the README, user guide, boundary recovery test plan and project licence. Links to the firmware, its Apache notice, example configuration, source directories and tests refer to the source tree. To follow them, open the README in the checkout or the extracted `dist/airtrace-0.27.0-source.tar.gz` archive.

Removing or purging the Debian package leaves the database in place. When retiring a server, review the configured database path, SQLite side files and backups for saved device and network data.

## Privacy and access

- **Keep the dashboard private.** Airtrace has no built-in login or TLS. It binds to loopback by default. For remote access, use a trusted tunnel or an authenticated HTTPS reverse proxy. Restrict receiver ports 80 and 1234 to trusted hosts. Anyone who can reach port 1234 can request radio samples and Wi-Fi reports containing sender addresses, broadcast network names and observed client–AP links.
- The HTTP server accepts `localhost` and literal IP addresses by default. For a DNS name, add `allowed_hosts = ["airtrace.example.invalid"]` above the first TOML section, substituting your exact hostname without scheme, port or wildcard. Restart the server. Only add names you control. These checks limit DNS rebinding. They provide no authentication. Configure any reverse proxy to reject unexpected hostnames before forwarding requests, especially if it rewrites the Host header.
- Monitor only equipment and networks you are authorised to observe. Optional sender summaries can contain radio addresses, broadcast names and timestamps. The application stores summaries without raw packet payloads or I/Q recordings.
- Sweeps and hourly sender totals, including radio addresses, follow `retention_days` (14 days by default). Detailed listening windows are kept for about a day. Cleanup runs at startup and hourly, even if all receivers are offline. Optional managed Wi-Fi tracking persists its inventory and most recent observations until stopped.
- Browser profiles can contain device names, saved Wi-Fi connections, SSIDs, timestamps and a floor plan. Backups are unencrypted. Streamer mode conceals Wi-Fi network names and radio addresses. Saved device names and manual labels stay visible. Review screenshots, logs and exports before sharing them.

## Development

The server and signal processing live in [src](src/). The dashboard in [web](web/) is embedded at compile time. Rebuild the Rust server after editing it. For a foreground build, use Rust 1.89 or later, Cargo and a C compiler. On Debian 13, use the [build dependencies above](#install-on-debian-13). Running Airtrace requires no JavaScript build step or external database.

```sh
cargo test --locked --release
cargo build --locked --release
python3 tests/integration.py
TEST_DISCOVERY=1 python3 tests/integration.py
TEST_WIFI_AIRTIME=1 python3 tests/integration.py
TEST_WIFI_AIRTIME=1 TEST_DISCOVERY=1 python3 tests/integration.py
```

The four-receiver replay compares ordinary recordings with the paired survey off and on. On Linux, set `TEST_MAX_PAIRED_US=260` to add CI’s repeated CPU and burst checks. This requires per-thread `/proc` schedstat data. The Ubuntu runner allows up to 260 µs of median worker CPU time per processed 100 ms lane and a 15% increase in median collector CPU time.

Worker CPU time can vary across runners even when the collector and replay code are identical. The Airtime checks summary shows the CPU model, available logical CPUs, and each trial’s timings and skip rate. [Issue #24](https://github.com/vpsman/airtrace/issues/24) records earlier measurements by revision. Before adjusting the CPU budget, run the replay with the same known-good build on the old and new hardware. If the old runner is unavailable, use the last known-good build to establish a fresh baseline on the new runner.

The CPU stress test sends visits without waiting for radio dwells. For each run with the survey on, the test takes the highest fraction of eligible lanes skipped by any receiver. The median of those fractions must stay below 25%. If this check or either CPU check fails after three pairs of runs, the test adds two pairs and checks all five together. A mismatch in ordinary recordings fails immediately.

Both the default suite and CI finish the comparison with one paced round with the survey on. Simulated packet replies wait for the 100 or 500 ms dwell plus 20 ms of settling. The initial I/Q sweep still runs at full speed. This round must process all 48 eligible lanes without skips and match the ordinary results from the survey-disabled baseline. Its timings stay out of the CPU measurements.

The Airtime checks summary names each failed limit. For a suspected runner incident, compare the same replay on the base revision and rerun the failed job on the same commit after the incident clears. Keep the limits enabled. See [Evaluating boundary recovery](docs/boundary-recovery.md) for the separate field test.

The integration tests start simulated receivers on loopback and use temporary databases. To test MQTT, run `TEST_MQTT=1 python3 tests/integration.py` with a disposable broker on `127.0.0.1:18884` that accepts anonymous local connections. This mode publishes test data and skips the restart checks. For the optional [browser tests](tests/), run the example instance in another terminal. Use a disposable checkout with Node.js and npm (tested with Node.js 24 and Playwright 1.66.1). Install Chromium's system dependencies first if your system lacks them.

```sh
npm install --no-save --package-lock=false playwright@1.66.1
npx playwright install chromium
for test in tests/*.mjs; do node "$test" http://127.0.0.1:8787/ || exit 1; done
```

To check Wi-Fi width on Back in Chromium, Firefox or WebKit, open the live example dashboard in two tabs of a fresh browser profile. No receiver is needed.

1. In the first tab, select Wi-Fi channel 6 and 5 MHz in Monitor. Open `/?demo` in that tab.
2. In the second tab, choose 10 MHz in Channels. Return to the first tab and use the browser's Back button.
3. If the browser reset the channel on reload, select Wi-Fi channel 6 again. Check that Monitor shows 10 MHz and 2432–2442 MHz. Open Channels and check that Wi-Fi is selected and the hint describes a 10 MHz window.

To distinguish a cached restore from a reload, run `addEventListener("pageshow", e => console.log(e.persisted))` in the first tab's console before opening the demo. A cached restore logs `true`. A reload discards the listener.

The Debian recipe is for local installation. Review dependency licences and include the required sources and notices before redistributing any binaries.

When reporting a problem, include the Airtrace version, receiver capabilities and steps to reproduce it with synthetic data where possible. Leave credentials, diagnostic dumps, device addresses and private network details out of public issues.

## Licence

Copyright © 2026 Airtrace contributors for original work. Copyright in the upstream firmware belongs to the ESP-SDR authors and other credited contributors.

Airtrace is free software under the [GNU General Public License, version 3 or later](LICENSE) (`GPL-3.0-or-later`). This covers the server, dashboard, receiver firmware, tools, tests and documentation. Airtrace comes without warranty.

The receiver builds on [ESPARGOS/ESP-SDR](https://github.com/ESPARGOS/esp-sdr). See [upstream credits and changes](firmware/README.md#licence-and-upstream). Third-party code retains its own terms, including the [Apache-2.0](firmware/LICENSE-Apache-2.0) ESP-DSP-derived FFT kernel.
