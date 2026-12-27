//! Per-hour sender totals survive expiry of individual receiver windows.
//! Empty IDs carry sampling time, including visits with no decoded frames.
use super::*;
use rusqlite::{params, Connection, OpenFlags};
use std::collections::BTreeMap;

const HOUR: u64 = 3_600_000;
pub const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS airtime(
        t INTEGER, band TEXT, ch INTEGER, role TEXT, id TEXT,
        ms INTEGER, frames INTEGER, us INTEGER, last INTEGER, meta TEXT,
        PRIMARY KEY(t, band, ch, role, id)
    ) WITHOUT ROWID;";

pub struct Sample<'a> {
    db: &'a Connection,
    hour: u64,
    band: &'static str,
    ch: u16,
}

impl<'a> Sample<'a> {
    pub fn new(db: &'a Connection, at: u64, band: &'static str, ch: u16, ms: u64) -> Result<Self> {
        let hour = at / HOUR * HOUR;
        db.prepare_cached(
            "INSERT INTO airtime VALUES(?,?,?,'','',?,0,0,?,NULL)
             ON CONFLICT DO UPDATE SET ms=ms+excluded.ms,last=max(last,excluded.last)",
        )?
        .execute(params![hour, band, ch, ms, at])?;
        Ok(Self { db, hour, band, ch })
    }

    pub fn add(
        &self,
        role: &str,
        id: &str,
        frames: u64,
        us: u64,
        last: u64,
        meta: Option<&String>,
    ) -> Result<()> {
        if frames == 0 {
            return Ok(());
        }
        // Preserve conflicting Zigbee identities and prefer longer BLE names,
        // as in talkers::merge. Never retain Wi-Fi names or associations here.
        self.db
            .prepare_cached(
                "INSERT INTO airtime VALUES(?,?,?,?,?,0,?,?,?,?)
             ON CONFLICT DO UPDATE SET frames=frames+excluded.frames,
             us=us+excluded.us,last=max(last,excluded.last),
             meta=CASE WHEN meta IS NULL THEN excluded.meta
                       WHEN band='zigbee' AND excluded.meta<>meta THEN ''
                       WHEN band='ble' AND length(excluded.meta)>length(meta) THEN excluded.meta
                       ELSE meta END",
            )?
            .execute(params![
                self.hour, self.band, self.ch, role, id, frames, us, last, meta
            ])?;
        Ok(())
    }
}

pub fn record_listen(db: &Connection, w: &talkers::Window) -> Result<()> {
    let ble = matches!(w.mhz, 2402 | 2426 | 2480)
        .then(|| Sample::new(db, w.at, "ble", 0, w.ms))
        .transpose()?;
    let zigbee = ((2405..=2480).contains(&w.mhz)
        && w.mhz.is_multiple_of(5)
        && (w.mhz != 2480 || w.channel26.unwrap_or(w.ms > 500)))
    .then(|| Sample::new(db, w.at, "zigbee", (w.mhz - 2405) / 5 + 11, w.ms))
    .transpose()?;
    for (id, &(n, last)) in &w.counts {
        let sample = if id.contains(':') { &ble } else { &zigbee };
        if let Some(sample) = sample {
            sample.add(
                "",
                id,
                n as u64,
                w.airtime_us.get(id).copied().unwrap_or(0),
                last,
                w.identity.get(id),
            )?;
        }
    }
    Ok(())
}

pub fn record_audio(db: &Connection, w: &audio::Interval) -> Result<()> {
    let sample = Sample::new(db, w.at, "audio", 0, w.ms)?;
    sample.add("tx", "tx", w.tx, 0, w.at, None)?;
    sample.add("rx", "rx", w.ack, 0, w.at, None)
}

#[derive(Default, Serialize)]
struct Sender {
    count: u64,
    us: u64,
    last: u64,
    ms: u64,
    meta: Option<String>,
    channel: u16,
    #[serde(skip)]
    channels: BTreeMap<u16, u64>,
    // Sparse slot → [frame count, airtime in µs] to keep rotating BLE addresses cheap.
    series: BTreeMap<usize, [u64; 2]>,
}

