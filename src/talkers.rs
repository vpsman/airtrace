//! Sample selected channels during scheduled listening rounds. Persist one
//! summary per completed dwell, including quiet windows, never the stream.
use super::*;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpStream,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    // Read old configs without pinning all listening to a single radio.
    #[serde(rename = "receiver")]
    _legacy_receiver: Option<String>,
    channels: Option<Vec<u16>>,
    #[serde(default)]
    pub survey_receivers: Vec<String>,
    #[serde(default = "one_round")]
    pub rounds: usize,
    zigbee_dwell_ms: Option<u64>,
    #[serde(default)]
    pub networks: BTreeMap<String, u16>,
}
const BAND: &[u16] = &[
    11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
];

impl Settings {
    pub fn fixed_channels(&self) -> &[u16] {
        self.channels.as_deref().unwrap_or(BAND)
    }
    // The dashboard and restored mesh cover the union of monitored channels.
    pub fn channels(&self) -> &[u16] {
        if self.survey_receivers.is_empty() {
            self.fixed_channels()
        } else {
            BAND
        }
    }
    fn survey_enabled(&self, r: &Receiver) -> bool {
        self.survey_receivers.contains(&r.name)
    }
    fn next_survey(&self, r: &Receiver, last: &mut u16) -> Option<(u16, u64)> {
        if !self.survey_enabled(r) {
            return None;
        }
        // BLE 39 already visits channel 26 every round. Advance on attempts
        // so a fault on one frequency never starves the rest of the band.
        let start = (*last).max(10) + 1;
        let ch = (start..=25)
            .chain(11..start)
            .find(|ch| !self.fixed_channels().contains(ch))?;
        *last = ch;
        Some((2405 + 5 * (ch - 11), 500))
    }
    fn dwell_ms(&self) -> u64 {
        // Older configurations always specified channels and used 3 s each.
        self.zigbee_dwell_ms
            .unwrap_or(if self.channels.is_some() { 3000 } else { 500 })
    }
    pub fn validate(&self, cfg: &Config) -> Result<()> {
        ensure!(
            (1..=4).contains(&self.rounds),
            "talkers.rounds must be 1..4"
        );
        ensure!(
            (500..=3000).contains(&self.dwell_ms()),
            "talkers.zigbee_dwell_ms must be 500..3000"
        );
        ensure!(
            self.survey_receivers
                .iter()
                .all(|name| cfg.receiver.iter().any(|r| &r.name == name)),
            "Unknown Zigbee survey receiver"
        );
        let channels = self.fixed_channels();
        ensure!(
            channels.len() <= 16
                && channels
                    .iter()
                    .enumerate()
                    .all(|(i, c)| (11..=26).contains(c) && !channels[..i].contains(c)),
            "Use unique channels 11–26"
        );
        ensure!(
            self.networks
                .iter()
                .all(|(k, v)| matches!(k.as_str(), "ZHA" | "Zigbee2MQTT") && channels.contains(v)),
            "Assign ZHA and Zigbee2MQTT to monitored channels"
        );
        Ok(())
    }
    pub fn groups(&self) -> [Vec<(u16, u64)>; 3] {
        let mut plan = self.plan();
        let mut groups = [2402, 2426, 2480].map(|mhz| vec![(mhz, plan.remove(&mhz).unwrap())]);
        for (index, window) in plan.into_iter().enumerate() {
            groups[index % 3].push(window);
        }
        groups
    }
    fn plan(&self) -> BTreeMap<u16, u64> {
        let mut plan = BTreeMap::from([(2402, 500), (2426, 500), (2480, 500)]);
        for &ch in self.fixed_channels() {
            // Channel 26 shares a single window with BLE 39 at 2480 MHz.
            plan.insert(2405 + 5 * (ch - 11), self.dwell_ms());
        }
        plan
    }
}

