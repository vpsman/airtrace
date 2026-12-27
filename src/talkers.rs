//! Sample selected channels between each radio’s own sweeps. Persist one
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
    pub channels: Vec<u16>,
    #[serde(default)]
    pub networks: BTreeMap<String, u16>,
}
impl Settings {
    pub fn validate(&self, _cfg: &Config) -> Result<()> {
        ensure!(
            self.channels.len() <= 16
                && self
                    .channels
                    .iter()
                    .enumerate()
                    .all(|(i, c)| (11..=26).contains(c) && !self.channels[..i].contains(c)),
            "Use unique channels 11–26"
        );
        ensure!(
            self.networks
                .iter()
                .all(|(k, v)| matches!(k.as_str(), "ZHA" | "Zigbee2MQTT")
                    && self.channels.contains(v)),
            "Assign ZHA and Zigbee2MQTT to monitored channels"
        );
        Ok(())
    }
    fn plan(&self) -> BTreeMap<u16, u64> {
        let mut plan = BTreeMap::from([(2402, 500), (2426, 500), (2480, 500)]);
        for &ch in &self.channels {
            plan.insert(2405 + 5 * (ch - 11), 3000);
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
    pub at: u64,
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
fn listen(a: &App, addr: SocketAddr, mhz: u16, ms: u64) -> Result<Window> {
    let timeout = Duration::from_secs(2);
    let mut s = TcpStream::connect_timeout(&addr, timeout)?;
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
        at,
        ..Default::default()
    };
    let zigbee = mhz != 2480 || a.cfg.talkers.as_ref().unwrap().channels.contains(&26);
    let mut previous = 0;
    while previous < raw.len() {
        let end = (previous + 50000).min(raw.len());
        s.read_exact(&mut raw[previous..end])?;
        let hits = decode::batch(mhz, &raw[..end], previous, end == raw.len());
        previous = end;
        for (i, id, meta, peer) in hits {
            let ble = id.contains(':');
            if !ble && !zigbee {
                continue;
            }
            let t = at + i as u64 / 4000;
            let v = win.counts.entry(id.clone()).or_default();
            v.0 += 1;
            v.1 = t;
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
    let state = &a.radios[i];
    for (mhz, ms) in cfg.plan() {
        state.lock().unwrap().tuning = Some(mhz);
        match listen(a, a.cfg.receiver[i].address, mhz, ms) {
            Ok(mut w) => {
                w.rx = Some(i);
                submit(tx, Recording::Listen(w));
            }
            Err(e) => {
                let mut s = state.lock().unwrap();
                s.tuning = None;
                s.error = Some(format!("{mhz} MHz · {e}"));
                return;
            }
        }
    }
    let mut s = state.lock().unwrap();
    s.tuning = None;
    s.error = None;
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
    let mut senders = BTreeMap::<(u16, String), Sender>::new();
    let mut latest = 0;
    let mut sampled = BTreeMap::<usize, u64>::new();
    for w in rows {
        if let Some(i) = w.rx {
            *sampled.entry(i).or_default() += w.ms;
        }
        latest = latest.max(w.at + w.ms);
        *coverage.entry(w.mhz).or_default() += w.ms;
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
        } else {
            coverage[&fc]
        };
        items.push(json!({"channel":if fc==0{0}else{(fc-2405)/5+11},"id":id,"ms":ms,"count":s.count,"last":s.last,"windows":s.windows,"meta":s.meta}));
    }
    json!({"sampled":sampled,"senders":items,"coverage":coverage,"latest":latest})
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
        let plan = cfg.plan();
        rows.retain(|w| plan.contains_key(&w.mhz));
        if !cfg.channels.contains(&26) {
            for w in rows.iter_mut().filter(|w| w.mhz == 2480) {
                w.counts.retain(|id, _| id.contains(':'));
            }
        }
        let mut result = summarize(rows);
        result["channels"] = json!(cfg.channels);

        result["networks"] = json!(cfg.networks);
        result
    } else {
        json!({"senders":[],"coverage":{}})
    };
    result["audio"] = audio;
    result["audio_configured"] = json!(audio_configured);
    if let Some(cfg) = &a.cfg.wifi {
        let data = a.db.lock().unwrap().wifi(after).map_err(fail)?;
        let windows = data
            .iter()
            .map(|s| serde_json::from_str::<wifi::Window>(s))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| fail(e.into()))?;
        let wifi = wifi::summarize(
            windows.iter().filter(|w| cfg.channels.contains(&w.ch)),
            now,
            false,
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