fn history(db: &Connection, cfg: &Config, now: u64, days: u64) -> Result<Value> {
    // Include the current (partial) hour. Keep at most 48 chart columns.
    let hours = days * 24;
    let start = (now / HOUR).saturating_sub(hours - 1) * HOUR;
    let step = HOUR * hours.div_ceil(48);
    let size = (hours * HOUR).div_ceil(step) as usize;
    let mut coverage = BTreeMap::<(String, u16), Vec<u64>>::new();
    let mut senders = BTreeMap::<(String, String, String, u16), Sender>::new();
    let mut stmt = db.prepare(
        "SELECT t,band,ch,role,id,ms,frames,us,last,meta FROM airtime WHERE t BETWEEN ? AND ?",
    )?;
    let mut rows = stmt.query(params![start, now])?;
    while let Some(r) = rows.next()? {
        let band: String = r.get(1)?;
        let ch: u16 = r.get(2)?;
        let enabled = match band.as_str() {
            "ble" => cfg.talkers.is_some(),
            "zigbee" => cfg
                .talkers
                .as_ref()
                .is_some_and(|c| c.channels().contains(&ch)),
            "wifi" => cfg
                .wifi
                .as_ref()
                .is_some_and(|c| c.channels.contains(&(ch as u8))),
            "audio" => cfg.audio.as_ref().is_some_and(|c| c.log.is_some()),
            _ => false,
        };
        if !enabled {
            continue;
        }
        let slot = ((r.get::<_, u64>(0)? - start) / step) as usize;
        let id: String = r.get(4)?;
        if id.is_empty() {
            coverage.entry((band, ch)).or_insert_with(|| vec![0; size])[slot] +=
                r.get::<_, u64>(5)?;
            continue;
        }
        // A Wi-Fi transmitter can be heard on several overlapping channels.
        let key_ch = if band == "wifi" { 0 } else { ch };
        let ble = band == "ble";
        let sender = senders.entry((band, r.get(3)?, id, key_ch)).or_default();
        let n: u64 = r.get(6)?;
        let us: u64 = r.get(7)?;
        *sender.channels.entry(ch).or_default() += n;
        sender.count += n;
        sender.us += us;
        sender.last = sender.last.max(r.get(8)?);
        talkers::merge(
            &mut sender.meta,
            r.get::<_, Option<String>>(9)?.as_deref(),
            ble,
        );
        let v = sender.series.entry(slot).or_default();
        v[0] += n;
        v[1] += us;
    }
    let mut items = vec![];
    for ((band, role, id, _), mut sender) in senders {
        sender.channel = *sender.channels.iter().max_by_key(|(_, n)| *n).unwrap().0;
        for &ch in sender.channels.keys() {
            sender.ms += coverage[&(band.clone(), ch)].iter().sum::<u64>();
        }
        let mut row = json!(sender);
        row["id"] = json!(id);
        row["band"] = json!(band);
        if !role.is_empty() {
            row[&band] = json!(role);
            row["us"] = Value::Null;
        }
        items.push(row);
    }
    let samples: Vec<_> = coverage
        .into_iter()
        .map(|((band, channel), ms)| json!({ "band":band, "channel":channel,"ms":ms }))
        .collect();
    Ok(
        json!({"now":now, "start":start, "step":step, "size":size, "coverage":samples, "senders":items}),
    )
}