#[derive(Serialize, Deserialize, Default)]
pub struct Window {
    #[serde(default)]
    pub rx: Option<usize>,
    pub mhz: u16,
    pub ms: u64,
    // A 500 ms window at 2480 MHz may now cover BLE alone or both protocols.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel26: Option<bool>,
    pub at: u64,
    // Written directly to the hourly summary, never needed for mesh replay.
    #[serde(skip)]
    pub airtime_us: BTreeMap<String, u64>,
    pub counts: BTreeMap<String, (usize, u64)>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub identity: BTreeMap<String, String>,
    // Last verified unicast per immediate sender and destination. Older
    // windows contain sender timestamps, but no recoverable link evidence.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub hops: BTreeMap<String, BTreeMap<u16, u64>>,
}

// An empty IEEE value flags a conflicting short-address assignment.
// For BLE prefer a longer local name over an abbreviated name.
pub fn merge(slot: &mut Option<String>, value: Option<&str>, ble: bool) {
    if let Some(v) = value {
        match slot {
            None => *slot = Some(v.to_owned()),
            Some(old) if ble && old.len() < v.len() => *old = v.to_owned(),
            Some(old) if !ble && old != v => old.clear(),
            _ => (),
        }
    }
}
fn listen(a: &App, receiver: &Receiver, mhz: u16, ms: u64) -> Result<Window> {
    let timeout = Duration::from_secs(2);
    let mut s = TcpStream::connect_timeout(&receiver.address, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    let w = (mhz as u32).to_be_bytes();
    s.write_all(&[0xe1, w[0], w[1], w[2], w[3]])?;
    let mut hdr = [0; 12];
    s.read_exact(&mut hdr)?;
    ensure!(&hdr[..4] == b"RTL0", "Invalid receiver header");
    // Old firmware ignores the extension. Acknowledge on a block boundary
    // so queued narrowband data can never be mistaken for phase bits.
    let mut block = [0; 1440];
    for n in 0..=32 {
        s.read_exact(&mut block[..12])?;
        if &block[..8] == b"AT-PHS4!" && block[8..12] == w {
            break;
        }
        ensure!(n < 32, "No phase acknowledgement · check firmware");
        s.read_exact(&mut block[12..])?;
    }
    s.read_exact(&mut [0; 10000])?;
    let at = now();
    let mut raw = vec![0; ms as usize * 500];
    let mut win = Window {
        mhz,
        ms,
        channel26: (mhz == 2480).then(|| {
            let settings = a.cfg.talkers.as_ref().unwrap();
            settings.fixed_channels().contains(&26) || settings.survey_enabled(receiver)
        }),
        at,
        ..Default::default()
    };
    let mut previous = 0;
    while previous < raw.len() {
        let end = (previous + 50000).min(raw.len());
        s.read_exact(&mut raw[previous..end])?;
        let hits = decode::batch(mhz, &raw[..end], previous, end == raw.len());
        previous = end;
        for hit in hits {
            let (id, meta, peer) = hit.address;
            let ble = id.contains(':');
            if !ble && win.channel26 == Some(false) {
                continue;
            }
            let t = at + hit.offset as u64 / 4000;
            let v = win.counts.entry(id.clone()).or_default();
            v.0 += 1;
            v.1 = t;
            *win.airtime_us.entry(id.clone()).or_default() += hit.us;
            if meta.is_some() {
                let mut slot = win.identity.remove(&id);
                merge(&mut slot, meta.as_deref(), ble);
                if let Some(value) = slot {
                    win.identity.insert(id.clone(), value);
                }
            }
            if let Some(dst) = peer {
                win.hops.entry(id.clone()).or_default().insert(dst, t);
            }
            a.live.lock().unwrap().seen(t, mhz, &id, meta, peer);
        }
    }
    Ok(win)
}
pub fn collect(a: &App, i: usize, tx: &Recorder) {
    let Some(cfg) = &a.cfg.talkers else { return };
    let result = collect_group(a, i, tx, cfg.plan(), true);
    a.radios[i].lock().unwrap().error = result.err().map(|e| e.to_string());
}
pub fn collect_group(
    a: &App,
    i: usize,
    tx: &Recorder,
    windows: impl IntoIterator<Item = (u16, u64)>,
    finish_round: bool,
) -> Result<()> {
    let state = &a.radios[i];
    let capture = |(mhz, ms)| {
        state.lock().unwrap().tuning = Some(mhz);
        let result = listen(a, &a.cfg.receiver[i], mhz, ms);
        state.lock().unwrap().finish_window(result.is_ok());
        let mut w = result.map_err(|e| anyhow::anyhow!("{mhz} MHz · {e}"))?;
        w.rx = Some(i);
        submit(tx, Recording::Listen(w));
        Ok(())
    };
    let fixed = windows.into_iter().try_for_each(capture);
    if finish_round {
        let extra = a.cfg.talkers.as_ref().and_then(|cfg| {
            cfg.next_survey(
                &a.cfg.receiver[i],
                &mut state.lock().unwrap().survey_channel,
            )
        });
        if let Some(window) = extra {
            // Always attempt the survey, retaining any earlier fixed-window error.
            return fixed.and(capture(window));
        }
    }
    fixed
}
#[derive(Default)]
struct Sender {
    count: usize,
    last: u64,
    windows: usize,
    meta: Option<String>,
}
fn summarize(rows: Vec<Window>) -> Value {
    let mut coverage = BTreeMap::<u16, u64>::new();
    let mut channel26_ms = 0;
    let mut senders = BTreeMap::<(u16, String), Sender>::new();
    let mut latest = 0;
    let mut sampled = BTreeMap::<usize, u64>::new();
    for w in rows {
        if let Some(i) = w.rx {
            *sampled.entry(i).or_default() += w.ms;
        }
        latest = latest.max(w.at + w.ms);
        *coverage.entry(w.mhz).or_default() += w.ms;
        // Before configurable dwell times, BLE-only visits lasted 500 ms
        // and shared visits lasted 3000 ms.
        if w.mhz == 2480 && w.channel26.unwrap_or(w.ms > 500) {
            channel26_ms += w.ms;
        }
        for (id, (n, t)) in w.counts {
            let mhz = if id.contains(':') { 0 } else { w.mhz };
            let identity = w.identity.get(&id);
            let s = senders.entry((mhz, id)).or_default();
            merge(&mut s.meta, identity.map(String::as_str), mhz == 0);
            s.count += n;
            s.last = s.last.max(t);
            s.windows += 1;
        }
    }
    let mut items = vec![];
    for ((fc, id), s) in senders {
        let ms = if fc == 0 {
            [2402, 2426, 2480]
                .iter()
                .filter_map(|k| coverage.get(k))
                .sum()
        } else if fc == 2480 {
            channel26_ms
        } else {
            coverage[&fc]
        };
        items.push(json!({"channel":if fc==0{0}else{(fc-2405)/5+11},"id":id,"ms":ms,"count":s.count,"last":s.last,"windows":s.windows,"meta":s.meta}));
    }
    json!({"sampled":sampled,"senders":items,"coverage":coverage,"channel26_ms":channel26_ms,"latest":latest})
}

#[derive(Deserialize)]
pub struct QueryOptions {
    minutes: u64,
    demo: Option<bool>,
}
pub async fn report(State(a): State<Shared>, Query(p): Query<QueryOptions>) -> Web {
    if !matches!(p.minutes, 5 | 60 | 1440) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let now = now();
    if p.demo.unwrap_or(false) {
        return Ok(Json(
            json!({"wifi":{"coverage":{"1":10000,"6":10000,"11":10000},"dropped":0},"audio":{"ms":30000,"tx":11000,"ack":9060,"at":now,"last_ack":now,"fresh":true},"receiver":"Demo receiver","coverage":{"2425":30000,"2475":30000,"2402":5000,"2426":5000,"2480":5000},"latest":now,"senders":[
   {"id":"02:00:00:00:00:01","wifi":"ap","ssid":"Garden Wi-Fi","channel":6,"ms":10000,"count":180,"data":82,"beacons":98,"retries":3,"last":now-3000,"windows":25},
   {"id":"02:00:00:00:00:02","wifi":"client","channel":6,"ms":10000,"count":42,"data":42,"beacons":0,"retries":5,"last":now-5000,"windows":11},
   {"id":"A132/8273","channel":15,"ms":30000,"count":76,"last":now-9000,"windows":10},
   {"id":"CAFE/180B","channel":25,"ms":30000,"count":9,"last":now-17000,"windows":4},
   {"id":"DE:00:00:00:00:01","channel":0,"ms":15000,"count":59,"last":now-3000,"windows":24}]}),
        ));
    }
    let after = now.saturating_sub(60000 * p.minutes);
    let audio_configured = a.cfg.audio.as_ref().is_some_and(|c| c.log.is_some());
    let audio = if audio_configured {
        a.db.lock()
            .unwrap()
            .audio_counts(after, now)
            .map_err(fail)?
    } else {
        Value::Null
    };
    let mut result = if let Some(cfg) = &a.cfg.talkers {
        let mut rows = a.db.lock().unwrap().listens(after).map_err(fail)?;
        // Only rank the selected networks, including when reusing history from
        // a different channel plan. Channel 26 and BLE 39 share 2480 MHz.
        if cfg.survey_receivers.is_empty() {
            let plan = cfg.plan();
            rows.retain(|w| plan.contains_key(&w.mhz));
        }
        if !cfg.channels().contains(&26) {
            for w in rows.iter_mut().filter(|w| w.mhz == 2480) {
                w.counts.retain(|id, _| id.contains(':'));
            }
        }
        let mut result = summarize(rows);
        result["channels"] = json!(cfg.channels());

        result["networks"] = json!(cfg.networks);
        result
    } else {
        json!({"senders":[],"coverage":{}})
    };
    result["audio"] = audio;
    result["audio_configured"] = json!(audio_configured);
    if let Some(cfg) = &a.cfg.wifi {
        let data = a.db.lock().unwrap().wifi(after).map_err(fail)?;
        // Cleanup may have run since the request began. Bound name visibility
        // by the retention edge at read time without shortening frame counts.
        let read_at = crate::now();
        let windows = data
            .iter()
            .map(|s| serde_json::from_str::<wifi::Window>(s))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| fail(e.into()))?;
        let wifi = wifi::summarize(
            windows.iter().filter(|w| cfg.channels.contains(&w.ch)),
            read_at,
            wifi::Period::History(after),
            result["senders"].as_array_mut().unwrap(),
        );
        result["wifi"] = wifi;
    }
    if a.cfg.talkers.is_some() || a.cfg.wifi.is_some() {
        result["radios"] = json!(a.listeners());
    }
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn omitted_channels_survey_the_band_and_an_empty_list_keeps_only_ble() {
        let survey: Settings = toml::from_str("networks = { ZHA = 15, Zigbee2MQTT = 25 }").unwrap();
        survey.validate(&crate::example()).unwrap();
        assert!(survey.channels().iter().copied().eq(11..=26));
        assert_eq!(survey.plan().len(), 18);
        assert!(survey.plan().values().all(|&ms| ms == 500));
        let ble: Settings = toml::from_str("channels = []").unwrap();
        assert_eq!(
            ble.plan(),
            BTreeMap::from([(2402, 500), (2426, 500), (2480, 500)])
        );
    }

    #[test]
    fn survey_rotates_once_per_receiver_without_repeating_fixed_windows() {
        let cfg = crate::example();
        let mut t: Settings = toml::from_str(
            r#"channels = [15, 25, 26]
               zigbee_dwell_ms = 500
               survey_receivers = ["Receiver B"]"#,
        )
        .unwrap();
        t.validate(&cfg).unwrap();
        let mut a = 0;
        let mut b = 0;
        assert_eq!(t.next_survey(&cfg.receiver[0], &mut a), None);
        assert_eq!(t.channels(), BAND);
        assert_eq!(t.plan().len(), 5);
        let cycle: Vec<_> = (11..=24)
            .filter(|&ch| ch != 15)
            .map(|ch| (2405 + 5 * (ch - 11), 500))
            .collect();
        for &window in cycle.iter().cycle().take(27) {
            assert_eq!(t.next_survey(&cfg.receiver[1], &mut b), Some(window));
        }
        t.survey_receivers.push(cfg.receiver[0].name.clone());
        assert_eq!(t.next_survey(&cfg.receiver[0], &mut a), Some(cycle[0]));
        assert_eq!(t.next_survey(&cfg.receiver[1], &mut b), Some(cycle[1]));
        t.channels = Some((11..=25).collect());
        assert_eq!(t.next_survey(&cfg.receiver[1], &mut b), None);
        t.channels = None;
        assert_eq!(t.next_survey(&cfg.receiver[0], &mut a), None);
        t.survey_receivers.push("missing".into());
        assert!(t.validate(&cfg).is_err());
    }

    #[test]
    fn phase_timing_defaults_and_limits() {
        let mut cfg = crate::example();
        let mut t: Settings = toml::from_str("channels = [15, 26]").unwrap();
        assert_eq!(
            t.plan(),
            BTreeMap::from([(2402, 500), (2425, 3000), (2426, 500), (2480, 3000)])
        );
        t.rounds = 0;
        cfg.talkers = Some(t);
        assert!(cfg.validate().is_err());
        cfg.talkers.as_mut().unwrap().rounds = 1;
        for ms in [499, 3001] {
            cfg.talkers.as_mut().unwrap().zigbee_dwell_ms = Some(ms);
            assert!(cfg.validate().is_err());
        }
    }

    #[test]
    fn channel26_rates_exclude_ble_only_visits_after_a_plan_change() {
        let visit = |ms, channel26| Window {
            mhz: 2480,
            ms,
            channel26,
            ..Default::default()
        };
        let mut shared = visit(500, Some(true));
        shared.counts.insert("AB12/0001".into(), (1, 1));
        shared.counts.insert("FF:01".into(), (1, 1));
        let j = summarize(vec![
            visit(500, None),
            visit(3000, None),
            visit(500, Some(false)),
            shared,
        ]);
        assert_eq!(j["channel26_ms"], 3500);
        assert_eq!(j["senders"][0]["ms"], 4500);
        assert_eq!(j["senders"][1]["ms"], 3500);
    }

    #[test]
    fn measured_time_includes_quiet_windows() {
        let mut db = Store::open(":memory:").unwrap();
        for (i, fc) in [2425, 2425, 2475, 2402, 2426, 2480].into_iter().enumerate() {
            let mut w = Window {
                mhz: fc,
                at: 10000 * i as u64 + 1,
                ms: 500,
                ..Default::default()
            };
            if i == 0 {
                w.counts.insert("AB12/FFFF".into(), (3, w.at));
            }
            if i == 3 || i == 4 {
                w.counts.insert("FF:01".into(), (2, w.at));
            }
            db.save_listen(&w).unwrap();
        }
        let j = summarize(db.listens(0).unwrap());
        assert_eq!(j["senders"][0]["ms"], 1500);
        assert_eq!(j["senders"][0]["count"], 4);
        assert_eq!(j["senders"][1]["ms"], 1000);
        assert_eq!(j["senders"][1]["count"], 3);
        assert_eq!(db.listens(40000).unwrap().len(), 2);
    }
}
