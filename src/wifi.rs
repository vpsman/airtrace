//! Receive-only per-transmitter summaries. No frame bodies or peer lists.
pub mod roaming;
use super::*;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpStream,
};

const DWELL_MS: u16 = 400;
pub const RETENTION_MS: u64 = 86_400_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub channels: Vec<u8>,
    #[serde(default = "one_round")]
    pub rounds: usize,
    #[serde(default)]
    pub receivers: Vec<String>,
    #[serde(default)]
    pub broadcast_names: bool,
    #[serde(default)]
    pub roaming: bool,
    #[serde(default)]
    pub discover_receivers: Vec<String>,
}
impl Settings {
    pub fn validate(&self, cfg: &Config) -> Result<()> {
        ensure!((1..=4).contains(&self.rounds), "wifi.rounds must be 1..4");
        ensure!(
            !self.roaming || self.broadcast_names,
            "Roaming needs broadcast_names"
        );
        ensure!(
            !self.channels.is_empty()
                && self
                    .channels
                    .iter()
                    .enumerate()
                    .all(|(i, ch)| (1..=13).contains(ch) && !self.channels[..i].contains(ch)),
            "Choose distinct Wi-Fi channels 1–13"
        );
        ensure!(
            self.receivers
                .iter()
                .all(|name| cfg.receiver.iter().any(|r| &r.name == name)),
            "Unknown Wi-Fi receiver"
        );
        ensure!(
            self.discover_receivers.is_empty()
                || (self.roaming
                    && self.discover_receivers.iter().all(|name| cfg
                        .receiver
                        .iter()
                        .any(|r| &r.name == name && self.enabled(r)))),
            "Discovery needs a roaming-enabled receiver"
        );
        Ok(())
    }
    pub fn enabled(&self, r: &Receiver) -> bool {
        self.receivers.is_empty() || self.receivers.contains(&r.name)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Window {
    pub at: u64,
    #[serde(skip)]
    steady_at: u64,
    pub rx: usize,
    pub ch: u8,
    ms: u16,
    dropped: u16,
    #[serde(skip)]
    timing: bool,
    #[serde(skip)]
    timing_errors: u16,
    rows: Vec<Entry>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    id: String,
    ap: bool,
    data: u16,
    beacons: u16,
    retries: u16,
    offset: u16,
    // Persist timing only in the hourly totals.
    #[serde(skip)]
    timed: u16,
    #[serde(skip)]
    us: u32,
    // None means there was no usable beacon. Empty means explicitly hidden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssid: Option<String>,
    #[serde(skip)]
    bssid: Option<String>,
}

impl Window {
    // Dropping a channel from the plan must not bring an old SSID back.
    // Retain only hidden markers from that channel for name resolution.
    fn report_rows(&self, selected: bool) -> impl Iterator<Item = &Entry> {
        self.rows
            .iter()
            .filter(move |r| selected || r.ssid.as_deref() == Some(""))
    }

    pub fn record_history(&self, db: &rusqlite::Connection) -> Result<()> {
        let sample = airtime::Sample::wifi(
            db,
            self.at,
            self.ch,
            self.ms,
            self.timing,
            self.dropped,
            self.timing_errors,
        )?;
        for row in &self.rows {
            sample.add(
                if row.ap { "ap" } else { "client" },
                &row.id,
                u64::from(row.data) + u64::from(row.beacons),
                row.us.into(),
                self.at + u64::from(row.offset),
                Some(&row.timed.to_string()),
            )?;
        }
        Ok(())
    }
}

fn mac(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}
// v6 echoes the timing bit in the channel field. Keep each inventory
// mode's marker and validation, including for batched replies.
fn wire_channel(ch: u8, timing: bool) -> u8 {
    if timing {
        ch | 0x80
    } else {
        ch
    }
}
fn word(b: &[u8], i: usize) -> u16 {
    u16::from_be_bytes([b[i], b[i + 1]])
}
#[cfg(test)]
fn decode(s: &mut impl Read, rx: usize, ch: u8) -> Result<Window> {
    decode_report(s, rx, ch, None, false, false)
}
fn decode_report(
    s: &mut impl Read,
    rx: usize,
    ch: u8,
    scope: Option<&roaming::Scope>,
    discover: bool,
    timing: bool,
) -> Result<Window> {
    let mut buf = [0; 1440];
    s.read_exact(&mut buf[..12])?;
    ensure!(&buf[..4] == b"RTL0", "Invalid receiver");
    for n in 0..=32 {
        s.read_exact(&mut buf[..12])?;
        if matches!(
            &buf[..8],
            b"AT-WIFI1" | b"AT-WIFI2" | b"AT-WIFI3" | b"AT-WIFI4" | b"AT-WIFI5"
        ) {
            break;
        }
        if discover {
            ensure!(
                n < 32,
                "Automatic discovery requires Wi-Fi counter firmware v5"
            );
        } else {
            ensure!(n < 32, "Receiver requires Wi-Fi counter firmware");
        }
        s.read_exact(&mut buf[12..])?;
    }
    s.read_exact(&mut buf[12..16])?;
    ensure!(
        match (&buf[..8], scope.is_some(), discover) {
            (b"AT-WIFI5", true, true) => scope.is_some_and(|s| s.discovery_enabled()),
            (b"AT-WIFI3", true, false) | (b"AT-WIFI1" | b"AT-WIFI2", false, false) => true,
            _ => false,
        },
        "Unexpected inventory report"
    );
    let names = &buf[..8] != b"AT-WIFI1";
    let ms = word(&buf, 10);
    let count = word(&buf, 12);
    ensure!(
        word(&buf, 8) == u16::from(wire_channel(ch, timing)) && ms == DWELL_MS && count <= 80,
        "Invalid Wi-Fi report"
    );
    let clock = live::Clock::read();
    let mut w = Window {
        at: clock.wall.saturating_sub(ms.into()),
        steady_at: clock.steady.saturating_sub(ms.into()),
        rx,
        ch,
        ms,
        dropped: word(&buf, 14),
        timing,
        timing_errors: 0,
        rows: Vec::new(),
    };
    for _ in 0..count {
        s.read_exact(&mut buf[..16])?;
        let (data, beacons, retries, offset) = (
            word(&buf, 8),
            word(&buf, 10),
            word(&buf, 12),
            word(&buf, 14),
        );
        let frames = data as u32 + beacons as u32;
        ensure!(
            matches!(buf[6], 1 | 2)
                && buf[0] & 1 == 0
                && offset < ms
                && frames > 0
                && retries as u32 <= frames
                && (buf[6] == 1 || beacons == 0),
            "Invalid Wi-Fi counters"
        );
        let (timed, us) = if timing {
            s.read_exact(&mut buf[16..22])?;
            let timed = word(&buf, 16);
            let us = u32::from_be_bytes(buf[18..22].try_into().unwrap());
            // The timing record is fixed-width. Discard an impossible
            // estimate locally, preserving valid counts and subsequent rows.
            if u32::from(timed) <= frames
                && (u32::from(timed)..=u32::from(timed) * 33_000).contains(&us)
                && us <= 500_000
            {
                (timed, us)
            } else {
                w.timing_errors += 1;
                (0, 0)
            }
        } else {
            (0, 0)
        };
        let id = mac(&buf[..6]);
        let mut bssid = None;
        let ssid = match buf[7] {
            6 if buf[6] == 2 && discover => {
                let mut address = [0; 6];
                s.read_exact(&mut address)?;
                ensure!(
                    address[0] & 1 == 0
                        && address != [0; 6]
                        && address != buf[..6]
                        && buf[..6] != [0; 6],
                    "Invalid observed BSSID"
                );
                bssid = Some(mac(&address));
                None
            }
            slot @ 1..=64 if buf[6] == 2 && !discover => {
                bssid = Some(
                    scope
                        .and_then(|s| s.managed_ap(&id, slot))
                        .context("Invalid Wi-Fi inventory slot")?
                        .clone(),
                );
                None
            }
            0 => None,
            255 if names && beacons > 0 => Some(String::new()),
            len @ 1..=32 if names && beacons > 0 => {
                let mut bytes = [0; 32];
                let name = &mut bytes[..len as usize];
                s.read_exact(name)?;
                std::str::from_utf8(name)
                    .ok()
                    .filter(|v| {
                        !v.trim().is_empty() && !v.chars().any(|c| {
                            c.is_control()
                                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                        })
                    })
                    .map(str::to_owned)
            }
            _ => anyhow::bail!("Invalid Wi-Fi name metadata"),
        };
        w.rows.push(Entry {
            ssid,
            bssid,
            id,
            ap: buf[6] == 1,
            data,
            beacons,
            retries,
            offset,
            timed,
            us,
        });
    }
    Ok(w)
}
fn connect(addr: SocketAddr) -> Result<TcpStream> {
    let timeout = Duration::from_secs(2);
    let s = TcpStream::connect_timeout(&addr, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    s.set_nodelay(true)?;
    Ok(s)
}
pub fn collect(a: &App, i: usize, tx: &Recorder) {
    let r = &a.cfg.receiver[i];
    let Some(cfg) = a.cfg.wifi.as_ref().filter(|c| c.enabled(r)) else {
        return;
    };
    let result = collect_channels(a, i, tx, cfg, &cfg.channels);
    a.radios[i].lock().unwrap().wifi_error = result.err().map(|e| e.to_string());
}
pub fn collect_channels(
    a: &App,
    i: usize,
    tx: &Recorder,
    cfg: &Settings,
    channels: &[u8],
) -> Result<()> {
    let r = &a.cfg.receiver[i];
    let state = &a.radios[i];
    let mut stream = None;
    for (index, &ch) in channels.iter().enumerate() {
        let first = r.wifi_batch && index == 0 && channels.len() > 1;
        state.lock().unwrap().tuning = Some(2407 + 5 * ch as u16);
        let sample = |s: &mut TcpStream, prefix: bool| -> Result<_> {
            // Tracking may have stopped or changed while a failed batch was in flight.
            let scope = roaming::current(a);
            let discover = cfg.discover_receivers.contains(&r.name)
                && scope.as_ref().is_some_and(|s| s.discovery_enabled());
            let scope = scope.filter(|s| discover || s.has_pairs());
            let mut request = Vec::new();
            if prefix {
                request.extend([0xe8, 0, 0, 0, channels.len() as u8]);
            }
            let channel = wire_channel(ch, r.wifi_airtime);
            if let Some(scope) = &scope {
                scope.send(&mut request, channel, discover)?;
            } else {
                request.extend([
                    if cfg.broadcast_names { 0xe3 } else { 0xe2 },
                    0,
                    0,
                    0,
                    channel,
                ]);
            }
            s.write_all(&request)?;
            let mut w = decode_report(s, i, ch, scope.as_deref(), discover, r.wifi_airtime)?;
            let links = scope.and_then(|scope| roaming::record(a, scope, &mut w));
            Ok((w, links))
        };
        let result = (|| {
            if first || stream.is_some() {
                // Send the prefix and request in one write. On a reset, even
                // during the first dwell, retry only the unfinished channel.
                let mut s = match stream.take() {
                    Some(s) => s,
                    None => connect(r.address)?,
                };
                if let Ok(w) = sample(&mut s, first) {
                    stream = Some(s);
                    return Ok(w);
                }
            }
            // Older firmware closes after one report. Finish this group with
            // ordinary single requests, without a sequence prefix.
            sample(&mut connect(r.address)?, false)
        })();
        state.lock().unwrap().finish_window(result.is_ok());
        let (w, links) = result.map_err(|e| {
            // Older firmware closes after the header. Unread inventory bytes
            // can turn that close into a reset instead of an orderly EOF.
            use std::io::ErrorKind::{ConnectionReset, UnexpectedEof};
            let possible_mismatch = e
                .downcast_ref::<std::io::Error>()
                .is_none_or(|err| matches!(err.kind(), UnexpectedEof | ConnectionReset));
            let hint = if r.wifi_airtime && possible_mismatch {
                " · check for Wi-Fi counter firmware v6 when using wifi_airtime"
            } else {
                ""
            };
            anyhow::anyhow!("Wi-Fi ch {ch} · {e}{hint}")
        })?;
        let mut sample = w.clone();
        sample.at = w.steady_at;
        let mut live = a.live.lock().unwrap();
        while live.wifi.len() >= 6 * 512
            || live
                .wifi
                .front()
                .is_some_and(|x| x.at + u64::from(x.ms) + live::TRACE_MS <= sample.at)
        {
            // Capacity eviction can precede normal expiry.
            let removed = live.wifi.pop_front().unwrap();
            live.wifi_cutoff = live.wifi_cutoff.max(removed.at + 1);
        }
        live.wifi.push_back(Arc::new(sample));
        drop(live);
        submit(tx, Recording::Wifi(w, links));
    }
    Ok(())
}

// A report contains the last frame offset, not the beacon time. Rank a
// hidden window at its last millisecond and a public one at its start.
// This also makes a hidden observation win a one-millisecond overlap.
#[derive(Default)]
struct Broadcast {
    latest: Option<(u64, String)>,
}

impl Broadcast {
    fn observe(&mut self, w: &Window, r: &Entry) {
        let Some(name) = &r.ssid else { return };
        if !r.ap || r.beacons == 0 {
            return;
        }
        let at = if name.is_empty() {
            w.at.saturating_add(u64::from(w.ms.saturating_sub(1)))
        } else {
            w.at
        };
        if self
            .latest
            .as_ref()
            .is_none_or(|(seen, old)| at > *seen || (at == *seen && name < old))
        {
            self.latest = Some((at, name.clone()));
        }
    }

    fn visible_since(self, from: u64) -> Option<String> {
        self.latest
            .and_then(|(at, name)| (at >= from || name.is_empty()).then_some(name))
    }
}

// The last window discarded by cleanup can still overlap the first
// 399 ms retained. Only trust public names beyond that uncertain edge.
fn safe_start(cutoff: u64) -> u64 {
    if cutoff == 0 {
        0
    } else {
        cutoff.saturating_add(u64::from(DWELL_MS - 1))
    }
}

// Resolve only the APs in this report. Keep SSIDs in short-lived Wi-Fi
// windows, never in the hourly history. A hidden beacon supersedes a name.
pub fn broadcast_names<'a>(
    db: &rusqlite::Connection,
    cfg: &Settings,
    start: u64,
    now: u64,
    aps: impl Iterator<Item = &'a str>,
) -> Result<BTreeMap<&'a str, String>> {
    let mut latest: BTreeMap<_, _> = aps.map(|id| (id, Broadcast::default())).collect();
    if !cfg.broadcast_names || latest.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut stmt = db
        .prepare("SELECT data FROM wifi WHERE t BETWEEN ? AND ? AND instr(data, '\"ssid\"') > 0")?;
    // Include hidden windows crossing the report boundary. A public
    // name from before the report cannot pass the visibility check.
    let retained = now.saturating_sub(RETENTION_MS);
    let from = start.max(safe_start(retained));
    let mut rows = stmt.query([from.saturating_sub(u64::from(DWELL_MS - 1)), now])?;
    while let Some(row) = rows.next()? {
        let w: Window = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        for r in w.report_rows(cfg.channels.contains(&w.ch)) {
            if let Some(name) = latest.get_mut(r.id.as_str()) {
                name.observe(&w, r);
            }
        }
    }
    Ok(latest
        .into_iter()
        .filter_map(|(id, name)| {
            name.visible_since(from)
                .filter(|s| !s.is_empty())
                .map(|s| (id, s))
        })
        .collect())
}

#[derive(Default)]
struct Totals {
    data: u64,
    beacons: u64,
    retries: u64,
    windows: u64,
    last: u64,
    name: Broadcast,
    channels: BTreeMap<u8, u64>,
    recent_channels: BTreeMap<u8, u64>,
    history: BTreeMap<u64, u64>,
    prior: BTreeMap<u64, u64>,
}
pub enum Period<'a> {
    Live(u64, u64), // Earliest retained window and requested activity duration in ms.
    History(u64, &'a Settings), // Start of the requested interval and current plan.
}

pub fn summarize<'a>(
    windows: impl Iterator<Item = &'a Window>,
    clock: impl Into<live::Clock>,
    period: Period<'_>,
    out: &mut Vec<Value>,
) -> Value {
    let clock = clock.into();
    let t = clock.steady;
    let (plan, from, activity_ms) = match period {
        Period::Live(cutoff, activity_ms) => (
            None,
            safe_start(cutoff.max(t.saturating_sub(live::SENDER_MS - 1))),
            activity_ms,
        ),
        Period::History(start, cfg) => (
            Some(cfg),
            safe_start(start.max(t.saturating_sub(RETENTION_MS))),
            0,
        ),
    };
    let live = plan.is_none();
    let monitor = activity_ms == live::SENDER_MS;
    let names = plan.is_none_or(|cfg| cfg.broadcast_names);
    let mut coverage = BTreeMap::<u8, u64>::new();
    let mut dropped = 0u64;
    let mut totals = BTreeMap::<(bool, &str), Totals>::new();
    for w in windows {
        let selected = plan.is_none_or(|cfg| cfg.channels.contains(&w.ch));
        let active = !live || t.saturating_sub(w.at) < activity_ms;
        // Monitor assigns a row to its last frame. At the left edge only
        // the overlapping part of the dwell counts toward channel coverage.
        let mut covered = u64::from(w.ms);
        if monitor {
            let first = t.saturating_sub(live::SENDER_MS - 1);
            covered = covered.saturating_sub(first.saturating_sub(w.at));
        }
        if selected && (active || monitor) && covered > 0 {
            *coverage.entry(w.ch).or_default() += covered;
            dropped += w.dropped as u64;
        }
        for r in w.report_rows(selected) {
            let last = w.at + r.offset as u64;
            if live && last > t {
                continue;
            }
            let age = t.saturating_sub(last);
            if live && age >= live::SENDER_MS {
                if monitor && age < live::TRACE_MS {
                    // Never use an earlier window for the name, channel or count.
                    let v = totals.entry((r.ap, &r.id)).or_default();
                    *v.prior
                        .entry(live::activity_bucket(t, last, activity_ms))
                        .or_default() += r.data as u64 + r.beacons as u64;
                }
                continue;
            }
            let v = totals.entry((r.ap, &r.id)).or_default();
            if names {
                v.name.observe(w, r);
            }
            if !selected {
                continue;
            }
            v.last = v.last.max(last);
            let count = r.data as u64 + r.beacons as u64;
            *v.channels.entry(w.ch).or_default() += count;
            if live && t.saturating_sub(if monitor { last } else { w.at }) < live::ACTIVITY_MS {
                *v.recent_channels.entry(w.ch).or_default() += count;
            }
            if !active && !monitor {
                continue;
            }
            v.data += r.data as u64;
            v.beacons += r.beacons as u64;
            v.retries += r.retries as u64;
            v.windows += 1;
            if live {
                *v.history
                    .entry(live::activity_bucket(t, last, activity_ms))
                    .or_default() += count;
            }
        }
    }
    for ((ap, id), v) in totals {
        // Only use older observations to pick a channel when the minute is quiet.
        let channels = if v.recent_channels.is_empty() {
            &v.channels
        } else {
            &v.recent_channels
        };
        let Some((&ch, _)) = channels.iter().max_by_key(|(_, n)| *n) else {
            continue; // Only hidden markers from disabled channels.
        };
        // One identity across tunings. Include quiet windows on every channel
        // where this transmitter was actually heard.
        let counted = if live && !monitor {
            &v.recent_channels
        } else {
            &v.channels
        };
        let ms: u64 = counted.keys().map(|k| coverage[k]).sum();
        let mut row = json!({"id":id,"wifi":if ap{"ap"}else{"client"},"channel":ch,"mhz":2407+5*ch as u16,
            "ssid":v.name.visible_since(from),
            "ms":ms,"count":v.data+v.beacons,"data":v.data,"beacons":v.beacons,"retries":v.retries,
            "windows":v.windows,"last":clock.wall_at(v.last),"history":v.history.into_iter().collect::<Vec<_>>()});
        if !v.prior.is_empty() {
            row["prior"] = json!(v.prior.into_iter().collect::<Vec<_>>());
        }
        out.push(row);
    }
    json!({"coverage":coverage,"dropped":dropped})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejected_reports_never_add_partial_counts() {
        let mut input = b"RTL0........AT-WIFI1".to_vec();
        input.extend_from_slice(&[0, 1, 1, 144, 0, 1, 0, 0]);
        assert!(decode(&mut input.as_slice(), 0, 1).is_err());
        input.extend_from_slice(&[2, 0, 0, 0, 0, 1, 2, 0, 0, 2, 0, 1, 0, 0, 0, 33]);
        assert!(decode(&mut input.as_slice(), 0, 1).is_err()); // Client beacon.
        input[34] = 1;
        assert!(decode(&mut input.as_slice(), 0, 6).is_err()); // Wrong channel.
        let w = decode(&mut input.as_slice(), 0, 1).unwrap();
        assert_eq!(w.rows.len(), 1);
        assert_eq!(w.rows[0].data, 2);
    }
    #[test]
    fn timing_requires_a_matching_flag_and_preserves_counts_on_bad_estimates() {
        let mut input = b"RTL0........AT-WIFI2".to_vec();
        input.extend([0, 0x86, 1, 144, 0, 1, 0, 0]);
        input.extend([2, 0, 0, 0, 0, 1, 1, 4, 0, 2, 0, 1, 0, 0, 0, 33]);
        let report = |n: u16, us: u32| {
            let mut bytes = input.clone();
            bytes.extend(n.to_be_bytes());
            bytes.extend(us.to_be_bytes());
            bytes.extend(b"Test");
            bytes
        };
        let timed = |b: &[u8]| decode_report(&mut &b[..], 0, 6, None, false, true);
        let mut valid = report(2, 2000);
        let w = timed(&valid).unwrap();
        assert!(w.timing);
        assert_eq!((w.rows[0].timed, w.rows[0].us), (2, 2000));
        assert_eq!(w.rows[0].ssid.as_deref(), Some("Test"));
        assert!(timed(&report(0, 0)).is_ok());
        for (n, us) in [(4, 100), (1, 0), (0, 99), (1, 40000)] {
            let mut mixed = report(n, us);
            mixed[25] = 2;
            mixed.extend_from_slice(&valid[28..]);
            mixed[55] = 2;
            let w = timed(&mixed).unwrap();
            assert_eq!(w.timing_errors, 1);
            assert_eq!((w.rows[0].timed, w.rows[0].us), (0, 0));
            assert_eq!((w.rows[0].data, w.rows[0].beacons), (2, 1));
            assert_eq!((w.rows[1].timed, w.rows[1].us), (2, 2000));
        }
        assert!(timed(&valid[..49]).is_err());
        assert!(decode(&mut valid.as_slice(), 0, 6).is_err());
        valid[21] = 6;
        assert!(timed(&valid).is_err());
    }

    #[test]
    fn broadcast_hidden_missing_and_invalid_names() {
        let report = |role, beacons, len, tail: &[u8]| {
            let mut b = b"RTL0........AT-WIFI2".to_vec();
            b.extend_from_slice(&[
                0, 6, 1, 144, 0, 1, 0, 0, 2, 0, 0, 0, 0, 1, role, len, 0, 2, 0, beacons, 0, 0, 0,
                12,
            ]);
            b.extend_from_slice(tail);
            decode(&mut b.as_slice(), 0, 6)
        };
        let mut w = report(1, 1, 4, b"Test").unwrap();
        assert_eq!(w.rows[0].ssid.as_deref(), Some("Test"));
        assert!(report(1, 1, 4, b"Te").is_err());
        assert!(report(1, 1, 33, &[0; 33]).is_err());
        assert!(report(2, 0, 2, b"AP").is_err());
        assert_eq!(report(1, 1, 1, &[0xff]).unwrap().rows[0].ssid, None);
        assert_eq!(report(1, 1, 1, b"\n").unwrap().rows[0].ssid, None);
        let mut hidden = report(1, 1, 255, b"").unwrap();
        let mut missing = report(1, 0, 0, b"").unwrap();
        w.at = 1;
        w.rows[0].offset = 390; // Later data does not make the named beacon newer.
        hidden.at = 2;
        hidden.rx = 1;
        missing.at = 3;
        let mut out = vec![];
        summarize(
            [&missing, &hidden, &w].into_iter(),
            500,
            Period::Live(0, live::ACTIVITY_MS),
            &mut out,
        );
        assert_eq!(out[0]["ssid"], "");
        assert_eq!(out[0]["count"], 8);
        // A recently evicted hidden window might still overlap this report.
        w.at = 400;
        let cfg = toml::from_str("channels=[6]\nbroadcast_names=true").unwrap();
        for period in [Period::Live(2, live::ACTIVITY_MS), Period::History(2, &cfg)] {
            out.clear();
            summarize([&w].into_iter(), 900, period, &mut out);
            assert!(out[0]["ssid"].is_null());
            assert_eq!(out[0]["count"], 3);
        }
        out.clear();
        summarize(
            [&w].into_iter(),
            900,
            Period::Live(1, live::ACTIVITY_MS),
            &mut out,
        );
        assert_eq!(out[0]["ssid"], "Test");
        // A 24-hour Devices request can wait for cleanup before reading Wi-Fi.
        // A hidden window at 100 could have overlapped the remaining name.
        w.at = 450;
        out.clear();
        summarize(
            [&w].into_iter(),
            RETENTION_MS + 250,
            Period::History(0, &cfg),
            &mut out,
        );
        assert!(out[0]["ssid"].is_null());
        assert_eq!(out[0]["count"], 3);
        let old = serde_json::to_string(&missing).unwrap();
        assert!(!old.contains("ssid"));
        assert!(serde_json::from_str::<Window>(&old).is_ok());
    }

    #[test]
    fn changing_channels_keeps_hidden_markers_but_excludes_disabled_activity() {
        let window = |at: u64, ch: u8, ssid: &str| -> Window {
            serde_json::from_value(json!({
                "at":at, "rx":0, "ch":ch, "ms":400, "dropped":2,
                "rows":[{"id":"02:00:00:00:00:01","ap":true,"data":0,
                    "beacons":1,"retries":0,"offset":10,"ssid":ssid}]
            }))
            .unwrap()
        };
        let public = window(1000, 1, "Public");
        let hidden = window(2000, 6, "");
        let other = window(3000, 6, "Off plan");
        let mut cfg: Settings = toml::from_str("channels=[1]\nbroadcast_names=true").unwrap();
        let mut out = vec![];
        let coverage = summarize(
            [&other, &hidden, &public].into_iter(),
            4000,
            Period::History(0, &cfg),
            &mut out,
        );
        assert_eq!(coverage, json!({"coverage":{"1":400},"dropped":2}));
        assert_eq!(out[0]["ssid"], "");
        assert_eq!(out[0]["count"], 1);
        assert_eq!(out[0]["last"], 1010);
        out.clear();
        summarize(
            [&hidden].into_iter(),
            4000,
            Period::History(0, &cfg),
            &mut out,
        );
        assert!(out.is_empty());
        cfg.broadcast_names = false;
        summarize(
            [&public].into_iter(),
            4000,
            Period::History(0, &cfg),
            &mut out,
        );
        assert!(out[0]["ssid"].is_null());
        assert_eq!(out[0]["count"], 1);
    }

    #[test]
    fn roles_are_separate_and_quiet_windows_count() {
        let mut w = Window {
            at: 1000,
            steady_at: 1000,
            rx: 0,
            ch: 1,
            ms: 400,
            dropped: 2,
            timing: false,
            timing_errors: 0,
            rows: vec![],
        };
        let quiet = w.clone();
        for ap in [true, false] {
            w.rows.push(Entry {
                id: "02:00:00:00:00:01".into(),
                ap,
                data: 3,
                beacons: if ap { 4 } else { 0 },
                retries: 1,
                offset: 300,
                us: 0,
                timed: 0,
                ssid: None,
                bssid: None,
            });
        }
        let mut b = w.clone();
        b.rx = 1;
        b.ch = 6;
        let mut out = Vec::new();
        let summary = summarize(
            [&w, &b, &quiet].into_iter(),
            2200,
            Period::Live(0, live::ACTIVITY_MS),
            &mut out,
        );
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["wifi"], "client");
        assert_eq!(out[0]["count"], 6);
        assert_eq!(out[1]["count"], 14);
        assert_eq!(out[1]["ms"], 1200);
        assert_eq!(out[1]["history"], json!([[0, 14]]));
        assert_eq!(summary["dropped"], 6);

        // Even across a wall-clock correction, a frame cannot appear
        // before its capture time on the live timeline.
        out.clear();
        for steady in [1299, 1300] {
            summarize(
                [&w].into_iter(),
                live::Clock {
                    wall: 51_300,
                    steady,
                },
                Period::Live(0, live::SENDER_MS),
                &mut out,
            );
            if steady == 1299 {
                assert!(out.is_empty());
            } else {
                assert_eq!(out[1]["history"], json!([[0, 7]]));
                assert_eq!(out[1]["last"], 51_300);
            }
        }

        out.clear();
        summarize(
            [&w].into_iter(),
            300_999,
            Period::Live(0, live::SENDER_MS),
            &mut out,
        );
        assert_eq!(out[1]["count"], 7);
        assert_eq!(out[1]["history"], json!([[299, 7]]));
        assert_eq!(out[1]["ms"], 400);
        // The dwell straddles the cutoff. Its last frame is still in view.
        out.clear();
        summarize(
            [&w].into_iter(),
            301_299,
            Period::Live(0, live::SENDER_MS),
            &mut out,
        );
        assert_eq!(out[1]["count"], 7);
        assert_eq!(out[1]["history"], json!([[300, 7]]));
        assert_eq!(out[1]["ms"], 100);
        out.clear();
        let summary = summarize(
            [&w].into_iter(),
            301_299,
            Period::Live(0, live::ACTIVITY_MS),
            &mut out,
        );
        assert_eq!(out.len(), 2);
        assert_eq!(summary, json!({"coverage":{}, "dropped":0}));
        for row in &out {
            assert_eq!(row["last"], 1300);
            assert_eq!(row["channel"], 1);
            assert_eq!(row["count"], 0);
            assert_eq!(row["ms"], 0);
            assert_eq!(row["history"], json!([]));
        }
        out.clear();
        summarize(
            [&w].into_iter(),
            301_300,
            Period::Live(0, live::ACTIVITY_MS),
            &mut out,
        );
        assert!(out.is_empty());
        summarize(
            [&w].into_iter(),
            301_300,
            Period::Live(0, live::SENDER_MS),
            &mut out,
        );
        assert!(out.is_empty());
        b.at = 301_000;
        summarize(
            [&w, &b].into_iter(),
            301_300,
            Period::Live(0, live::SENDER_MS),
            &mut out,
        );
        assert_eq!(out[1]["prior"], json!([[300, 7]]));
        assert_eq!(out[1]["count"], 7);
        assert_eq!(out[1]["channel"], 6);
        out.clear();
        let cfg = toml::from_str("channels=[1]").unwrap();
        summarize(
            [&w].into_iter(),
            301_300,
            Period::History(0, &cfg),
            &mut out,
        );
        assert_eq!(out[1]["count"], 7);

        // One frame on a later tuning should not determine a quiet AP's channel.
        b.at = 2000;
        b.rows[0].beacons = 0;
        b.rows[0].data = 1;
        for (now, channel, count, monitor_channel) in [
            (3000, 1, 8, 1),
            (61_500, 6, 1, 6),
            // The dwell started over a minute ago, but its last frame is still recent.
            (62_200, 1, 0, 6),
            (62_300, 1, 0, 1),
            (63_000, 1, 0, 1),
        ] {
            out.clear();
            summarize(
                [&w, &b].into_iter(),
                now,
                Period::Live(0, live::ACTIVITY_MS),
                &mut out,
            );
            assert_eq!(out[1]["last"], 2300);
            assert_eq!(out[1]["channel"], channel);
            assert_eq!(out[1]["count"], count);
            // Monitor follows the same recent channel after a roam, but
            // keeps counts and coverage for both tunings for five minutes.
            out.clear();
            summarize(
                [&w, &b].into_iter(),
                now,
                Period::Live(0, live::SENDER_MS),
                &mut out,
            );
            assert_eq!(out[1]["channel"], monitor_channel);
            assert_eq!(out[1]["count"], 8);
            assert_eq!(out[1]["ms"], 800);
        }
    }
}