#[derive(Deserialize)]
pub struct Period {
    days: u64,
    #[serde(default)]
    demo: bool,
}
pub async fn report(State(a): State<Shared>, Query(p): Query<Period>) -> Web {
    // The simulator builds this report entirely in the browser.
    if p.demo || !(1..=a.cfg.retention_days).contains(&p.days) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // A multi-week scan should never hold the recorder lock or block an async worker.
    tokio::task::spawn_blocking(move || {
        let path = &a.cfg.database;
        if path == ":memory:" {
            return history(&a.db.lock().unwrap().0, &a.cfg, now(), p.days);
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        history(&db, &a.cfg, now(), p.days)
    })
    .await
    .map_err(|e| fail(e.into()))?
    .map(Json)
    .map_err(fail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn longer_history_preserves_quiet_coverage_gaps_and_shared_channels() {
        let mut cfg = example();
        cfg.talkers = Some(toml::from_str("channels=[26]").unwrap());
        let mut db = Store::open(":memory:").unwrap();
        let now = now();
        let hour = now / HOUR * HOUR;
        let mut shared = talkers::Window {
            at: hour - 48 * HOUR,
            mhz: 2480,
            ms: 500,
            channel26: Some(true),
            ..Default::default()
        };
        let ble = "06:05:04:03:02:01";
        let zb = "ABCD/1234";
        for (id, us) in [(ble, 128), (zb, 608)] {
            shared.counts.insert(id.into(), (1, shared.at + 5));
            shared.airtime_us.insert(id.into(), us);
        }
        shared.identity.insert(zb.into(), "0011223344556677".into());
        db.save_listen(&shared).unwrap();
        // Another receiver heard the same frames. Conflicting names must not win.
        shared.identity.insert(zb.into(), "0011223344556678".into());
        db.save_listen(&shared).unwrap();
        db.save_listen(&talkers::Window {
            at: hour - 2 * HOUR,
            mhz: 2480,
            ms: 500,
            channel26: Some(false),
            ..Default::default()
        })
        .unwrap();
        db.prune(hour - 7 * 24 * HOUR).unwrap();
        assert_eq!(db.listens(0).unwrap().len(), 1);
        let day = history(&db.0, &cfg, now, 1).unwrap();
        assert_eq!(day["senders"], json!([]));
        assert_eq!(day["coverage"][0]["ms"][21], 500);
        let week = history(&db.0, &cfg, now, 7).unwrap();
        assert_eq!(week["step"], 4 * HOUR);
        let rows = &week["senders"];
        assert_eq!(rows[0]["id"], ble);
        assert_eq!(rows[0]["us"], 256);
        assert_eq!(rows[0]["ms"], 1500);
        assert_eq!(rows[1]["id"], zb);
        assert_eq!(rows[1]["series"], json!({"29":[2,1216]}));
        assert_eq!(rows[1]["ms"], 1000);
        assert_eq!(rows[1]["meta"], "");
        cfg.talkers = Some(toml::from_str("channels=[]").unwrap());
        assert_eq!(
            history(&db.0, &cfg, now, 7).unwrap()["senders"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        db.prune(hour - 47 * HOUR).unwrap();
        assert_eq!(history(&db.0, &cfg, now, 7).unwrap()["senders"], json!([]));
    }

    #[test]
    fn counts_only_radios_keep_roles_and_never_invent_airtime() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1,6]").unwrap());
        cfg.audio = Some(toml::from_str("monitor='127.0.0.1:1234'\nlog='test'").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = now();
        for _ in 0..2 {
            db.save_audio(&audio::Interval {
                at: now,
                ms: 1000,
                tx: 22,
                ack: 20,
            })
            .unwrap();
        }
        for (ch, count) in [(1, 2), (6, 9), (11, 20)] {
            let w = serde_json::from_value(json!({
                "at":now-500,"rx":0,"ch":ch,"ms":400,"dropped":0,
                "rows":[{"id":"02:00:00:00:00:01","ap":true,"data":count,
                    "beacons":1,"retries":1,"offset":18,"ssid":"Private"}]
            }))
            .unwrap();
            db.save_wifi(&w).unwrap();
        }
        let report = history(&db.0, &cfg, now, 1).unwrap();
        let rows = report["senders"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|r| r["us"].is_null()));
        assert_eq!(rows[0]["audio"], "rx");
        assert_eq!(rows[0]["count"], 20);
        assert_eq!(rows[1]["count"], 22);
        assert_eq!(rows[1]["ms"], 1000);
        assert_eq!(rows[2]["wifi"], "ap");
        assert_eq!(rows[2]["channel"], 6);
        assert_eq!(rows[2]["ms"], 800);
        assert_eq!(rows[2]["count"], 13);
        assert!(!report.to_string().contains("Private"));
    }
}
