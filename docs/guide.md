# Airtrace user guide

[Setup and hardware requirements](../README.md) · [Find interference](#find-interference) · [Airtime](#airtime-leaders) · [Devices](#devices-and-signals) · [Wi-Fi](#wi-fi-activity) · [MQTT](#home-assistant-and-mqtt) · [API](#read-only-api-endpoints)

Links to the dashboard use the default loopback address. For a DNS name or reverse proxy, follow [Privacy and access](../README.md#privacy-and-access) to configure `allowed_hosts` and substitute your server address. The examples use synthetic names and identifiers.

If you’re reading the Debian package’s installed copy, open this guide in the [source tree](../README.md#install-on-debian-13) to follow links to the firmware guide and audio source code.

## Find interference

1. In Monitor, compare both traces and the waterfall. Click to pin a frequency, or select an event to freeze its sweep. The waterfall displays the last 120 sweeps newest first. Select a receiver to see only its recordings. The default shows each completed sweep in order. Rows are spaced by sweep, so check timestamps for gaps.
2. In History, choose a local timestamp and press Go to load the latest sweep at or before it. Step or play through the record. Resume returns to current readings. Collection continues during playback. By default, Airtrace retains sweeps and events for 14 days. It clears expired records at startup and every hour, even when receivers are offline. SQLite reuses the freed pages. Allow about 1–2 GB for two receivers at the default timing.
3. Channels reports the fraction of sampled 50 kHz bins at least 9 dB above each receiver's sweep median, across up to 20 sweeps. The overview shows the higher occupancy for each channel. Wi-Fi 1–13 uses nominal 20 MHz windows. Zigbee and Thread share the 2 MHz 802.15.4 windows for channels 11–26. This is an energy proxy. It cannot identify the transmitting protocol or measure true airtime.
4. Events records new peaks at least 17 dB above the median, groups neighbouring bins, suppresses persistent peaks from the preceding sweep of the same type on that receiver and keeps up to four candidates per receiver per sweep. The first sweep of each type can report existing signals. A persistent peak can trigger another event if at least three minutes have passed since the preceding sweep of that type. Use the CSV export to save the displayed page. A high reading alone does not prove harmful interference.
5. In Location, add a PNG, JPEG or WebP floor plan and drag the markers. Click an event, then open Location to compare that frequency using each receiver’s most recent sweep at or before the selected time. The map shows timestamps and excludes readings more than 60 seconds behind the cursor. Use persistent sources for this comparison. Shading shows relative excess near the receiver positions. The app suggests an area only when one receiver exceeds the busy threshold and leads by at least 6 dB. Leave one fixed, move the other and repeat. Verify a suspected source by observing whether the signal disappears when the device is switched off.

### Measurement limits

The boards have automatic gain and independent clocks. Power is approximate dBFS relative to digital full scale. The map is a search aid with no distance, bearing or precise coordinate estimate. Use stable signals and check both receivers side by side before comparing locations.

The collector requests 250 kS/s complex unsigned I/Q. It tunes 418 times from 2400.1 to 2483.5 MHz, spacing centres 200 kHz apart. Each step discards 20 ms of samples, then averages 512-point Hann FFTs over at least 16 ms and retains four central 50 kHz bins. It excludes DC and trims the final two out-of-band bins. Each sweep therefore takes at least 15 seconds plus retune and network overhead. Receivers run independently. Each sweep is timestamped on completion by the host. Short or hopping transmissions can be missed. The receiver does not acknowledge retune boundaries. Validate frequency alignment with a known signal and increase settle_ms if prior-frequency energy bleeds across hops.

### Balance spectrum and packet scans

For comparable measurements, give every location the same channel list and timing. This example focuses packet decoding on two Zigbee networks while still measuring energy across the entire band. On receivers with [phase firmware](#most-active-senders) and [Wi-Fi counters](#wi-fi-activity), merge these settings into the collector configuration and restart it. Keep your existing network labels and Wi-Fi options. Before restarting, validate a source installation with `target/release/airtrace airtrace.toml --check`. For the Debian package, run `sudo -u airtrace /usr/bin/airtrace /etc/airtrace/airtrace.toml --check`. This reads the configuration without opening the database or connecting to any receivers. Omit the Wi-Fi `receivers` list to include every receiver.

```toml
[talkers]
rounds = 2
zigbee_dwell_ms = 500
channels = [15, 25]

[wifi]
rounds = 2
channels = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
```

Each receiver sweeps half the band, listens on Zigbee channels 15 and 25 and the three BLE advertising channels, then visits all 13 Wi-Fi channels. It repeats this sequence for the other half. Monitor holds the partial sweep while listening. Only complete sweeps enter history.

**To survey all Zigbee channels**, remove only the `channels` line under `[talkers]` and restart the collector. It will listen on channels 11–26. The `networks` labels do not limit scanning. A channel list selects frequencies, so other networks on the same channels can still appear.

### Rotating Zigbee survey

To keep listening to the main networks every round while checking the rest of the band, add `survey_receivers` under `[talkers]`. Keep the existing network labels and Wi-Fi settings.

```toml
[talkers]
rounds = 2
zigbee_dwell_ms = 500
channels = [15, 25, 26]
survey_receivers = ["Receiver A", "Receiver B"]
```

Each named receiver independently visits one extra channel for 500 ms per listening round. The example cycles through 11–14 and 16–24, then repeats. With two rounds per sweep, the survey advances twice per sweep. The 13 extra channels take about 3–4 minutes when alternating whole wideband and conventional sweeps with all 13 Wi-Fi channels enabled. Actual timing depends on the receivers and network.

The rotation starts at the lowest eligible channel on collector restart. A failed attempt advances the rotation so one bad frequency cannot block the others. Survey receivers always decode channel 26 during BLE 39, even if 26 is omitted from the fixed list. If all channels are already covered, there is no extra dwell. Remove `survey_receivers` to return to the fixed list alone.

The Talkers view uses measured listening time for each channel, including quiet visits. The status API lists the full monitored band in `zigbee_channels`, the every-round list in `zigbee_fixed_channels` and the selected receivers in `zigbee_survey_receivers`.

### Round timing

For the first example with two fixed Zigbee channels, conventional I/Q and no rotation, expect about 16 seconds between packet visits and 31 seconds between completed sweeps. Scanning all 16 Zigbee channels gives about 22 and 45 seconds respectively. These estimates exclude switching, processing and network overhead. Compare **Channels** and **Location** over several sweeps and check timestamps because the receivers can drift. Energy on an unselected channel still appears in spectrum measurements, but you won't get decoded senders there.

Each section accepts `rounds` from 1 to 4, shared across participating receivers. The default of 1 listens only after a complete sweep. Extra rounds are spaced evenly by spectrum hop count. If both are due together, phase runs first. Extra rounds delay completed sweeps, and the displayed sweep duration includes pauses before the last hop. Large dwell times and high round counts can push sweeps beyond the three-minute MQTT availability timeout.

For a receiver running the [experimental wideband firmware](../firmware/poe/fft-bench.md), set `wideband_sweeps = 3` inside its `[[receiver]]` block. Values 1–4 select how many wideband sweeps run before one conventional I/Q sweep. Omit the setting or set it to zero for I/Q only. Both modes use the same listening channels, rounds and dwell times. The wideband path uses nine tunings with a fixed 20 ms settling delay and 720 individual 25.6 µs captures per tuning. The top-level spectrum timing settings apply to I/Q.

Wideband rows in `/api/frames` include `wideband` timing statistics. The collector measures burst duration from continuous I/Q samples within each dwell, including in split sweeps. Wideband captures have gaps, so enabling them can reduce how often protocol candidates appear. If a report is missing or invalid, Airtrace discards the partial sweep and attempts a full I/Q sweep. A successful I/Q sweep enables another wideband attempt. Disable the setting if the receiver is downgraded.

### Alternating complete sweeps

Set `wideband_sweeps = 1` and `whole_sweeps = true` in a receiver block to run a full wideband scan, the configured packet rounds, a full I/Q scan and the packet rounds again. Packet listening replaces the usual 250 ms pause. A failed scan discards its partial data, runs packet rounds and moves on to the other scan type. After a failed scan, the first failed listen marks the receiver offline unless another window has already succeeded. A successful window restores connectivity while keeping the scan error visible. If the scan and all listeners fail, the collector allows at least six seconds for the packet rounds and retry delay together. Keep this option off for older firmware or if shorter maximum packet gaps matter more than finishing each spectrum in one pass.

With `channels = [15, 25, 26]` under `[talkers]` and all 13 Wi-Fi channels, one packet round visits BLE 37 and Zigbee 15, Wi-Fi 1–4, BLE 38 and Zigbee 25, Wi-Fi 5–8, then BLE 39 together with Zigbee 26 and Wi-Fi 9–13. Channel 26 uses the existing 2480 MHz window. Explicitly set `zigbee_dwell_ms = 500` for the same duration as BLE.

For firmware reporting `wifi_reused` in `/status`, set `wifi_batch = true` in that receiver block to share a connection within each Wi-Fi group. Each channel retains its own 400 ms report. A broken shared connection makes the collector retry the unfinished channel separately. Each retry uses the current tracking settings. The counter advances for every additional successful report on a connection.

## Devices and signals

Open [Devices](http://127.0.0.1:8787/#devices) or try the [simulated examples](http://127.0.0.1:8787/?demo#devices). Signal candidates come from the ESP32s. The known-device list and audio link come from independent sources. The narrowband sweep cannot identify the sender of an individual burst. The independent frame counter below uses a different radio mode. Selecting a candidate opens its strongest recorded spectrum peak. Open Location to compare the receivers on that sweep.

### Settings, backups and streamer mode

Open the sliders icon in the top bar. The live dashboard uses one browser profile for device imports, manual names, network channels, refresh and sort preferences, receiver descriptions, positions and the floor plan. Other tabs on the same site receive changes automatically. The [standalone demo](../README.md#try-the-demo) and the dashboard’s **Demo** mode simulate receiver sweeps, senders and events in your browser. They do not request live readings. Reload to discard edits. The demo streamer switch is local to the tab and leaves the live preference unchanged.

**Receiver descriptions** lets you add a room or short note beside each receiver name. Open **Settings → Receiver descriptions** or choose **Edit** on the Receivers card. Enter up to 64 characters and choose **Save descriptions**. For example, a description of `Living room` displays as `Receiver A - Living room`. Clearing a field restores the server default. Changes apply to this browser, including when viewing past sweeps.

To set a default for all browsers, add `description = "Living room"` to the corresponding `[[receiver]]` block in the server TOML and restart Airtrace. Keep the receiver name and order unchanged. Wi-Fi settings and browser overrides use the name, and recordings use the receiver's position in the list. Server descriptions are visible to dashboard clients through `/api/status`. Remove the optional `description` lines before downgrading to an older server that does not recognise them.

- **Export JSON** downloads a portable, unencrypted copy. Keep it private. Store exports and import files (including CEF, TSV and plain text) outside the project. The backup includes browser-specific receiver descriptions and their receiver names, device names and addresses, AP groups, any floor plan, imported connection records and saved Wi-Fi observations for enrolled clients. These can include current and previous BSSIDs, SSIDs and timestamps. Discovery-only records, the tracking management key, server settings and recorded sweeps stay out of the export.
- **Import JSON** checks a backup and shows a summary. **Replace and reload** replaces the entire dashboard profile on this browser. Export a copy first if you need to keep the current profile. Use the individual device imports to add entries without replacing the profile. There is no automatic server upload. Use this backup to move your dashboard to another site address or browser.
- **Streamer mode** starts off. The switch reloads the page and remembers the choice locally, independently of backups. Airtime and Frames replace all Wi-Fi AP names with temporary sender numbers. Other views can still show AP group names, saved device names and manual labels. Review names before sharing if they identify people or rooms. Unknown senders, including broadcasts with only a self-reported name, get temporary sender numbers.
- Click a masked **MAC**, **IEEE** or **NWK** address to reveal it. The blur uses a fixed placeholder, so a screenshot of the mask contains no pixels from the address. A recording will capture any address you reveal, even briefly. A second click, Escape, switching views or leaving the tab hides it again. It also hides automatically after 10 seconds. Zigbee shows the extended address when available, otherwise the short address. PANs, receiver names, descriptions and addresses, backups, editing controls, receiver errors and the floor plan stay hidden. The map uses illustrative positions. This is a presentation setting. The underlying API, browser storage, developer tools and address bar can still reveal private information. Share just the app tab.

### Live Monitor and automatic names

Open [Monitor](http://127.0.0.1:8787/). A moving dot on each trace shows the latest measurement. Dimmed points to its right come from the last completed sweep. The waterfall's **LIVE** row fills with fresh samples at the same pace as the spectrum. Grey areas are unmeasured. The strongest-signal view compares only receivers that have reached each frequency in this sweep. **HOLD** keeps the sweep visible between scans, including during packet reception. **WAIT** means there is no current sweep to display. Click the live row to pin a frequency or a recorded row to replay it. Only completed sweeps enter the history below the live row, event detection and location estimate. Pause switches to recorded data and closes the live feed. Return to Monitor and resume to reconnect.

**Channel activity** shows the highest sampled occupancy across receivers for Wi-Fi 1, 6 and 11, your configured Zigbee channels (15 and 25 by default in the display), and Bluetooth LE advertising channels 37, 38 and 39. Occupancy measures energy from any source. Click a row or a channel number below the spectrum to zoom both plots. Click the selected channel again to return to the full band. The frequency menu has all 13 Wi-Fi, 16 Zigbee / Thread and 40 Bluetooth LE channels. The full-band BLE guide labels the three advertising channels. Data channels are marked with ticks where space permits. Bluetooth LE sender rows show the observed channel when available.

**Refresh**, beside the frequency range selector, sets the live spectrum, waterfall and sender update interval for this browser. Choose 250 ms (default for Live and Demo), 500 ms, 1 s, 2 s, 5 s or 10 s. Slower updates leave collection running at full speed. A brief listening window can pass between updates. Each receiver’s coloured line marks its tuned frequency while listening. Sweep animation respects the system reduced motion preference.

**Live senders** lists senders for up to five minutes after they were last heard. Counts and activity bars cover the last 60 seconds, so quiet senders can show zero frames. The busiest senders appear first. Among senders with zero frames, the most recently heard appear first. Bluetooth is blue, Zigbee is red, Wi-Fi APs and clients are green, and wireless audio is purple.

**Pause** freezes Live senders at the time of the last update. You can still filter, sort and page through that snapshot while you replay recorded sweeps. **Resume** starts live updates again.

**Sort** also offers fewest frames, last heard, name and channel. Choose 8, 12 (default), 16, 24, 40 or 100 rows per page. On wide screens both charts resize to line up with the list. Pages longer than 24 standard rows can scroll within the panel. Expand the list to use full-page scrolling. The arrows move through all matches. Changing the sort, filter or page size returns to the first page. Refresh, sort and row count preferences are saved in the browser and included in configuration backups. The activity bars show one-second counts with the newest on the right. The shorter bar under each count compares it with the busiest matching sender. Expand the list with the corner icon for frequencies and connection details. Press Escape or select the icon again to restore the charts. Each receiver alternates independently between sweeping and packet reception. A quiet part of the chart can mean the receiver was elsewhere. Totals include all matches. The separate Rankings view uses completed listening windows.

The collector keeps the latest 8,192 verified Bluetooth and Zigbee frames and 512 Wi-Fi listening windows in memory. Heavy Bluetooth or Zigbee traffic can push older frames out before five minutes have passed. The Wi-Fi buffer can fill sooner with more receivers, more channels per cycle or shorter sweeps, even on a quiet network. In either case, a sender can disappear early if its last observation leaves the buffer.

The read-only server-sent event endpoint `/api/live?interval_ms=1000` sends a snapshot immediately and then at the selected interval. The server limits intervals to 250–10,000 ms and defaults to 250 ms for clients that omit the parameter. If you use a reverse proxy, disable buffering for that endpoint. The `radios` array contains individual scan starts, scan flags, tuned frequencies and errors in the same order as `bins`. The decoder processes 100 ms blocks with overlap to avoid losing or counting frames twice at block boundaries. Real-time observations from a window interrupted by a radio fault may disappear without entering history.

### Airtime leaders

Open [Airtime](http://127.0.0.1:8787/#airtime) from the navigation bar or the bottom of Live senders. [Try the simulation](http://127.0.0.1:8787/?demo#airtime) to compare a week of activity with the last day. On a live system, enable [packet listening](#most-active-senders) for BLE and 802.15.4, or [Wi-Fi counters](#wi-fi-activity) for Wi-Fi. Recording continues with the browser closed. Earlier versions saved counts without lengths, so history begins with new samples after upgrading.

**Airtime** ranks 802.15.4, Bluetooth LE and Wi-Fi senders together by observed transmission time. The ring shows the leader’s share of all recorded airtime in the period and radio filter. For example, a sender with 12 seconds of a 30-second total has a 40% share, even if the receiver listened for hours. The chart shows the top four individually and combines the rest. Hover or use the arrow keys to inspect an interval. Stripes mark intervals without listening time for the selected metric. **No timed samples** means a receiver scanned for Wi-Fi but only collected counts. A blank interval with coverage means no matching frames were decoded.

- Compare senders on the same channel. Multiple receivers can hear the same frame, and uneven listening times can favour some channels. The **ms / sampled s** column divides a sender’s transmission milliseconds by seconds listened, including quiet visits. Bluetooth LE uses all three primary advertising channels. Sampling misses traffic between visits and packets that fail decoding.
- Search covers the top 300 senders for the selected metric and radio filter. It preserves rank and share. The totals, chart and **Others** include all senders. Expand a row for the peak interval, last observation and sampled time. **Name sender** uses the same local labels as Live senders. Automatic matching uses sender identities from the selected period and configured channel mappings. If the server groups senders into **Others** on a Zigbee channel or conflicting identities could hide another PAN there, automatic matching on that channel requires an exact IEEE address or a saved PAN. Short addresses can be reassigned and BLE addresses can rotate.
- **Frames** ranks by sampled count. It includes all Wi-Fi observations, even those without timing, and wireless audio, which counts primary packets and confirmed acknowledgements separately.

**Wi-Fi names.** With `broadcast_names = true` under `[wifi]`, the Airtime and Frames rankings show the most recent readable broadcast SSID for each AP address from the last 24 hours of the selected period. A hidden beacon clears the previous name in the AP rows of Airtime, Live senders and Devices → Most active senders. Airtime refreshes its report once a minute. Updated receivers keep a hidden beacon for the rest of that 400 ms window. A broadcast can restore the name only when its listening window starts after the hidden window ends. These views also suppress names from the first 399 ms after a data cutoff because an earlier 400 ms window could overlap them. In Live senders this applies at the five-minute boundary and when the queue fills. A saved AP label or UniFi name takes priority, with the SSID below it. APs sharing an SSID stay separate. You can search by SSID.

In streamer mode, **Airtime and Frames** use the same temporary sender number for each AP until you reload the page. They exclude saved AP names and SSIDs from search and show a blurred placeholder only when a broadcast name is available. **Live senders and Most active senders** can still show saved AP labels. They substitute a number if a label contains the current SSID, ignoring case, spacing, punctuation, accents and invisible formatting. Short or punctuation-only SSIDs can hide unrelated labels. Review saved labels before sharing, especially for lookalike spellings and APs without a recent SSID. The API still supplies names to the browser.

**Enable Wi-Fi estimates.** [Update the receiver](../firmware/README.md#airtrace-wi-fi-counters) and check that its `/status` reports `wifi_counts: 6`. Add `wifi_airtime = true` to that receiver’s `[[receiver]]` block and restart the updated collector. Keep the existing `[wifi]` settings. The option defaults to false. Leave it off on older firmware, which rejects timing requests. Remove the option before downgrading the collector. Existing counts stay in **Frames**. Earlier reports lack lengths and speeds and cannot be backfilled.

Wi-Fi APs and clients marked **Est.** include sampled beacons and infrastructure data, including retries. A receiver estimates duration from frame length including FCS, PHY rate and preamble. It supports legacy 802.11b/g and single-stream 802.11n mixed format with convolutional coding. The [ESP32-S3](https://www.espressif.com/sites/default/files/documentation/esp32-s3_datasheet_en.pdf#page=61) cannot decode Wi-Fi 6 (802.11ax) transmissions or frames sent over two or more spatial streams. These transmissions are missing from both counts and airtime, so busy devices may rank low even when every captured frame has timing. For aggregated frames, the estimate assumes each reported length covers one subframe and counts its encoded length and delimiter, omitting shared preamble, padding and other shared overhead. This can underestimate busy links. A driver reporting the entire aggregate length on every subframe would overestimate them. This assumption still needs validation against over-the-air captures. Control frames and silent gaps are excluded. [Wireshark’s radio dissector](https://gitlab.com/wireshark/wireshark/-/blob/08e08934ec38a90411e766590ca45f9a1f1a8b9c/epan/dissectors/packet-ieee80211-radio.c) describes PHY timing calculations.

Check the number of timed Wi-Fi frames above the chart and in each expanded row. Unsupported rates, missing metadata and counts-only receivers can reduce a sender’s share. The display flags observations dropped at the receiver’s 80-entry limit and invalid timing records separately. A rejected estimate affects one sender in one listening window. Its frame counts are retained. Each Wi-Fi role and MAC combines tunings. For Airtime the channel shown has the most timed frames, and the rate divides by timing-enabled listening time on channels with timed observations, including quiet visits. **All frames** and last heard include untimed observations. For Frames the channel and rate use all observations.

For [2.4 GHz IEEE 802.15.4](https://labs.ece.uw.edu/funlab/802_15/802.15.4-std.pdf#page=52), Airtrace counts 32 µs per octet of the checksum-verified frame plus six physical-layer octets. For [legacy Bluetooth LE advertising](https://www.bluetooth.com/blog/bluetooth-low-energy-it-starts-with-advertising/), it counts 8 µs per payload octet plus ten octets for the preamble, access address, header and CRC. Neither includes gaps between packets. The total covers supported transmissions only.

The page refreshes about once a minute, independent of sweep playback. Tabs requesting the same period can share the latest report within a minute. Periods include the current partial hour and end at the report timestamp. For instance, **24h** covers 23 complete hours plus the hour in progress. Chart intervals align to UTC boundaries and display in local time. The first and last intervals may be partial. **7d** is the default when available. Hourly totals follow `retention_days` (14 in the example configuration) with cleanup at startup and hourly. They include sender addresses, channel, role, counts, duration, timestamps, and available BLE names or Zigbee identities. Wi-Fi network names, client links and Zigbee hops stay out of the hourly totals. Imported and manual labels stay in the browser.

### Live network topology

Open [Topology](http://127.0.0.1:8787/#topology) or [try the simulation](http://127.0.0.1:8787/?demo#topology). The default **Networks** view fits up to 96 Wi-Fi and 96 Zigbee senders at once. Select **Bluetooth** or **Wireless audio** to see those radios separately. Select a sender to highlight its neighbours and inspect the source and age of each link. Use **+ more** to page through larger networks. Scroll the mouse wheel over the map to zoom around the pointer, or use **+** and **−**. Drag the background to pan when zoomed in. Zoom out from 100% to open **Wide** view with up to 192 senders per network type. On desktop this gives the map the full width until you select a device. **Fit map** restores the default view. Hover or focus a device to read its full name. Zoom in to fit more characters in each label. **Pause** holds the map while you inspect it. Leaving Topology returns it to live mode and preserves any paused Monitor snapshot.

In **Networks** or **Wi-Fi**, use the buttons beside the search box to choose how Wi-Fi appears. You can switch views while paused.

- **Hybrid** opens by default. Each broadcast has its own node with the saved AP name and the network name (SSID). Hover or focus a shortened label to read it in full.
- **By network** groups APs broadcasting the same SSID. Each client stays under the AP that last served it. Hidden or unknown SSIDs stay separate.
- **By access point** combines broadcasts with the same saved AP name. Give each physical AP a distinct name and use it for all its broadcasts in **Devices → Known devices**. Unnamed radios stay separate. Select an AP to inspect its broadcasts and clients. Each link still uses the activity of its own radio.

Select a Wi-Fi client to see its last recorded AP and, when known, the previous AP. Streamer mode keeps saved AP names visible and replaces SSIDs with labels such as **Network 1**. Choose AP names you’re comfortable sharing.

Zigbee devices are grouped by observed hops from a likely coordinator, or from a well-connected sender when the coordinator is missing. Labels wrap and move into free space around the nodes. Very crowded meshes use a grid. Select **Zigbee** to give these devices the full map width. A double outline marks an AP or likely coordinator. The **Zigbee coordinators** list shows channels, last observations and direct link counts. Airtrace labels ZHA and Zigbee2MQTT (Z2M) when a saved or uniquely inferred PAN and channel identify one integration. A configured coordinator stays visible even if it has no recent observations. See **Devices → Known devices → Zigbee network IDs** to set a PAN. Use **Unlinked** to hide or show senders without a visible link. Select **Focus on neighbours** to isolate a sender and its direct links. Press Escape to return to the map.

Dots move away from each active sender. The busier the sender over the last 60 seconds, the faster its dots move. Zigbee hops last observed more than a minute ago stay still and appear dashed. The five speeds start at 1, 4, 16, 64 and 256 observations. Wi-Fi counts data frames only, Zigbee counts frames, and wireless audio uses packets or acknowledgements. Quiet senders and stale audio telemetry have no dots. Reduced motion keeps dots still. Hover or select any sender, including unlinked radios, for the count.

These counts reflect sampling time and channel coverage. They cannot establish total throughput or traffic on a specific link. The activity charts cover the last minute and scale independently. Wi-Fi charts include beacons.

- **Wi-Fi** shows the last AP by exact BSSID from [Wi-Fi tracking or imported connections](#wi-fi-activity). A record may be older than the sender window. Check its timestamp before assuming the client is still connected. Streamer mode keeps the links visible but hides SSIDs and radio addresses. Saved device names and manual labels remain visible.
- **Zigbee** uses short address `0000` as the coordinator for each channel and PAN. The decoder also hears other 802.15.4 traffic, so this role is inferred. A line shows an attempted unicast hop from a checksum-verified data frame. The decoder cannot confirm delivery or a complete route. The optional `peers` field in a live sender row lists destination short addresses and last observation times in Unix milliseconds. Both endpoints must have transmitted on the same channel and PAN in the last 24 hours. Topology requests `/api/live?topology=true` to include these hops, their endpoints and observed coordinators for 24 hours. The regular live stream keeps its five-minute window. Completed listening windows preserve link evidence across restarts. Older recordings without destination fields can establish coordinator presence but cannot restore links.
- **Bluetooth LE** shows advertisers individually. Advertisements do not establish pairing.
- **Wireless audio** shows the monitored transmitter and adds the receiver when the transmitter reports an acknowledgement.

### Automatic device matching

Airtrace automatically uses saved addresses on Monitor and Devices. Open **Match devices** under Live senders to check the number of saved addresses and matches for each source. The totals use the counting period selected on Devices. Use **Matched devices** to filter either view to automatic matches. Select a sender to see the evidence or the reason a name is missing.

**Sender filters** on Monitor and Devices show counts of sender addresses in the selected time window and channel or protocol. Select a status to narrow the list, then select it again to clear it. Several addresses can belong to one physical device.

- **All senders** counts every Wi-Fi AP as **Known**, even without a custom label. Other senders, including Bluetooth LE devices, need an address match or manual name to count as known.
- **Wi-Fi** separates **APs**, **Linked clients** and **No AP link**. Pick an **AP group** or **Ungrouped** to see the radios in that group and their last linked clients. A client with no BSSID, only an SSID or a recorded disconnection stays under **No AP link**. The last observed link can predate the activity window.
- **802.15.4** and individual Zigbee channels distinguish **Known**, **Unknown here** (same local network ID), **Other PAN** (different from every resolved local network ID on that channel) and **PAN unclear** (insufficient evidence). Changing views clears the secondary filter.

In **Devices → Known devices**, the matching cards show whether each network ID is saved, inferred, conflicting or unavailable. Under **Zigbee network IDs**, enter a coordinator’s four-digit hexadecimal PAN ID to resolve ambiguity, or leave the field blank for inference. Saved IDs are included in profile backups. Inference uses the last 24 hours of matching IEEE observations on the configured channel, independently of the selected counting period. Airtrace never infers ownership from the channel number or network size alone. Streamer mode hides the IDs and keeps the filters available.

To add addresses and friendly names in one pass, use **Match devices from Home Assistant**. Copy the template into **Developer tools → Template** in Home Assistant, then paste the rendered JSON into Airtrace and click **Match devices**. The template covers ZHA, Zigbee2MQTT and Bluetooth devices with entities and supported registry identifiers. This updates names by address and preserves existing network settings, short addresses and unrelated entries. A model-only entry can remain separate because multiple devices can share a model. Repeat the export after changing names or adding devices. Airtrace needs no Home Assistant token or broker access.

1. Manual labels override automatic matches. Select a sender to remove a stale label.
2. For Zigbee, an exact IEEE match takes priority. If a frame only has a short address, Airtrace can reuse an IEEE address heard for the same channel, PAN and short address within the previous 24 hours. **Recent IEEE** marks those matches. Conflicting observations suppress automatic association. The history index refreshes every five minutes and receives live observations between refreshes. Counts still cover only the chosen time period.
3. If a Zigbee import lacks the network ID (PAN), Airtrace can infer a single PAN from observed IEEE addresses in the import on that channel. **Inferred PAN + NWK** identifies a short address match on that network. Airtrace skips short address matches across conflicting PANs. Without PAN evidence a unique short address is marked **Possible match** and excluded from the matched filter. A router can relay traffic for another device. Airtrace counts the immediate transmitter.
4. Bluetooth LE uses exact advertiser addresses. Airtrace can show an advertised name for the same address but never links two addresses by name alone. Private addresses can change. Broadcast names, manual labels and tentative matches are available under **Named** or **With names**.

Radio-derived IEEE addresses and advertised names are visible to dashboard clients. They follow the same retention as the existing counts. Imported names and manual assignments stay local to the current browser and site address. The service does not decrypt traffic, retain packet bodies or send commands to the devices.


### Most active senders

Enable the following section for receive-only frame counting on **all** configured receivers. It applies automatically to new receivers. No broker or coordinator connection is needed. Append new receivers to preserve historical indices.

```toml
[talkers]
rounds = 2
zigbee_dwell_ms = 500
channels = [15, 25]
networks = { ZHA = 15, Zigbee2MQTT = 25 } # optional labels for known networks
```

Each receiver must advertise `phase_msps` of 4 at `/status`. Omit the section to disable frame counting. The configuration determines tuning. Browser channel choices only adjust labels. All receivers start by sweeping. Each has its own worker, retry timer and progress. A failed listener reports an error and skips the rest of its current group. Later groups and the rotating survey still run. Outside whole-sweep mode, a failed I/Q sweep retries locally after six seconds.

Omit `channels` under `[talkers]` for all 16 Zigbee/Thread channels at 500 ms each. An explicit list keeps the original 3000 ms per channel unless you set `zigbee_dwell_ms` (500–3000 ms). Use `channels = []` without network assignments for BLE only. The top-level `dwell_ms` controls spectrum sampling separately.

Each [phase round](#balance-spectrum-and-packet-scans) includes 500 ms on each BLE advertising channel. BLE 39 shares the full Zigbee 26 dwell at 2480 MHz when that channel is enabled. The two-channel example takes 2.5 seconds of listening per round, including BLE. All 16 channels at 500 ms take nine seconds including BLE.

Under Devices, select a channel card or filter by radio type. Compare senders on the same channel. Each reception counts once per receiver, so the same transmission can be counted more than once. The dashboard divides checksum-valid frame counts by the sum of receiver listening times on that channel, including quiet windows. BLE uses total time across the three primary channels. Each row shows how many separate listening windows contained the sender. The 5-minute, 1-hour and 24-hour views follow wall time independently of spectrum playback. Sampling can miss entire transmissions. A high frame rate alone does not establish interference, duty cycle, airtime or battery drain.

- 802.15.4 rows show the PAN and the immediate transmitter's short or extended MAC address. Legacy data, beacon and command frames with usable source fields are supported. Forwarding routers and retries count. A busy router may be carrying other devices' traffic. Another network can use the same channel. Check the PAN before assigning a name.
- BLE rows use the advertiser address from supported LE 1M legacy advertising and scan response packets. Addresses can rotate. Extended advertising, connected data and Classic Bluetooth traffic are outside this decoder.
- For automatic matching, import device data containing addresses. A short address without a verified PAN is marked possible. Refresh the list after devices rejoin. ZHA integration diagnostics typically lack per-device addresses. Check NWK on the device's Zigbee information screen, then select the sender in Airtrace and choose an imported name or enter a label. Manual labels are specific to the observed channel, PAN and sender, or BLE address. Select the sender again to change or remove the label.
- A locally prepared Zigbee device list can include explicit addresses, such as `{"channel":15,"network":{"pan_id":"0x1234"},"devices":[{"name":"Hall sensor","nwk":"0x4567"}]}`. This is optional. Use a prefixed hexadecimal string for short addresses or a decimal number.

The dashboard API exposes decoded radio addresses, advertised names and counts to clients with access to Airtrace. Restrict access to your trusted network. The SQLite store keeps compact per-window summaries, including the latest Zigbee unicast timestamp per source and destination, for up to 24 hours plus the hourly cleanup interval. [Hourly sender totals](#airtime-leaders) keep BLE and Zigbee addresses, available names and identity fields for `retention_days`. No packet contents or phase data are written by the collector. Imported names stay in the browser unless you export a backup. Enabling roaming shares the enrolled address lists over the LAN. GET `/api/talkers?minutes=60` also accepts 5 or 1440 and optional `demo=true`.


### Other ways to add known devices

In Home Assistant go to Settings → Devices & services. Use the integration entry menu to [download diagnostics](https://www.home-assistant.io/integrations/diagnostics/) for ZHA or Bluetooth. Use the matching Import JSON button in Airtrace. Choose integration diagnostics, not a backup or individual device diagnostics. There is no need to send these files to anyone.

- [ZHA](https://github.com/home-assistant/core/blob/dev/homeassistant/components/zha/diagnostics.py) supplies the network channel and typically only manufacturer and model. Multiple devices can have the same label.
- For [Zigbee2MQTT](https://www.zigbee2mqtt.io/information/mqtt_topics_and_message_structure.html), save the retained payload from `zigbee2mqtt/bridge/devices` as JSON. For example, on a host with a configured MQTT client, run `mosquitto_sub -C 1 -W 10 -t zigbee2mqtt/bridge/devices > devices.json`. Import the array and select your network channel. Either Zigbee channel can also be set without importing a file.
- [Bluetooth diagnostics](https://github.com/home-assistant/core/blob/dev/homeassistant/components/bluetooth/diagnostics.py) use the manager's named BLE advertisement history. This is a snapshot. Unnamed records are skipped and repeated names are possible.

Device files and the Home Assistant template update one inventory by radio address within each source. Manual names take priority, followed by names from the Home Assistant template, followed by file imports. New diagnostics can update the model or short address without undoing the registry name. Device records without addresses remain unlinked. A new model-only snapshot replaces previous model-only entries. A different PAN requires clearing that source first. Airtrace saves display labels, models, radio addresses and channel settings locally. Clear removes that source’s imports. Manual labels remain until removed on the sender. Imports are scoped to the site address. Use a trusted connection and browser. Diagnostics can contain sensitive data, so delete the downloaded files when finished. Playback always uses the current inventory and network settings.

For automatic feeds, enable the MQTT configuration below and set `zigbee2mqtt = "zigbee2mqtt"` and/or `espresense = "espresense"` under `[mqtt]`. Adjust the base topics and allow subscriptions to `zigbee2mqtt/bridge/devices`, `zigbee2mqtt/bridge/info` and/or [ESPresense](https://espresense.com/configuration/mqtt/) `espresense/devices/+/+`. The broker’s Zigbee list appears only when no Zigbee2MQTT inventory has been saved locally. ESPresense reports show the last room and RSSI per ID for five minutes. Retained BLE reports are ignored. Broker inventory is held in memory and visible to everyone who can reach Airtrace. MQTT is off by default.

### Wi-Fi activity

**Monitor → Live senders** and **Devices → Most active senders** offer Wi-Fi, Wi-Fi APs and Wi-Fi clients. In Devices, use **Wi-Fi data only** to remove beacon-only rows and rank by data frames per sampled second. Last seen and window counts still cover all observed frames. Select a sender to save a name per role and transmitter MAC in the browser profile. Streamer mode covers Wi-Fi MACs, including their inventory rows. The server still returns addresses to dashboard clients. Keep the app and receiver ports on a trusted network.

In UniFi Network, filter Client Devices to Wi-Fi, include Name and MAC Address and copy the rows. No headers are required. Airtrace recognizes matching MAC suffixes and repeated aliases in multiline selections. Paste into **Devices → Known devices → Match Wi-Fi devices from UniFi**. Review the names for each detected address. You can edit any name or clear it to exclude the row from both import and download. Rows without a complete MAC cannot be imported. Some tables copy just the visible rows. Choose **Download CSV** to save only names and addresses or **Import names** to merge them into Airtrace. This works with an external DHCP server. You can also use the UniFi row to import a CSV or a JSON list of clients (array or a page with a `data` array). For client CSVs use `MAC Address,Name`. Hostname is the fallback. For APs, use a separate `BSSID,Name` CSV with one entry per transmitting address. An AP's management MAC can differ. Client exports may contain wired devices or offline entries. Only matching observed addresses are ranked. Reimport to update names, or clear UniFi to remove its saved entries. Manual labels take precedence. Structured imports also keep connection columns for selected clients. These records are included in the configuration backup.

To name several broadcasts from a single AP, open **Devices → Known devices → Match access points from UniFi Debug Console**. In UniFi Network, select the AP under **UniFi Devices**, open **Settings → Debug**, then run this read-only command on that AP.

```sh
iwconfig 2>/dev/null | grep -B1 'Frequency:2\.4[0-9]* GHz'
```

The filter keeps each 2.4 GHz frequency line and the network name on the preceding line. Enter the physical AP’s name in Airtrace and paste the output, including both lines for each network. Review the channels, SSIDs and BSSIDs. Previously saved addresses start unchecked. Select one to rename it. Save the selected BSSIDs and repeat for the next AP. The browser saves only the AP name and selected broadcast addresses from the paste. Manual labels take precedence. If tracking is active, choose **Wi-Fi networks → Apply changes** to update the tracking inventory.

**Devices → Wi-Fi networks** lists radio addresses by their most recent advertised SSID. The totals include AP data frames and beacons. Radios sharing a name can belong to different groups.

**AP groups** are display filters. Select a Wi-Fi AP in **Monitor → Live senders** or **Devices → Most active senders**, then choose **Create group** or **Edit groups**. Enter a name such as IoT or Phones and select **Add & assign**. Select as many groups as you like. Clear all selections to put the radio in **Ungrouped**. Use **Devices → Wi-Fi networks → Manage AP groups** to create, rename or delete groups.

Choose a group in either sender dropdown. Each client follows its last linked radio by exact BSSID, even when it moves between radios with the same SSID. Grouping never changes the tracking inventory or receiver settings. Memberships save automatically in this browser and travel in JSON backups. Previously checked **My AP** entries become a group called **My Wi-Fi** that you can rename or delete.

Open **Client → last AP** to see the latest recorded pairs, most recent first. The arrow below each linked client in Live senders shows the same last AP. A sampled transmission can be old. Select the sender for its source and timestamp.

For connections on your own network, open **Match Wi-Fi devices from UniFi → Import connections**. Use a UniFi CEF Wi-Fi event export, a JSON client array or a connection CSV with `MAC Address,AP Name,SSID,BSSID,Last Seen`. Provide the client MAC and at least one of SSID, AP name or BSSID. Include an ISO timestamp. Without one the dashboard labels the import time. Only the latest controller record per client is kept in your browser profile. Disconnections are labelled. Reimport to refresh. Records with exact BSSIDs appear inside the AP group. Unmatched AP names are listed separately because the UniFi management MAC may differ from the BSSID. An SSID alone does not identify the serving AP. Streamer mode conceals SSIDs and connection details, while manual labels remain visible. The server still supplies broadcast names to clients.

Select a Wi-Fi AP in **Monitor → Live senders** or **Devices → Most active senders** to see the clients last linked to that exact BSSID, newest first. The timestamp and source identify each observation. Clients that moved or disconnected appear separately. Select **Wi-Fi links** to keep senders with a recorded BSSID match. Periods and live filters apply to activity. The last link can be older than the activity window. A matching SSID, AP name or channel alone never places a client on a radio.

For an inventory with incomplete ownership information, use **Import unverified links** in the UniFi section with a CSV containing `MAC Address,BSSID` and optionally `SSID,Last Seen`. These records are stored in the browser profile, appear under **Wi-Fi links**, and do not enroll devices or overwrite existing managed records. Missing records cannot establish whether a client is connected. Streamer mode hides connection details.

**Automatic discovery** needs no client or AP list. [Update participating receivers to Wi-Fi counter firmware v5 or later](../firmware/README.md#airtrace-wi-fi-counters). Under `[wifi]`, enable `broadcast_names` and `roaming`, add their names to `discover_receivers` and restart Airtrace. The default receiver list is empty. In **Devices → Wi-Fi networks**, select **Start 24/7 tracking** and **Discover new clients**. Existing discovery sessions resume automatically after upgrade.

Each discovery receiver reads the client MAC and serving BSSID from the same 2.4 GHz uplink. This includes nearby networks within range. Use discovery only where authorised. A new BSSID appears on the next sampled uplink, even if the receiver missed the AP beacon. When the client roams, Airtrace shows the previous AP and moves the client to the new AP’s groups. An SSID can stay the same during a roam.

For an unsaved AP, the dashboard looks up the network name in the current sender data. If the beacon is missing, the client can show **SSID unknown** while its BSSID link and roaming still work.

**Saved connections** are optional when discovery is configured. Import up to 512 clients and 64 BSSIDs from UniFi for persistent tracking of those pairs. **Turn off discovery** clears automatic links and leaves saved pair tracking active. Both modes use the same receive-only 400 ms windows. Quiet clients, channel hopping, private addresses and moves to another band can cause missing or stale results.

Discovered stations appear under **Discovered clients**, on AP rows and in **Wi-Fi links**. The managing browser receives up to 512 recent addresses with their most recent and previous radio. Discovery-only links expire after 24 hours without observations. A client heard in ordinary Wi-Fi counters can still appear in hourly sender totals for `retention_days`, without the AP link. The server clears expired entries at startup and hourly, including during receiver outages or when tracking is suspended. Listening windows also clear expired entries. Discovery never adds a station to saved profiles or configuration exports. A sampled transmission is evidence of activity. It cannot establish a current association, device identity or an exact client count.

Start tracking from one tab and wait for the server to confirm before editing the list elsewhere. If confirmation is interrupted, reopen the same dashboard in the same browser. The pending key stays available for a status check or retry. The service continues with all tabs closed and reloads the tracking list on startup. The dashboard reads results every ten seconds when visible. When a refresh fails it hides discovery-only links until it receives a fresh report. Applying inventory changes preserves the server’s discovery setting while `discover_receivers` contains at least one receiver. Changing the saved inventory does not limit automatic discovery. After tracking stops, only **Start 24/7 tracking** can start it again. After changing the inventory or restoring a backup, choose **Apply changes** to replace the server list. Enroll only networks you manage.

The server stores enrolled addresses, the latest SSID per enrolled radio, the latest observation and previous AP per client, sampling counters and a management key in SQLite. It retains this snapshot until stopped. No complete timeline is kept. The existing recorder handles disk I/O independently of radio collection. The service sends the saved tracking inventory only for managed tracking requests. Automatic discovery requests send only a channel. Links are excluded from shared history and live feeds. Device labels remain in the browser. Protect the database and its backups. Deleted data may remain in SQLite free pages, journals and older backups until overwritten or removed.

**Stop tracking** removes the active server record. **Clear connections** also removes the browser's saved links. The managing browser keeps its random key in local storage, separate from dashboard exports. A different browser sees that collection is active but cannot read or replace the tracking list. The key travels with requests to `POST /api/wifi/roaming`, so use a trusted LAN or authenticated HTTPS. Moving the SQLite database to another host carries tracking over. Changing the dashboard origin requires access to the original key or a reset.

**Before downgrading the server to a version earlier than 0.23.0**, back up the SQLite database securely. Older servers expect numeric AP indexes in discovered links and require at least one saved client and one saved AP. In the managing browser, select **Turn off discovery** to clear automatic links. If either saved list is empty, select **Stop tracking** to remove the server tracking record before downgrading.

If you lose the managing browser or need to reset an unreadable tracking record, back up the database privately before resetting it. Install the SQLite command-line tool with `sudo apt install sqlite3` on Debian. Stop the service with `sudo systemctl stop airtrace`, then run `sudo -u airtrace sqlite3 /var/lib/airtrace/airtrace.sqlite3 'DELETE FROM roaming WHERE id=1'` using the configured database path. This deletes only the server tracking record. Run `sudo systemctl start airtrace` and enroll again.

**Suspend tracking** by setting `roaming = false` under `[wifi]` and restarting Airtrace. In the same edit, comment out `discover_receivers` or set it to `[]`. A nonempty list prevents startup while roaming is off. The server keeps the tracking record. The managing browser cannot confirm a stop while tracking is suspended, so it blocks **Clear connections** and removal of the UniFi import.

**Resume tracking** by setting `roaming = true` with `broadcast_names = true`. Restore the previous `discover_receivers` list only if you want discovery to resume too. Restart Airtrace and refresh the managing browser. Collection resumes on startup. To remove the record, select **Stop tracking** before clearing connections or removing the import.

If you resume with `discover_receivers = []`, the server hides discovered clients. Selecting **Apply changes** in that state also clears the saved discovery preference and discovered clients. To use discovery again after that, restore the receiver list, restart Airtrace and select **Discover new clients**.

Enable counters only on receivers reporting `wifi_counts` version 1–6 at `/status`. Use `broadcast_names` with version 2 or later and `roaming` with version 3 or later and broadcast names enabled on every participating receiver. It defaults to false. Receiver names follow the `[[receiver]]` entries. Omit `receivers` to use every board once all have compatible firmware.

```toml
[wifi]
rounds = 2
broadcast_names = true
roaming = true
# discover_receivers = ["Receiver A"]  # v5, for automatic links
channels = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
```

Each enabled receiver spends 400 ms per configured channel in each [Wi-Fi round](#balance-spectrum-and-packet-scans). Select distinct channels 1–13 where supported. With all 13 channels, this adds 5.2 seconds plus switching time per round. 5/6 GHz are outside these radios' range.

- Counts include AP beacons and infrastructure data frames (including null data). AP means a transmitting AP address, so a physical AP may appear several times. Clients may change MACs. Retries are a subset of total frames. Probe requests, control frames, mesh/WDS frames and management traffic other than beacons are excluded.
- Rankings combine observations per role and MAC. The channel shown has the most observations. The rate uses the sum of completed listening time on the channels where that sender was heard, including quiet windows. Overlapping channels and receivers can observe the same transmission. A sample is limited to 80 sender entries. Omitted observations are flagged in the Wi-Fi filter.
- Wi-Fi reports include counters and optionally broadcast SSIDs from beacons. User payloads are excluded. Only an active roaming session adds a temporary AP index for matching clients. The service keeps interval summaries for 24 hours plus the hourly cleanup interval. [Hourly sender totals](#airtime-leaders) keep Wi-Fi transmitter MAC addresses for `retention_days`, without SSIDs or client links. Coverage is intermittent. A quiet device can be missed entirely, and frame rates alone do not measure airtime or throughput.

### Wireless audio

This experimental integration requires a separate wireless-audio transmitter and DK monitor. Their hardware and software are outside this project. The parser and hop table in [audio.rs](../src/audio.rs) are specific to that system. Leave `[audio]` disabled unless you have a compatible monitor. Use `monitor = "127.0.0.1:8766"` when the audio monitor runs on the same host. For a remote monitor, use its IP address and port on a trusted network. The collector reads `GET /status.json` every two seconds. It sends no radio commands. Stale link reports expire after ten seconds. A snapshot is recorded at sweep completion for playback.

**Monitor → Live senders** and **Devices → Most active senders** rank the two roles of the monitored audio link when a local console `log` is configured. Select **Wireless audio** to isolate them. Select a row to open the link details. The two radios share a five-byte ESB pipe address. Airtrace identifies the pair through its configured DK monitor and never assigns a Bluetooth or Zigbee address to either end.

- Monitor keeps the audio pair visible for five minutes after the last counter update. Counts use whole counter intervals in the trailing minute. Each bar records the change at the end of an interval, typically two seconds. The footer separates TX packets, ACKs and sampled SDR frames. Select **Named** or **Wireless audio** to find the link.
- TX counts completed primary packets (`ok` + `fail`) from the transmitter's cumulative `tx seq` statistics. RX counts the acknowledgements confirmed by TX (`ok`). Lost acknowledgements, repeated attempts and late repair packets mean these totals cannot measure all transmissions or airtime.
- Airtrace keeps detailed audio intervals for 24 hours plus hourly cleanup. [Hourly sender totals](#airtime-leaders) follow sweep retention. The 5-minute, hour and day views use whole intervals within the period. Rates divide by tracked time. Last seen uses the latest interval with activity for that role. A reset, a gap over eight seconds or a service restart starts a new baseline. The display marks stale telemetry after ten seconds. No counts are backfilled from earlier rate snapshots.
- The HTTP monitor alone provides rounded live rates and link status. The ranking requires cumulative counters.

To display the adaptive hop map, set `log` to a readable copy of the transmitter console log. Airtrace reads the last 8 KiB and checks the channel count and file freshness. For the packaged service, expose a read-only copy outside home directories, for example at `/run/airtrace-dk.log`. Omit `log` when the file is unavailable.

### Interpreting candidates

Each receiver is evaluated separately using its own measurements within the last 60 completed sweeps across the installation. The detector measures 64 µs windows within each dwell and retains its strongest complete burst with a peak at least 13 dB above the dwell median and duration of at least 128 µs. A protocol candidate requires three or more sweeps at two or more frequency offsets and more than twice as many sweep hits as nearby control bands.

- Longer bursts (640–4480 µs) near 802.15.4 centres can suggest Zigbee or Thread. They cannot distinguish the two.
- Short bursts (128–576 µs) concentrated on both Bluetooth LE advertising channels 37 and 38 suggest BLE. Channels shows energy across all 40 BLE channels. Classic Bluetooth is not decoded.
- The shared 2480 MHz centre and observations within 1 MHz of the recorded audio hops stay unclassified. The map can change during the sweep. Overlap signals a possible conflict, never proof that the audio link transmitted at that moment.
- Unknown includes unresolved bursts and spectral peaks above the event threshold. Each entry covers one receiver and a 200 kHz tuning step, including energy that may be Wi-Fi. Counts describe observations, not unique devices. A wide signal may span many steps.

Sparse sampling, Wi-Fi traffic, changing gain and other transmitters can cause false positives or hide real devices. Verify a suspected source by switching it off and comparing several sweeps.


## Home Assistant and MQTT

Use a broker on a trusted network. The built-in client uses plain MQTT over TCP. Keep it local or tunnel it. Enable Home Assistant MQTT discovery with the default homeassistant prefix, then uncomment the mqtt section of the installed configuration. Set host, port and a unique id. For password authentication put the password in the configured file, mode 0640 owned by root:airtrace. Omit both username and password_file for a broker without authentication. Restart the service.

Airtrace publishes retained discovery for peak level, peak frequency, busy percentage and an interference binary sensor per receiver. With the example id, topics are airtrace/0/state and airtrace/1/state for JSON readings, airtrace/status and airtrace/0/availability for service and receiver availability, and airtrace/event for non-retained alerts. Indexes start at zero. The alert clears on a sweep with no new candidate. Retained availability uses a broker last will. The broker needs publish permission for the configured id prefix and the relevant Home Assistant discovery topics. See [Home Assistant MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery).

## Read-only API endpoints

GET /api/status provides configuration without passwords, receiver progress, errors and available times. GET /api/frames returns up to 120 chronological sweeps. Each live record contains one completed receiver row and nulls for others. The optional `demo=true` API fixtures contain multiple rows. These fixtures are independent of the browser simulation. The recorder serializes writes with a bounded 256-item queue. A full queue logs and drops recordings to keep radios running. Add before or after in Unix milliseconds for backward or forward playback. GET /api/events returns candidates for up to 120 event timestamps, newest first. Each endpoint supports demo=true. Bin i is centred on 2400 + (i + 0.5) × 0.05 MHz. Missing receivers have a null row. The app stores spectral summaries, never raw I/Q or packet payloads.

GET /api/devices returns current wireless-audio telemetry and the enabled broker inventories. GET /api/activity accepts before in Unix milliseconds and returns signal candidates, timestamps and timing coverage. Both accept demo=true. Browser imports stay local except for the optional server-side roaming inventory.

GET `/api/airtime?days=7` accepts whole days from 1 through `retention_days`. The response contains `start`, `now` and `step` in milliseconds, the number of intervals (`size`), per-radio channel `coverage` in milliseconds, and `senders`. Each sender includes a frame count, sampled milliseconds (`ms`), last observation and total airtime (`us`, null for counts-only radios). The sparse `series` maps zero-based interval numbers to pairs of frame count and observed microseconds. With `broadcast_names` enabled, Wi-Fi AP rows include `ssid` when a recent broadcast name is available under the [Airtime visibility rules](#airtime-leaders). Wi-Fi senders include `timed` frame count, `timed_channel` and `timed_ms`. Wi-Fi coverage has a separate `timed_ms` array for timing-enabled windows. `wifi_dropped` totals dropped frames and `wifi_timing_errors` counts rejected sender timing records since this upgrade. Interval i begins at `origin + i × step`, clipped to the reporting window. For each radio (each channel for 802.15.4), `senders` includes the union of the top `limit` by airtime and by frame count. The `others` array reports the remaining sender count, totals, sampling range (`min_ms`, `max_ms`) and interval series per group. The `networks` field contains configured Zigbee channel mappings when packet listening is enabled. Wi-Fi separates omitted senders with and without timing into distinct groups and includes `timed`, `min_timed_ms` and `max_timed_ms`. Combine both arrays for overall totals, skipping null durations when ranking airtime. The simulator generates this report locally.
