//! Per-hour sender totals survive expiry of individual receiver windows.
//! Empty IDs carry sampling time, including visits with no decoded frames.
use super::*;
use axum::body::Bytes;
use rusqlite::{params, Connection, OpenFlags};
use std::collections::BTreeMap;

pub(crate) const HOUR: u64 = 3_600_000;
pub const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS airtime(
        t INTEGER, band TEXT, ch INTEGER, role TEXT, id TEXT,
        ms INTEGER, frames INTEGER, us INTEGER, last INTEGER, meta TEXT,
        PRIMARY KEY(t, band, ch, role, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS airtime_classic ON airtime(id, last)
        WHERE band='classic' AND id<>'';";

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

    // Keep the original hourly schema readable by counts-only installations.
    // Wi-Fi has no identity metadata. Its meta counter holds timing-capable
    // milliseconds on coverage rows and timed frame counts on sender rows.
    // Older rows have NULL there. On empty-ID coverage rows the frames and
    // us counters track dropped frames and rejected timing records respectively.
    pub fn wifi(
        db: &'a Connection,
        at: u64,
        ch: u8,
        ms: u16,
        timing: bool,
        dropped: u16,
        timing_errors: u16,
    ) -> Result<Self> {
        let hour = at / HOUR * HOUR;
        db.prepare_cached(
            "INSERT INTO airtime VALUES(?,'wifi',?,'','',?,?,?,?,?)
             ON CONFLICT DO UPDATE SET ms=ms+excluded.ms,frames=frames+excluded.frames,
             us=us+excluded.us,last=max(last,excluded.last),meta=coalesce(meta,0)+excluded.meta",
        )?
        .execute(params![
            hour,
            ch,
            ms,
            dropped,
            timing_errors,
            at,
            if timing { ms } else { 0 }
        ])?;
        Ok(Self {
            db,
            hour,
            band: "wifi",
            ch: ch.into(),
        })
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
             meta=CASE WHEN band='wifi' THEN coalesce(meta,0)+coalesce(excluded.meta,0)
                       WHEN meta IS NULL THEN excluded.meta
                       WHEN band='zigbee' AND excluded.meta<>meta THEN ''
                       WHEN band='ble' AND length(CAST(excluded.meta AS BLOB))>length(CAST(meta AS BLOB)) THEN excluded.meta
                       ELSE meta END",
            )?
            .execute(params![
                self.hour, self.band, self.ch, role, id, frames, us, last, meta
            ])?;
        Ok(())
    }
}

