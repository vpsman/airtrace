//! Read-only wireless-audio telemetry. Never open or write to a serial port.
use super::*;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    net::TcpStream,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub monitor: SocketAddr,
    pub log: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Snapshot {
    pub at: u64,
    pub acked: u64,
    pub retry: f64,
    pub lost: Option<u64>,
    pub rssi: Option<i64>,
    pub channels: Vec<u16>,
}

// The bit positions index the transmitter's shuffled table, not sorted MHz.
// Reconstruct the channel order used by the optional ESB audio transmitter.
fn channels(mask: u64) -> Vec<u16> {
    let mut table: Vec<_> = (2402..=2480).step_by(2).collect();
    let mut x = 0x5741554eu32;
    for k in (1..40).rev() {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        table.swap(k, x as usize % (k + 1));
    }
    let mut active: Vec<_> = table
        .into_iter()
        .enumerate()
        .filter_map(|(i, v)| (mask & (1 << i) != 0).then_some(v))
        .collect();
    active.sort_unstable();
    active
}
// The DK logs cumulative main-packet completions once a second.
// Firmware counts late repairs separately. Never infer totals from rounded rates.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Counters {
    at: u64,
    ok: u64,
    fail: u64,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub struct Interval {
    pub at: u64,
    pub ms: u64,
    pub tx: u64,
    pub ack: u64,
}

impl Counters {
    fn parse(line: &str, at: u64) -> Option<Self> {
        let (_, rest) = line.split_once("tx seq ")?;
        let (seq, rest) = rest.split_once(": ok ")?;
        seq.parse::<u32>().ok()?;
        let (ok, rest) = rest.split_once(" fail ")?;
        let (fail, _) = rest.split_once(' ')?;
        Some(Self {
            at,
            ok: ok.parse::<u32>().ok()?.into(),
            fail: fail.parse::<u32>().ok()?.into(),
        })
    }

    fn advance(self, previous: &mut Option<Self>) -> Option<Interval> {
        if previous.is_some_and(|p| p.at >= self.at || (p.ok, p.fail) == (self.ok, self.fail)) {
            return None;
        }
        let old = previous.replace(self)?;
        let ms = self.at - old.at;
        let ack = self.ok.checked_sub(old.ok)?;
        let tx = ack + self.fail.checked_sub(old.fail)?;
        (ms <= 8000).then_some(Interval {
            at: self.at,
            ms,
            tx,
            ack,
        })
    }
}

