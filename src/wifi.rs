//! Receive-only per-transmitter summaries. No frame bodies or peer lists.
pub mod roaming;
use super::*;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpStream,
};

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
    pub rx: usize,
    pub ch: u8,
    ms: u16,
    dropped: u16,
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
    // None means there was no usable beacon. Empty means explicitly hidden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssid: Option<String>,
    #[serde(skip)]
    bssid: Option<String>,
}

impl Window {
    pub fn record_history(&self, db: &rusqlite::Connection) -> Result<()> {
        let sample = airtime::Sample::new(db, self.at, "wifi", self.ch.into(), self.ms.into())?;
        for row in &self.rows {
            sample.add(
                if row.ap { "ap" } else { "client" },
                &row.id,
                u64::from(row.data) + u64::from(row.beacons),
                0,
                self.at + u64::from(row.offset),
                None,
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
fn word(b: &[u8], i: usize) -> u16 {
    u16::from_be_bytes([b[i], b[i + 1]])
}
#[cfg(test)]
fn decode(s: &mut impl Read, rx: usize, ch: u8) -> Result<Window> {
    decode_report(s, rx, ch, None, false)
}
fn decode_report(
    s: &mut impl Read,
    rx: usize,
    ch: u8,
    scope: Option<&roaming::Scope>,
    discover: bool,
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
        word(&buf, 8) == ch as u16 && ms == 400 && count <= 80,
        "Invalid Wi-Fi report"
    );
    let mut w = Window {
        at: now().saturating_sub(ms.into()),
        rx,
        ch,
        ms,
        dropped: word(&buf, 14),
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
        let sample = |s: &mut TcpStream, prefix: bool| -> Result<Window> {
            // Tracking may have stopped or changed while a failed batch was in flight.
            let scope = roaming::current(a);
            let discover = cfg.discover_receivers.contains(&r.name)
                && scope.as_ref().is_some_and(|s| s.discovery_enabled());
            let scope = scope.filter(|s| discover || s.has_pairs());
            let mut request = Vec::new();
            if prefix {
                request.extend([0xe8, 0, 0, 0, channels.len() as u8]);
            }
            if let Some(scope) = &scope {
                scope.send(&mut request, ch, discover)?;
            } else {
                request.extend([if cfg.broadcast_names { 0xe3 } else { 0xe2 }, 0, 0, 0, ch]);
            }
            s.write_all(&request)?;
            let mut w = decode_report(s, i, ch, scope.as_deref(), discover)?;
            if let Some(scope) = scope {
                roaming::record(a, &scope, &w);
                for row in &mut w.rows {
                    row.bssid = None;
                }
            }
            Ok(w)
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
        let w = result.map_err(|e| anyhow::anyhow!("Wi-Fi ch {ch} · {e}"))?;
        let mut live = a.live.lock().unwrap();
        while live.wifi.len() >= 512
            || live
                .wifi
                .front()
                .is_some_and(|x| x.at + live::SENDER_MS < w.at)
        {
            live.wifi.pop_front();
        }
        live.wifi.push_back(Arc::new(w.clone()));
        drop(live);
        submit(tx, Recording::Wifi(w));
    }
    Ok(())
}

#[derive(Default)]
struct Totals {
    data: u64,
    beacons: u64,
    retries: u64,
    windows: u64,
    last: u64,
    name: Option<(u64, String)>,
    channels: BTreeMap<u8, u64>,
    older_channels: BTreeMap<u8, u64>,
    history: BTreeMap<u64, u64>,
}
pub fn summarize<'a>(
    windows: impl Iterator<Item = &'a Window>,
    t: u64,
    live: bool,
    out: &mut Vec<Value>,
) -> Value {
    let mut coverage = BTreeMap::<u8, u64>::new();
    let mut dropped = 0u64;
    let mut totals = BTreeMap::<(bool, &str), Totals>::new();
    for w in windows {
        let active = !live || t.saturating_sub(w.at) < live::ACTIVITY_MS;
        if active {
            *coverage.entry(w.ch).or_default() += w.ms as u64;
            dropped += w.dropped as u64;
        }
        for r in &w.rows {
            let last = w.at + r.offset as u64;
            if live && t.saturating_sub(last) >= live::SENDER_MS {
                continue;
            }
            let v = totals.entry((r.ap, &r.id)).or_default();
            v.last = v.last.max(last);
            if let Some(name) = &r.ssid {
                if v.name.as_ref().is_none_or(|(seen, _)| last >= *seen) {
                    v.name = Some((last, name.clone()));
                }
            }
            let count = r.data as u64 + r.beacons as u64;
            if !active {
                *v.older_channels.entry(w.ch).or_default() += count;
                continue;
            }
            v.data += r.data as u64;
            v.beacons += r.beacons as u64;
            v.retries += r.retries as u64;
            v.windows += 1;
            *v.channels.entry(w.ch).or_default() += count;
            if live {
                *v.history.entry(t.saturating_sub(last) / 1000).or_default() += count;
            }
        }
    }
    for ((ap, id), v) in totals {
        // Only use older observations to pick a channel when the minute is quiet.
        let channels = if v.channels.is_empty() {
            &v.older_channels
        } else {
            &v.channels
        };
        let ch = *channels.iter().max_by_key(|(_, n)| *n).unwrap().0;
        // One identity across tunings. Include quiet windows on every channel
        // where this transmitter was actually heard.
        let ms: u64 = v.channels.keys().map(|k| coverage[k]).sum();
        out.push(
            json!({"id":id,"wifi":if ap{"ap"}else{"client"},"channel":ch,"mhz":2407+5*ch as u16,
            "ssid":v.name.map(|(_,s)|s),
            "ms":ms,"count":v.data+v.beacons,"data":v.data,"beacons":v.beacons,"retries":v.retries,
            "windows":v.windows,"last":v.last,"history":v.history.into_iter().collect::<Vec<_>>()}),
        );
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
        hidden.at = 2;
        missing.at = 3;
        let mut out = vec![];
        summarize([&missing, &hidden, &w].into_iter(), 100, true, &mut out);
        assert_eq!(out[0]["ssid"], "");
        assert_eq!(out[0]["count"], 8);
        let old = serde_json::to_string(&missing).unwrap();
        assert!(!old.contains("ssid"));
        assert!(serde_json::from_str::<Window>(&old).is_ok());
    }

    #[test]
    fn roles_are_separate_and_quiet_windows_count() {
        let mut w = Window {
            at: 1000,
            rx: 0,
            ch: 1,
            ms: 400,
            dropped: 2,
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
                ssid: None,
                bssid: None,
            });
        }
        let mut b = w.clone();
        b.rx = 1;
        b.ch = 6;
        let mut out = Vec::new();
        let summary = summarize([&w, &b, &quiet].into_iter(), 2200, true, &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["wifi"], "client");
        assert_eq!(out[0]["count"], 6);
        assert_eq!(out[1]["count"], 14);
        assert_eq!(out[1]["ms"], 1200);
        assert_eq!(out[1]["history"], json!([[0, 14]]));
        assert_eq!(summary["dropped"], 6);

        out.clear();
        let summary = summarize([&w].into_iter(), 301_299, true, &mut out);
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
        summarize([&w].into_iter(), 301_300, true, &mut out);
        assert!(out.is_empty());
        summarize([&w].into_iter(), 301_300, false, &mut out);
        assert_eq!(out[1]["count"], 7);

        // One frame on a later tuning should not determine a quiet AP's channel.
        b.at = 2000;
        b.rows[0].beacons = 0;
        b.rows[0].data = 1;
        for (now, channel, count) in [(3000, 1, 8), (61_500, 6, 1), (63_000, 1, 0)] {
            out.clear();
            summarize([&w, &b].into_iter(), now, true, &mut out);
            assert_eq!(out[1]["last"], 2300);
            assert_eq!(out[1]["channel"], channel);
            assert_eq!(out[1]["count"], count);
        }
    }
}