pub fn record_listen(db: &Connection, w: &talkers::Window) -> Result<()> {
    let classic = w
        .bluetooth
        .as_ref()
        .map(|_| Sample::new(db, w.at, "classic", 0, w.ms))
        .transpose()?;
    let ble = w
        .heard_ble_band()
        .then(|| Sample::new(db, w.at, "ble", 0, w.ms))
        .transpose()?;
    let zigbee = (!w.bluetooth_only
        && (2405..=2480).contains(&w.mhz)
        && w.mhz.is_multiple_of(5)
        && (w.mhz != 2480 || w.channel26.unwrap_or(w.ms > 500)))
    .then(|| Sample::new(db, w.at, "zigbee", (w.mhz - 2405) / 5 + 11, w.ms))
    .transpose()?;
    for (id, &(n, last)) in &w.counts {
        let address = id.strip_prefix(decode::bluetooth::CLASSIC_PREFIX);
        let sample = if address.is_some() {
            &classic
        } else if id.contains(':') {
            &ble
        } else {
            &zigbee
        };
        if let Some(sample) = sample {
            sample.add(
                "",
                address.unwrap_or(id),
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
    id: String,
    #[serde(skip)]
    keep: bool,
    count: u64,
    #[serde(skip)]
    timed: u64,
    #[serde(skip)]
    timed_ms: u64,
    #[serde(skip)]
    timed_channels: BTreeMap<u16, u64>,
    us: u64,
    last: u64,
    ms: u64,
    meta: Option<String>,
    #[serde(skip)]
    channels: BTreeMap<u16, u64>,
    // Sparse slot → [frame count, airtime in µs] to keep rotating BLE addresses cheap.
    series: BTreeMap<usize, [u64; 2]>,
}

// Keep the leaders for both rankings independently in each filterable group.
// Any sender below both cutoffs also falls outside the combined top list.
const LIMIT: usize = 300;

#[derive(Default)]
struct Group {
    rows: Vec<Sender>,
    // Keep counts-only senders separate so that they never inflate the
    // number of airtime leaders or their range of listening times.
    omitted: BTreeMap<bool, Omitted>,
}

#[derive(Default)]
struct Omitted {
    n: usize,
    min_ms: u64,
    max_ms: u64,
    min_timed_ms: u64,
    max_timed_ms: u64,
    other: Sender,
}

impl Group {
    fn compact(&mut self) {
        if self.rows.len() <= LIMIT {
            return;
        }
        use std::cmp::Reverse;
        self.rows.sort_by_key(|r| Reverse((r.count, r.last)));
        for (i, r) in self.rows.iter_mut().enumerate() {
            r.keep = i < LIMIT;
        }
        self.rows.sort_by_key(|r| Reverse((r.us, r.last)));
        for r in self.rows.iter_mut().take(LIMIT) {
            r.keep |= r.us > 0;
        }
        self.rows.retain(|r| {
            if !r.keep {
                let rest = self.omitted.entry(r.us > 0).or_default();
                if rest.n == 0 || r.ms < rest.min_ms {
                    rest.min_ms = r.ms;
                }
                if rest.n == 0 || r.timed_ms < rest.min_timed_ms {
                    rest.min_timed_ms = r.timed_ms;
                }
                rest.max_ms = rest.max_ms.max(r.ms);
                rest.max_timed_ms = rest.max_timed_ms.max(r.timed_ms);
                rest.n += 1;
                rest.other.count += r.count;
                rest.other.us += r.us;
                rest.other.timed += r.timed;
                for (&slot, &[count, us]) in &r.series {
                    let pair = rest.other.series.entry(slot).or_default();
                    pair[0] += count;
                    pair[1] += us;
                }
            }
            r.keep
        });
    }
}

// Validate sender observations against the original hourly samples. One
// chart interval can span many hours, only some of which were monitored.
struct Coverage {
    hourly: Vec<bool>,
    intervals: Vec<u64>,
    total: u64,
}

impl Coverage {
    fn new(hours: u64, size: usize) -> Self {
        Self {
            hourly: vec![false; hours as usize],
            intervals: vec![0; size],
            total: 0,
        }
    }

    fn add(&mut self, hour: usize, slot: usize, ms: u64) {
        self.hourly[hour] = ms > 0;
        self.intervals[slot] += ms;
        self.total += ms;
    }
}

// Public senders and private AP uploads share UTC intervals, including
// both partial edges of the rolling window.
pub(crate) fn intervals(now: u64, days: u64) -> (u64, u64, u64) {
    let hours = days * 24;
    let start = (now / HOUR).saturating_sub(hours - 1) * HOUR;
    let step = HOUR
        * [1, 2, 3, 4, 6, 8, 12, 24]
            .into_iter()
            .find(|&h| hours <= 48 * h)
            .unwrap_or_else(|| days.div_ceil(48) * 24);
    let origin = start / step * step;
    (start, origin, step)
}

fn history(db: &Connection, cfg: &Config, now: u64, days: u64) -> Result<Value> {
    let hours = days * 24;
    let (start, origin, step) = intervals(now, days);
    let size = ((now - origin) / step + 1) as usize;
    let mut coverage = BTreeMap::<(String, u16), Coverage>::new();
    let mut wifi_ms = BTreeMap::<u16, Coverage>::new();
    let mut wifi_dropped = 0;
    let mut wifi_timing_errors = 0;
    let mut groups = BTreeMap::<(String, u16, String), Group>::new();
    // Bring each sender's hours together before trimming finished senders.
    // Empty role/ID sorts coverage first. ID before channel combines Wi-Fi tunings.
    let mut stmt = db.prepare(
        "SELECT t,band,ch,role,id,ms,frames,us,last,meta FROM airtime
         WHERE t BETWEEN ? AND ? ORDER BY band,role,id,ch,t",
    )?;
    let mut rows = stmt.query(params![start, now])?;
    while let Some(r) = rows.next()? {
        let band: String = r.get(1)?;
        let ch: u16 = r.get(2)?;
        let enabled = match band.as_str() {
            "ble" | "classic" => cfg.talkers.is_some(),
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
        let at: u64 = r.get(0)?;
        let hour = ((at - start) / HOUR) as usize;
        let slot = ((at - origin) / step) as usize;
        let id: String = r.get(4)?;
        let wifi = band == "wifi";
        let meta: Option<String> = r.get(9)?;
        let timed = if wifi {
            meta.as_deref().unwrap_or("0").parse::<u64>()?
        } else {
            0
        };
        if id.is_empty() {
            if wifi {
                wifi_ms
                    .entry(ch)
                    .or_insert_with(|| Coverage::new(hours, size))
                    .add(hour, slot, timed);
                wifi_dropped += r.get::<_, u64>(6)?;
                wifi_timing_errors += r.get::<_, u64>(7)?;
            }
            coverage
                .entry((band, ch))
                .or_insert_with(|| Coverage::new(hours, size))
                .add(hour, slot, r.get(5)?);
            continue;
        }
        // A Wi-Fi transmitter can be heard on several overlapping channels.
        let key_ch = if wifi { 0 } else { ch };
        let ble = band == "ble";
        let role: String = r.get(3)?;
        // Coverage and observations are written atomically. If a database
        // is incomplete, isolate orphaned samples instead of failing every
        // radio or producing rates with a zero denominator.
        let Some(ms) = coverage
            .get(&(band.clone(), ch))
            .filter(|ms| ms.hourly[hour])
        else {
            continue;
        };
        // Rank and trim each role independently (Wi-Fi AP/client, audio tx/rx).
        let group = groups.entry((band, key_ch, role)).or_default();
        if group.rows.last().is_none_or(|row| row.id != id) {
            if group.rows.len() >= 3 * LIMIT {
                group.compact();
            }
            group.rows.push(Sender {
                id,
                ..Default::default()
            });
        }
        let sender = group.rows.last_mut().unwrap();
        let n: u64 = r.get(6)?;
        let mut us: u64 = r.get(7)?;
        let frames = sender.channels.entry(ch).or_default();
        if *frames == 0 {
            sender.ms += ms.total;
        }
        *frames += n;
        sender.count += n;
        sender.last = sender.last.max(r.get(8)?);
        if wifi {
            if let Some(samples) = wifi_ms.get(&ch).filter(|v| timed > 0 && v.hourly[hour]) {
                let timed_frames = sender.timed_channels.entry(ch).or_default();
                if *timed_frames == 0 {
                    sender.timed_ms += samples.total;
                }
                *timed_frames += timed;
                sender.timed += timed;
            } else {
                us = 0;
            }
        } else {
            talkers::merge(&mut sender.meta, meta.as_deref(), ble);
        }
        sender.us += us;
        let v = sender.series.entry(slot).or_default();
        v[0] += n;
        v[1] += us;
    }
    let mut items = vec![];
    let mut others = vec![];
    for ((band, channel, role), mut group) in groups {
        group.compact();
        let names = match &cfg.wifi {
            Some(cfg) if band == "wifi" && role == "ap" => wifi::broadcast_names(
                db,
                cfg,
                start,
                now,
                group.rows.iter().map(|s| s.id.as_str()),
            )?,
            _ => BTreeMap::new(),
        };
        for (has_time, rest) in group.omitted {
            let mut row = json!({"band":band,"channel":channel,"senders":rest.n,
                "min_ms":rest.min_ms,"max_ms":rest.max_ms,
                "count":rest.other.count,"us":has_time.then_some(rest.other.us),
                "series":rest.other.series});
            if band == "wifi" {
                row["wifi"] = json!(role);
                row["timed"] = json!(rest.other.timed);
                row["min_timed_ms"] = json!(rest.min_timed_ms);
                row["max_timed_ms"] = json!(rest.max_timed_ms);
            }
            others.push(row);
        }
        for sender in &group.rows {
            let mut row = json!(sender);
            row["channel"] = json!(sender.channels.iter().max_by_key(|(_, n)| *n).unwrap().0);
            row["band"] = json!(band);
            if !role.is_empty() {
                row[&band] = json!(role);
                if sender.us == 0 {
                    row["us"] = Value::Null;
                }
                if let Some(name) = names.get(sender.id.as_str()) {
                    row["ssid"] = json!(name);
                }
                if band == "wifi" {
                    row["timed"] = json!(sender.timed);
                    row["timed_ms"] = json!(sender.timed_ms);
                    row["timed_channel"] = json!(sender
                        .timed_channels
                        .iter()
                        .max_by_key(|(_, n)| *n)
                        .map(|(ch, _)| ch));
                }
            }
            items.push(row);
        }
    }
    let samples: Vec<_> = coverage
        .into_iter()
        .map(|((band, channel), ms)| {
            let mut row = json!({ "band":band, "channel":channel,"ms":ms.intervals });
            if band == "wifi" {
                row["timed_ms"] = json!(wifi_ms[&channel].intervals);
            }
            row
        })
        .collect();
    Ok(
        json!({"now":now, "start":start, "origin":origin, "step":step, "size":size, "coverage":samples,
        "networks":cfg.talkers.as_ref().map(|c| &c.networks),
        "limit":LIMIT, "wifi_dropped":wifi_dropped, "wifi_timing_errors":wifi_timing_errors,
        "others":others, "senders":items}),
    )
}

#[derive(Deserialize)]
pub struct Period {
    days: u64,
    #[serde(default)]
    demo: bool,
    #[serde(default)]
    mask_ssids: bool,
}

// Share the latest serialized report across tabs for the current minute.
// A single slot bounds memory independently of the configured retention.
pub type Cache = Arc<tokio::sync::Mutex<Option<Cached>>>;
pub struct Cached {
    days: u64,
    minute: u64,
    body: Bytes,
    masked: Bytes,
    ssids: BTreeMap<String, Bytes>,
}

impl Cached {
    // Both views use one snapshot. Switching privacy mode must never reuse
    // a named response for a masked request or force a second history scan.
    fn new(days: u64, minute: u64, mut report: Value) -> Result<Self> {
        let body = Bytes::from(serde_json::to_vec(&report)?);
        let mut ssids = BTreeMap::new();
        for row in report["senders"]
            .as_array_mut()
            .context("Missing senders")?
        {
            let fields = row.as_object_mut().context("Invalid sender")?;
            if let Some(name) = fields.remove("ssid") {
                let id = fields
                    .get("id")
                    .and_then(Value::as_str)
                    .context("Missing AP address")?;
                ssids.insert(id.to_owned(), Bytes::from(serde_json::to_vec(&name)?));
                fields.insert("ssid_masked".into(), Value::Bool(true));
            }
        }
        let masked = if ssids.is_empty() {
            body.clone()
        } else {
            Bytes::from(serde_json::to_vec(&report)?)
        };
        Ok(Self {
            days,
            minute,
            body,
            masked,
            ssids,
        })
    }

    fn response(&self, mask_ssids: bool, reveal: Option<&str>) -> Bytes {
        if let Some(id) = reveal {
            // Only the selected AP, using the same hidden-name and expiry rules.
            self.ssids
                .get(id)
                .cloned()
                .unwrap_or(Bytes::from_static(b"null"))
        } else if mask_ssids {
            self.masked.clone()
        } else {
            self.body.clone()
        }
    }
}

fn snapshot(
    db: &Connection,
    clock: impl FnOnce() -> u64,
) -> Result<(rusqlite::Transaction<'_>, u64)> {
    let tx = db.unchecked_transaction()?;
    // BEGIN is deferred. Pin the read snapshot before dating the report so
    // cleanup cannot remove hidden beacons between the totals and name scans.
    tx.query_row("SELECT EXISTS(SELECT 1 FROM wifi)", [], |_| Ok(()))?;
    Ok((tx, clock()))
}

pub async fn report(
    State(a): State<Shared>,
    Query(p): Query<Period>,
    request: axum::http::HeaderMap,
) -> std::result::Result<impl axum::response::IntoResponse, StatusCode> {
    // The simulator builds this report entirely in the browser.
    if p.demo || !(1..=a.cfg.retention_days).contains(&p.days) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Keep the address out of URLs and normal request logs.
    let reveal = request
        .get("x-airtrace-reveal-ap")
        .map(|v| v.to_str().map(str::to_owned))
        .transpose()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    // Wait asynchronously. The scan owns the guard even if the client disconnects.
    let mut cache = a.airtime.clone().lock_owned().await;
    let minute = now() / 60_000;
    let headers = [(header::CONTENT_TYPE, "application/json")];
    if let Some(hit) = cache
        .as_ref()
        .filter(|c| c.days == p.days && c.minute == minute)
    {
        return Ok((headers, hit.response(p.mask_ssids, reveal.as_deref())));
    }
    let body = tokio::task::spawn_blocking(move || -> Result<Bytes> {
        let path = &a.cfg.database;
        let read = |db: &Connection| -> Result<_> {
            let (tx, at) = snapshot(db, now)?;
            Ok((history(&tx, &a.cfg, at, p.days)?, at / 60_000))
        };
        let (value, minute) = if path == ":memory:" {
            read(&a.db.lock().unwrap().0)?
        } else {
            let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            read(&db)?
        };
        let report = Cached::new(p.days, minute, value)?;
        let body = report.response(p.mask_ssids, reveal.as_deref());
        *cache = Some(report);
        Ok(body)
    })
    .await
    .map_err(|e| fail(e.into()))?
    .map_err(fail)?;
    Ok((headers, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_reports_only_mark_aps_with_public_names() {
        let report = json!({"senders":[
            {"wifi":"ap","id":"first","ssid":"Garden"},
            {"wifi":"ap","id":"second"},
            {"wifi":"client"},
            {"band":"ble"}
        ]});
        let cache = Cached::new(7, 1, report.clone()).unwrap();
        let mut masked = report.clone();
        masked["senders"][0] = json!({"wifi":"ap","id":"first","ssid_masked":true});
        for hide in [true, false, true] {
            let body: Value = serde_json::from_slice(&cache.response(hide, None)).unwrap();
            assert_eq!(&body, if hide { &masked } else { &report });
            assert_eq!(cache.response(true, Some("first")), r#""Garden""#);
            assert_eq!(cache.response(true, Some("second")), "null");
        }
        let empty = Cached::new(7, 1, json!({"senders":[]})).unwrap();
        assert_eq!(empty.response(true, None), empty.response(false, None));
    }

    #[test]
    fn rolling_period_preserves_complete_intervals_and_clips_edges() {
        let mut cfg = example();
        cfg.talkers = Some(toml::from_str("channels=[]").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = 24_001 * HOUR;
        for age in [0, 30, 335, 336] {
            let at = now - age * HOUR;
            Sample::new(&db.0, at, "ble", 0, 500)
                .unwrap()
                .add("", "device", 1, 128, at, None)
                .unwrap();
        }
        for (days, hours) in [(1, 1), (7, 4), (14, 8), (30, 24), (90, 48), (365, 192)] {
            let report = history(&db.0, &cfg, now, days).unwrap();
            assert_eq!(report["step"], hours * HOUR);
            assert!(report["size"].as_u64().unwrap() <= 49);
        }
        let a = history(&db.0, &cfg, now, 14).unwrap();
        let b = history(&db.0, &cfg, now + HOUR, 14).unwrap();
        assert_eq!(a["origin"], b["origin"]);
        assert_eq!(a["senders"][0]["count"], 3);
        assert_eq!(b["senders"][0]["count"], 2);
        assert_eq!(a["senders"][0]["series"]["38"], json!([1, 128]));
        assert_eq!(b["senders"][0]["series"]["38"], json!([1, 128]));
    }

    #[test]
    fn large_history_keeps_both_leaders_and_exact_others() {
        let mut cfg = example();
        cfg.talkers = Some(toml::from_str("channels=[]").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = now();
        for at in [now - HOUR, now] {
            let sample = Sample::new(&db.0, at, "ble", 0, 500).unwrap();
            for i in 0..4 * LIMIT {
                let (count, us) = match i {
                    0 => (4, 4 * 376),
                    1 => (6, 6 * 128),
                    _ => (5, 5 * 192),
                };
                sample
                    .add("", &format!("{i:04}"), count, us, at, None)
                    .unwrap();
            }
        }
        let report = history(&db.0, &cfg, now, 1).unwrap();
        let rows = report["senders"].as_array().unwrap();
        assert!(rows.len() <= 2 * LIMIT);
        assert!(rows.iter().any(|r| r["id"] == "0000" && r["us"] == 3008));
        assert!(rows.iter().any(|r| r["id"] == "0001" && r["count"] == 12));
        let rest = &report["others"][0];
        let n = (4 * LIMIT - rows.len()) as u64;
        assert_eq!(rest["senders"], n);
        assert_eq!(rest["count"], n * 10);
        assert_eq!(rest["us"], n * 1920);
        for slot in ["22", "23"] {
            assert_eq!(rest["series"][slot], json!([n * 5, n * 960]));
        }
    }

    #[test]
    fn omitted_wifi_senders_retain_sampling_extremes() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1,6]").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = now();
        let main = Sample::new(&db.0, now, "wifi", 1, 60_000).unwrap();
        let survey = Sample::new(&db.0, now, "wifi", 6, 12_000).unwrap();
        for i in 0..LIMIT {
            main.add("client", &i.to_string(), 10, 0, now, None)
                .unwrap();
        }
        for id in ["rare", "both"] {
            survey.add("client", id, 1, 0, now, None).unwrap();
        }
        main.add("client", "both", 1, 0, now, None).unwrap();
        let report = history(&db.0, &cfg, now, 7).unwrap();
        let rest = &report["others"][0];
        assert_eq!(rest["senders"], 2);
        assert!(rest["us"].is_null());
        assert_eq!(rest["min_ms"], 12_000);
        assert_eq!(rest["max_ms"], 72_000);
    }

    #[test]
    fn longer_history_preserves_quiet_coverage_gaps_and_shared_channels() {
        let mut cfg = example();
        cfg.talkers = Some(toml::from_str("channels=[26]\nnetworks={ZHA=26}").unwrap());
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
        assert_eq!(week["networks"]["ZHA"], 26);
        assert_eq!(week["step"], 4 * HOUR);
        let rows = &week["senders"];
        assert_eq!(rows[0]["id"], ble);
        assert_eq!(rows[0]["us"], 256);
        assert_eq!(rows[0]["ms"], 1500);
        assert_eq!(rows[1]["id"], zb);
        let slot = (shared.at - week["origin"].as_u64().unwrap()) / (4 * HOUR);
        assert_eq!(rows[1]["series"][slot.to_string()], json!([2, 1216]));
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
    fn wifi_upgrade_preserves_counts_and_separates_timed_coverage() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1,6]").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = 24_001 * HOUR + 5000;
        // Earlier collectors used NULL Wi-Fi metadata. Include an overlap
        // in the upgrade hour and a legacy channel with a higher count.
        for (ch, at) in [(1, now - HOUR), (1, now), (6, now)] {
            Sample::new(&db.0, at, "wifi", ch, 400)
                .unwrap()
                .add("ap", "A", if ch == 6 { 100 } else { 10 }, 0, at, None)
                .unwrap();
        }
        for _ in 0..2 {
            Sample::wifi(&db.0, now, 1, 400, true, 3, 1)
                .unwrap()
                .add("ap", "A", 5, 320, now, Some(&"4".into()))
                .unwrap();
        }
        Sample::wifi(&db.0, now, 1, 400, true, 0, 0).unwrap();
        Sample::wifi(&db.0, now, 1, 400, false, 0, 0)
            .unwrap()
            .add("ap", "A", 2, 0, now, Some(&"0".into()))
            .unwrap();
        let report = history(&db.0, &cfg, now, 1).unwrap();
        assert_eq!(report["wifi_dropped"], 6);
        assert_eq!(report["wifi_timing_errors"], 2);
        assert_eq!(report["coverage"][0]["timed_ms"][22], 0);
        assert_eq!(report["coverage"][0]["timed_ms"][23], 1200);
        let row = &report["senders"][0];
        assert_eq!(row["ms"], 2800);
        assert_eq!(row["timed_ms"], 1200);
        assert_eq!(row["timed_channel"], 1);
        assert_eq!(row["channel"], 6);
        assert_eq!(row["count"], 132);
        assert_eq!(row["timed"], 8);
        assert_eq!(row["us"], 640);
        assert_eq!(row["series"]["22"], json!([10, 0]));
        assert_eq!(row["series"]["23"], json!([122, 640]));
        assert!(row["meta"].is_null());
    }

    #[test]
    fn missing_coverage_is_isolated_to_the_affected_samples() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1,6,11]").unwrap());
        let db = Store::open(":memory:").unwrap();
        // All three hours share one four-hour chart interval. Only the
        // first hour has timing, and the last has no coverage at all.
        let now = 24_003 * HOUR;
        for at in [now - 2 * HOUR, now - HOUR, now] {
            Sample::wifi(&db.0, at, 1, 400, true, 0, 0)
                .unwrap()
                .add("ap", "A", 3, 800, at, Some(&"2".into()))
                .unwrap();
        }
        db.0.execute("DELETE FROM airtime WHERE id='' AND t=?", [now])
            .unwrap();
        db.0.execute(
            "UPDATE airtime SET meta=NULL WHERE id='' AND t=?",
            [now - HOUR],
        )
        .unwrap();
        let report = history(&db.0, &cfg, now, 7).unwrap();
        let row = &report["senders"][0];
        assert_eq!(row["count"], 6);
        assert_eq!(row["ms"], 800);
        assert_eq!(row["timed"], 2);
        assert_eq!(row["timed_ms"], 400);
        assert_eq!(row["us"], 800);
        assert_eq!(row["series"]["41"], json!([6, 800]));
    }

    #[test]
    fn omitted_wifi_totals_are_separate_by_role_and_timing() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1]").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = now();
        let sample = Sample::wifi(&db.0, now, 1, 400, true, 0, 0).unwrap();
        for i in 0..=LIMIT {
            sample
                .add("ap", &i.to_string(), 5, 160, now, Some(&"2".into()))
                .unwrap();
            sample
                .add("client", &i.to_string(), 2, 80, now, Some(&"1".into()))
                .unwrap();
        }
        sample.add("ap", "untimed", 1, 0, now, None).unwrap();
        let report = history(&db.0, &cfg, now, 1).unwrap();
        let rows = report["senders"].as_array().unwrap();
        for role in ["ap", "client"] {
            assert_eq!(rows.iter().filter(|r| r["wifi"] == role).count(), LIMIT);
        }
        let rest = report["others"].as_array().unwrap();
        assert_eq!(rest.len(), 3);
        assert_eq!(rest[0]["wifi"], "ap");
        assert_eq!(rest[0]["senders"], 1);
        assert!(rest[0]["us"].is_null());
        assert_eq!(rest[1]["wifi"], "ap");
        assert_eq!(rest[1]["senders"], 1);
        assert_eq!(rest[1]["series"]["23"], json!([5, 160]));
        assert_eq!(rest[2]["wifi"], "client");
        assert_eq!(rest[2]["senders"], 1);
        assert_eq!(rest[2]["timed"], 1);
        assert_eq!(rest[2]["min_timed_ms"], 400);
        assert_eq!(rest[2]["series"]["23"], json!([2, 80]));
    }

    #[test]
    fn cleanup_during_a_report_cannot_restore_a_hidden_name() {
        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir =
            std::env::temp_dir().join(format!("airtrace-wal-{}-{}", std::process::id(), now()));
        std::fs::create_dir(&dir).unwrap();
        let dir = TempDir(dir);
        let path = dir.0.join("observations.sqlite3");
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1]\nbroadcast_names=true").unwrap());
        let writer = Store::open(path.to_str().unwrap()).unwrap();
        let reader = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let cutoff = 100 * HOUR;
        for (rx, offset, name) in [(0, 100, ""), (1, 450, "Former")] {
            let w = serde_json::from_value(json!({
                "at":cutoff + offset, "rx":rx, "ch":1, "ms":400, "dropped":0,
                "rows":[{"id":"02:00:00:00:00:01","ap":true,"data":0,
                    "beacons":1,"retries":0,"offset":350,"ssid":name}]
            }))
            .unwrap();
            writer.save_wifi(&w).unwrap();
        }
        // Run cleanup just as the report takes its timestamp. If the clock
        // runs before the snapshot is pinned, the reader loses the hidden row.
        let (tx, at) = snapshot(&reader, || {
            let at = cutoff + wifi::RETENTION_MS;
            assert_eq!(
                writer
                    .0
                    .execute("DELETE FROM wifi WHERE t < ?", [cutoff + 250])
                    .unwrap(),
                1
            );
            at
        })
        .unwrap();
        let report = history(&tx, &cfg, at, 7).unwrap();
        let ap = &report["senders"][0];
        assert_eq!(ap["count"], 2);
        assert!(ap.get("ssid").is_none());
        drop(tx);
        let next = history(&reader, &cfg, at + 250, 7).unwrap();
        assert!(next["senders"][0].get("ssid").is_none());
    }

    #[test]
    fn hidden_names_stay_hidden_across_report_and_cleanup_cutoffs() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1]\nbroadcast_names=true").unwrap());
        let db = Store::open(":memory:").unwrap();
        let cutoff = 100 * HOUR;
        let save = |at, ssid: &str| {
            let w = serde_json::from_value(json!({
                "at":at, "rx":0, "ch":1, "ms":400, "dropped":0,
                "rows":[{"id":"02:00:00:00:00:01","ap":true,"data":0,
                    "beacons":1,"retries":0,"offset":350,"ssid":ssid}]
            }))
            .unwrap();
            db.save_wifi(&w).unwrap();
        };
        let report = |now, days| history(&db.0, &cfg, now, days).unwrap()["senders"][0].take();
        save(cutoff - 100, "");
        save(cutoff + 25, "Former");
        let today = report(cutoff + 23 * HOUR, 1);
        assert_eq!(today["count"], 1);
        assert!(today.get("ssid").is_none());
        let later = cutoff + 24 * HOUR;
        assert!(report(later - 101, 7).get("ssid").is_none());
        db.0.execute("DELETE FROM wifi WHERE t < ?", [cutoff])
            .unwrap();
        assert!(report(later, 7).get("ssid").is_none());
        save(cutoff + 399, "New");
        assert_eq!(report(later, 7)["ssid"], "New");
    }

    #[test]
    fn overlapping_receivers_cannot_restore_a_hidden_ssid_with_late_data() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1]\nbroadcast_names=true").unwrap());
        let now = 100 * HOUR;
        for reverse in [false, true] {
            let db = Store::open(":memory:").unwrap();
            let save = |rx, start, offset, name: &str| {
                let w = serde_json::from_value(json!({
                    "at":now - 2000 + start, "rx":rx, "ch":1, "ms":400, "dropped":0,
                    "rows":[{"id":"02:00:00:00:00:01","ap":true,"data":1,
                        "beacons":1,"retries":0,"offset":offset,"ssid":name}]
                }))
                .unwrap();
                db.save_wifi(&w).unwrap();
            };
            // First receiver hears a name, then data at 390 ms. A second
            // receiver reports a hidden beacon between those observations.
            let mut windows = [(0, 0_u64, 390, "Former"), (1, 200, 50, "")];
            if reverse {
                windows.reverse();
            }
            for (rx, start, offset, name) in windows {
                save(rx, start, offset, name);
            }
            let ap = || history(&db.0, &cfg, now, 7).unwrap()["senders"][0].take();
            assert!(ap().get("ssid").is_none());
            assert_eq!(ap()["count"], 4);
            save(0, 599, 390, "Overlapping");
            assert!(ap().get("ssid").is_none());
            save(1, 600, 10, "Public again");
            assert_eq!(ap()["ssid"], "Public again");
        }
    }

    #[test]
    fn only_recent_broadcasts_name_aps_and_hidden_beacons_clear_them() {
        let mut cfg = example();
        cfg.wifi = Some(toml::from_str("channels=[1,6]\nbroadcast_names=true").unwrap());
        let db = Store::open(":memory:").unwrap();
        let now = 100 * HOUR;
        let save = |at: u64, ch: u8, ap: bool, ssid: Option<&str>| {
            db.save_wifi(
                &serde_json::from_value(json!({
                    "at":at, "rx":0, "ch":ch, "ms":400, "dropped":0,
                    "rows":[{"id":"02:00:00:00:00:01","ap":ap,"data":1,
                        "beacons":u8::from(ssid.is_some()),"retries":0,"offset":10,"ssid":ssid}]
                }))
                .unwrap(),
            )
            .unwrap();
        };
        let report = || history(&db.0, &cfg, now, 7).unwrap()["senders"].take();
        save(now - 25 * HOUR, 1, true, Some("Expired"));
        assert!(report()[0].get("ssid").is_none());
        save(now - 5000, 1, true, Some("Garden & patio"));
        save(now - 6000, 6, true, Some("Older"));
        save(now - 4000, 1, false, None);
        save(now - 3000, 6, true, None);
        save(now - 2000, 11, true, Some("Disabled channel"));
        let rows = report();
        assert_eq!(rows[0]["ssid"], "Garden & patio");
        assert_eq!(rows[1]["wifi"], "client");
        assert!(rows[1].get("ssid").is_none());
        save(now - 1500, 6, true, Some(""));
        assert!(report()[0].get("ssid").is_none());
        save(now - 1000, 1, true, Some("Renamed"));
        assert_eq!(report()[0]["ssid"], "Renamed");
        save(now - 1000, 6, true, Some(""));
        assert!(report()[0].get("ssid").is_none());

        // Restart with channel 6 removed. Its hidden beacon still clears the
        // name, but only channel 1 contributes frames and listening time.
        cfg.wifi.as_mut().unwrap().channels = vec![1];
        let narrowed = history(&db.0, &cfg, now, 7).unwrap();
        let ap = &narrowed["senders"][0];
        assert!(ap.get("ssid").is_none());
        assert_eq!(ap["count"], 6);
        assert_eq!(ap["ms"], 1600);
        save(now - 500, 1, true, Some("Back"));
        assert_eq!(
            history(&db.0, &cfg, now, 7).unwrap()["senders"][0]["ssid"],
            "Back"
        );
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