fn extract(data: &str) -> Option<Vec<u16>> {
    if let Some(l) = data.lines().rev().find(|l| l.contains("tx seq ")) {
        let (mask, count) = l.split_once(" map ")?.1.split_once(" (")?;
        if mask.len() != 10 {
            return None;
        }
        let active = channels(u64::from_str_radix(mask, 16).ok()?);
        if count.starts_with(&format!("{} ch)", active.len())) {
            return Some(active);
        }
    }
    None
}
fn log_report(path: &str) -> Option<(Vec<u16>, Option<Counters>)> {
    let mut f = File::open(path).ok()?;
    let m = f.metadata().ok()?;
    if !m.is_file() || m.modified().ok()?.elapsed().ok()?.as_secs() > 8 {
        return None;
    }
    f.seek(SeekFrom::Start(m.len().saturating_sub(8192))).ok()?;
    let mut buf = Vec::new();
    f.take(8192).read_to_end(&mut buf).ok()?;
    let at = m
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    let data = String::from_utf8_lossy(&buf);
    // Avoid treating a partially written number as the next counter.
    let (complete, _) = data.rsplit_once('\n')?;
    let line = complete.lines().rev().find(|s| s.contains("tx seq "))?;
    Some((extract(line).unwrap_or_default(), Counters::parse(line, at)))
}
fn read(cfg: &Settings) -> Result<Snapshot> {
    let timeout = Duration::from_secs(2);
    let mut s = TcpStream::connect_timeout(&cfg.monitor, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    write!(
        s,
        "GET /status.json HTTP/1.0\r\nHost: {}\r\nConnection: close\r\n\r\n",
        cfg.monitor
    )?;
    let mut buf = String::new();
    s.take(65536).read_to_string(&mut buf)?;
    let (header, body) = buf.split_once("\r\n\r\n").context("Expected HTTP")?;
    ensure!(
        header.starts_with("HTTP/1.") && header.split_whitespace().nth(1) == Some("200"),
        "Invalid monitor response"
    );
    let d: Value = serde_json::from_str(body)?;
    let link = &d["link"];
    let at = (link["at"].as_f64().context("No link time")? * 1000.) as u64;
    ensure!(now().abs_diff(at) < 10000, "Stale link");
    let battery = (d["battery"]["at"].as_f64().unwrap_or(0.) * 1000.) as u64;
    Ok(Snapshot {
        at,
        acked: link["acked_per_s"].as_u64().context("ACKs")?,
        retry: link["retry_pct"].as_f64().context("Retries")?,
        lost: d["lost_per_min"].as_u64(),
        rssi: if now().abs_diff(battery) < 30000 {
            d["battery"]["rssi"].as_i64()
        } else {
            None
        },
        channels: Vec::new(),
    })
}
pub fn start(a: Shared) {
    if a.cfg.audio.is_none() {
        return;
    }
    std::thread::spawn(move || {
        let cfg = a.cfg.audio.as_ref().unwrap();
        let mut previous = None;
        loop {
            let mut snapshot = read(cfg).ok();
            if let Some((channels, counters)) = cfg.log.as_deref().and_then(log_report) {
                if let Some(s) = &mut snapshot {
                    s.channels = channels;
                }
                if let Some(interval) = counters.and_then(|c| c.advance(&mut previous)) {
                    let mut sample = interval;
                    sample.at = live::Clock::read().steady_at(interval.at);
                    a.live.lock().unwrap().audio_interval(&sample);
                    if let Err(e) = a.db.lock().unwrap().save_audio(&interval) {
                        eprintln!("Audio counters: {e}");
                    }
                }
            }
            *a.audio.lock().unwrap() = snapshot;
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}
pub fn current(a: &App) -> Option<Snapshot> {
    a.audio
        .lock()
        .unwrap()
        .clone()
        .filter(|x| now().abs_diff(x.at) < 10000)
}
pub fn demo(t: u64) -> Snapshot {
    Snapshot {
        at: t,
        acked: 302,
        retry: 17.6,
        lost: Some(0),
        rssi: Some(-67),
        channels: channels(0x4700849767),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counter_deltas_ignore_repeats_resets_and_gaps() {
        let mut prev = None;
        let first =
            Counters::parse("18:00:00 tx seq 123: ok 100 fail 20 fifo-full 0", 1000).unwrap();
        assert!(Counters::parse("tx seq 123: ok 100 fail 2", 1000).is_none());
        assert!(first.advance(&mut prev).is_none());
        assert!(Counters { at: 1500, ..first }.advance(&mut prev).is_none());
        let next = Counters {
            at: 3000,
            ok: 500,
            fail: 30,
        };
        assert_eq!(
            next.advance(&mut prev),
            Some(Interval {
                at: 3000,
                ms: 2000,
                tx: 410,
                ack: 400
            })
        );
        assert!(Counters { at: 4000, ..first }.advance(&mut prev).is_none());
        assert!(Counters { at: 15000, ..next }.advance(&mut prev).is_none());
        assert_eq!(
            Counters {
                at: 17000,
                fail: 50,
                ..next
            }
            .advance(&mut prev),
            Some(Interval {
                at: 17000,
                ms: 2000,
                tx: 20,
                ack: 0
            })
        );
    }

    #[test]
    fn audio_history_counts_only_whole_intervals() {
        let db = Store::open(":memory:").unwrap();
        for (at, ack) in [(2000, 3), (4000, 4), (6000, 0), (6000, 0)] {
            db.save_audio(&Interval {
                at,
                ms: 2000,
                tx: 8,
                ack,
            })
            .unwrap();
        }
        assert_eq!(
            db.audio_counts(1000, 6000).unwrap(),
            json!({"ms":4000,"tx":16,"ack":4,"at":6000,"last_ack":4000,"fresh":true})
        );
        let stale = db.audio_counts(4000, 20000).unwrap();
        assert_eq!(stale["fresh"], false);
        assert_eq!(stale["ack"], 0);
        assert!(stale["last_ack"].is_null());
        assert!(db.audio_counts(6000, 20000).unwrap().is_null());
        db.prune(7000).unwrap();
        assert!(db.audio_counts(0, 20000).unwrap().is_null());
    }
    #[test]
    fn map() {
        assert_eq!(
            channels(0x4700849767),
            [
                2420, 2430, 2432, 2436, 2438, 2440, 2442, 2444, 2446, 2448, 2450, 2452, 2454, 2456,
                2478, 2480
            ]
        );
        assert_eq!(
            channels(0xffffffffff),
            (2402..=2480).step_by(2).collect::<Vec<_>>()
        );
        assert_eq!(
            extract("tx seq 4: map 4700849767 (16 ch) reports 12")
                .unwrap()
                .len(),
            16
        );
        assert_eq!(extract("tx seq 4: map ffffffffff (4 ch)"), None);
    }
}
