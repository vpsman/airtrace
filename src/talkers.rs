//! Sample selected channels during scheduled listening rounds. Persist one
//! summary per completed dwell, including quiet windows, never the stream.
use super::*;
use decode::bluetooth;
mod phase;
mod supplement;
use phase::EXTRA_MS;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpStream,
};
pub use supplement::PairedSurvey;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    // Read old configs without pinning all listening to a single radio.
    #[serde(rename = "receiver")]
    _legacy_receiver: Option<String>,
    channels: Option<Vec<u16>>,
    #[serde(default)]
    pub survey_receivers: Vec<String>,
    #[serde(default)]
    paired_survey: bool,
    #[serde(default = "one_round")]
    pub rounds: usize,
    zigbee_dwell_ms: Option<u64>,
    bluetooth_windows: Option<usize>,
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
    fn full_bluetooth_scan(&self) -> bool {
        self.bluetooth_windows == Some(76)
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
    // Spread receivers across the band. Every fixed or survey phase dwell
    // also listens for Bluetooth, so spend extra time only on other centres.
    fn bluetooth_plan(
        &self,
        i: usize,
        last_mhz: &mut u16,
        survey: Option<u16>,
        paired: bool,
    ) -> Vec<u16> {
        let fixed = self.plan();
        // Put compatible centres next to each other even for short rotations.
        // A survey removes only its own visit, never a neighbour's turn.
        let order = if paired {
            phase::pairs((2402..=2480).filter(|f| !fixed.contains_key(f)).collect())
                .into_iter()
                .flat_map(|(f, two)| std::iter::once(f).chain(two.then_some(f + 8)))
                .collect::<Vec<_>>()
        } else {
            (2402..=2480).collect()
        };
        let start = order
            .iter()
            .position(|f| f == last_mhz)
            .map_or((if paired { 36 } else { 37 }) * i, |n| n + 1);
        let mut plan = Vec::new();
        for n in 0..order.len() {
            if plan.len() == self.bluetooth_windows.unwrap_or(4) {
                break;
            }
            let mhz = order[(start + n) % order.len()];
            *last_mhz = mhz;
            if !fixed.contains_key(&mhz) && Some(mhz) != survey {
                plan.push(mhz);
            }
        }
        plan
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
        ensure!(
            self.bluetooth_windows.unwrap_or_default() <= 76,
            "talkers.bluetooth_windows must be 0..76"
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
    #[serde(default)]
    pub bluetooth_only: bool,
    // Second frequency in one shared wall-clock interval.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub simultaneous: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth: Option<bluetooth::Counts>,
    // Header-bearing access codes, by lower address part. Separate from
    // verified senders and subject to the existing 24-hour listen limit.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub classic_links: BTreeMap<u32, u64>,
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

impl Window {
    pub fn heard_ble_band(&self) -> bool {
        // Historical windows only ran the BLE decoder at primary centres.
        matches!(self.mhz, 2402 | 2426 | 2480)
            || (self.bluetooth.is_some() && bluetooth::channel(self.mhz).is_some())
    }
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
impl Window {
    fn add(&mut self, app: &App, start: live::Clock, hit: decode::Hit) {
        let (id, meta, peer) = hit.address;
        let ble = id.contains(':');
        if !ble && self.channel26 == Some(false) {
            return;
        }
        let offset = hit.offset as u64 / 4000;
        let t = start.wall + offset;
        let v = self.counts.entry(id.clone()).or_default();
        v.0 += 1;
        // On-board discoveries can arrive after later host-decoded hits.
        v.1 = v.1.max(t);
        *self.airtime_us.entry(id.clone()).or_default() += hit.us;
        if meta.is_some() {
            let mut slot = self.identity.remove(&id);
            merge(&mut slot, meta.as_deref(), ble);
            if let Some(value) = slot {
                self.identity.insert(id.clone(), value);
            }
        }
        if let Some(dst) = peer {
            self.hops.entry(id.clone()).or_default().insert(dst, t);
        }
        let at = live::Clock {
            wall: t,
            steady: start.steady + offset,
        };
        app.live.lock().unwrap().seen(at, self.mhz, &id, meta, peer);
    }
}

struct Listener<'a> {
    app: &'a App,
    i: usize,
    tx: &'a Recorder,
    session: phase::Session,
}
impl Listener<'_> {
    fn single(&mut self, mhz: u16, ms: u64, bluetooth_only: bool) -> Result<Vec<Window>> {
        let a = self.app;
        let receiver = &a.cfg.receiver[self.i];
        let win = self
            .session
            .capture(receiver, mhz, false, ms, |s, retryable| {
                let start = live::Clock::read();
                let at = start.wall;
                let mut win = Window {
                    rx: Some(self.i),
                    mhz,
                    ms,
                    bluetooth_only,
                    at,
                    channel26: (mhz == 2480).then(|| {
                        let settings = a.cfg.talkers.as_ref().unwrap();
                        settings.fixed_channels().contains(&26) || settings.survey_enabled(receiver)
                    }),
                    ..Default::default()
                };
                let mut raw = vec![0; ms as usize * 500];
                let mut survey = a.bluetooth.lock().unwrap().start(at);
                // Stage live events only on attempts that could be retried.
                let mut pending = Vec::new();
                let mut previous = 0;
                while previous < raw.len() {
                    let end = (previous + 50000).min(raw.len());
                    s.read_exact(&mut raw[previous..end])?;
                    let hits = decode::batch(
                        mhz,
                        &raw[..end],
                        previous,
                        end == raw.len(),
                        bluetooth_only,
                        &mut survey,
                    );
                    if retryable {
                        pending.extend(hits);
                    } else {
                        for hit in hits {
                            win.add(a, start, hit);
                        }
                    }
                    previous = end;
                }
                for hit in pending {
                    win.add(a, start, hit);
                }
                win.classic_links = survey.activity();
                win.bluetooth = Some(a.bluetooth.lock().unwrap().finish(survey));
                Ok(win)
            })?;
        Ok(vec![win])
    }

    fn pair(&mut self, low: u16) -> Result<(Vec<Window>, [Vec<u8>; 2])> {
        let a = self.app;
        let receiver = &a.cfg.receiver[self.i];
        let (
            start,
            phase::Pair {
                raw,
                power,
                discovery,
            },
        ) = self
            .session
            .capture(receiver, low + 4, true, EXTRA_MS, |s, _| {
                Ok((live::Clock::read(), phase::read_pair(s)?))
            })?;
        let at = start.wall;
        if discovery.is_some() {
            a.radios[self.i].lock().unwrap().passive_fhs += 1;
        }
        let [mut left, mut right] = [low, low + 8].map(|mhz| {
            let mut survey = a.bluetooth.lock().unwrap().start(at);
            survey.track_codes();
            let data = &raw[usize::from(mhz != low)];
            let mut hits = decode::batch(mhz, data, 0, true, true, &mut survey);
            if let Some(lanes) = &discovery {
                for &(offset, mac) in &lanes[usize::from(mhz != low)] {
                    survey.merge_remote(&mut hits, offset, &mac);
                }
            }
            (mhz, survey, hits)
        });
        left.1.reject_mirrors(&mut right.1, &power);
        left.2.retain(|hit| left.1.keep(hit));
        right.2.retain(|hit| right.1.keep(hit));
        let windows = [left, right]
            .into_iter()
            .map(|(mhz, survey, hits)| {
                let mut w = Window {
                    rx: Some(self.i),
                    mhz,
                    ms: EXTRA_MS,
                    bluetooth_only: true,
                    at,
                    simultaneous: mhz != low,
                    classic_links: survey.activity(),
                    bluetooth: Some(a.bluetooth.lock().unwrap().finish(survey)),
                    ..Default::default()
                };
                for hit in hits {
                    w.add(a, start, hit);
                }
                w
            })
            .collect();
        Ok((windows, raw))
    }

    fn visit(&mut self, mhz: u16, ms: u64, bluetooth_only: bool, paired: bool) -> Result<()> {
        let state = &self.app.radios[self.i];
        {
            let mut r = state.lock().unwrap();
            r.tuning = Some(mhz);
            r.paired_mhz = paired.then_some(mhz + 8);
            r.bluetooth_only = bluetooth_only;
        }
        let result = if paired {
            self.pair(mhz).map(|(windows, raw)| (windows, Some(raw)))
        } else {
            self.single(mhz, ms, bluetooth_only)
                .map(|windows| (windows, None))
        };
        {
            let mut r = state.lock().unwrap();
            r.phase_reused += std::mem::take(&mut self.session.reused);
            r.phase_retries += std::mem::take(&mut self.session.retries);
            if paired {
                if result.is_ok() {
                    r.phase_pairs += 1;
                } else {
                    r.pair_fallbacks += 1;
                }
            }
            r.finish_window(result.is_ok());
        }
        let (windows, raw) = result.map_err(|e| anyhow::anyhow!("{mhz} MHz · {e}"))?;
        submit(self.tx, Recording::Listen(windows));
        if let (Ok(Some(survey)), Some(raw)) = (&self.app.paired_survey, raw) {
            survey.offer(self.i, mhz, raw);
        }
        Ok(())
    }

    fn bluetooth(&mut self, cfg: &Settings, survey: Option<u16>) -> Result<()> {
        let configured = self.app.cfg.receiver[self.i].phase_pairs;
        let cursor = &self.app.radios[self.i];
        let (plan, mut paired) = {
            let mut radio = cursor.lock().unwrap();
            let plan =
                cfg.bluetooth_plan(self.i, &mut radio.bluetooth_last_mhz, survey, configured);
            // After a cutoff keep the same rotation, but visit it in order.
            // Re-pairing could move the next centre behind the same failures.
            (
                plan,
                configured && !std::mem::take(&mut radio.bluetooth_recovering),
            )
        };
        let mut visits = if paired {
            phase::pairs(plan)
        } else {
            plan.into_iter().map(|f| (f, false)).collect()
        };
        let mut result = Ok(());
        let mut failed_last = false;
        let full = cfg.full_bluetooth_scan();
        for n in 0..visits.len() {
            if paired && self.app.radios.len() > 1 {
                let mut busy = Vec::new();
                for (i, state) in self.app.radios.iter().enumerate() {
                    if i != self.i {
                        let radio = state.lock().unwrap();
                        busy.extend(radio.tuning);
                        busy.extend(radio.paired_mhz);
                    }
                }
                phase::avoid_overlap(&mut visits[n..], &busy, full);
            }
            let (mhz, two) = visits[n];
            if let Some(low) = phase::pair_low(mhz, two, full).filter(|_| paired) {
                match self.visit(low, EXTRA_MS, true, true) {
                    Ok(()) => {
                        failed_last = false;
                        continue;
                    }
                    Err(e) => {
                        eprintln!(
                            "Receiver {} paired phase failed, using single centres: {e}",
                            self.i
                        );
                        paired = false;
                    }
                }
            }
            // A bad centre must not starve the rest of a repeating plan.
            // Bound the delay on a disconnected receiver to two failed singles.
            for f in std::iter::once(mhz).chain(two.then_some(mhz + 8)) {
                let visit = self.visit(f, EXTRA_MS, true, false);
                let failed = visit.is_err();
                result = result.and(visit);
                if failed && failed_last {
                    // Resume after the last attempt, even when the plan
                    // spanned the entire band and wrapped to its start.
                    let mut radio = cursor.lock().unwrap();
                    radio.bluetooth_last_mhz = f;
                    radio.bluetooth_recovering = configured;
                    return result;
                }
                failed_last = failed;
            }
        }
        result
    }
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
    let mut listener = Listener {
        app: a,
        i,
        tx,
        session: phase::Session::default(),
    };
    let mut result = Ok(());
    let fixed: Vec<_> = windows.into_iter().collect();
    if let Some(&(first, _)) = fixed.first() {
        // Each fixed group starts on a different primary BLE frequency.
        // A persistent fault must not hide healthy channels later in the group.
        let radio = &a.radios[i];
        let start = radio
            .lock()
            .unwrap()
            .fixed_resume
            .remove(&first)
            .unwrap_or(0);
        let mut failed_last = false;
        for n in 0..fixed.len() {
            let index = (start + n) % fixed.len();
            let (mhz, ms) = fixed[index];
            let visit = listener.visit(mhz, ms, false, false);
            let failed = visit.is_err();
            result = result.and(visit);
            if failed && failed_last {
                radio
                    .lock()
                    .unwrap()
                    .fixed_resume
                    .insert(first, (index + 1) % fixed.len());
                break;
            }
            failed_last = failed;
        }
    }
    if finish_round {
        let cfg = a.cfg.talkers.as_ref().unwrap();
        let extra = cfg.next_survey(
            &a.cfg.receiver[i],
            &mut a.radios[i].lock().unwrap().survey_channel,
        );
        if let Some((mhz, ms)) = extra {
            result = result.and(listener.visit(mhz, ms, false, false));
        }
        // The extra centres are an independent group. Keep the earlier
        // error visible even if the Bluetooth rotation succeeds.
        return result.and(listener.bluetooth(cfg, extra.map(|w| w.0)));
    }
    result
}
#[derive(Default)]
struct Sender {
    count: usize,
    last: u64,
    windows: usize,
    meta: Option<String>,
}
fn summarize(db: &Store, after: u64, cfg: &Settings) -> Result<Value> {
    let mut coverage = BTreeMap::<u16, u64>::new();
    let mut channel26_ms = 0;
    let mut ble_ms = 0;
    let mut classic_ms = 0;
    let mut links = BTreeMap::<u32, (u64, u64)>::new();
    #[derive(Default, Serialize)]
    struct Channel {
        ms: u64,
        #[serde(flatten)]
        counts: bluetooth::Counts,
    }
    let mut bluetooth = BTreeMap::<u16, Channel>::new();
    let mut senders = BTreeMap::<(u16, String), Sender>::new();
    let mut latest = 0;
    let mut sampled = BTreeMap::<usize, u64>::new();
    let plan = cfg.plan();
    let channel26 = cfg.channels().contains(&26);
    db.visit_listens(after, |mut w| {
        // Only rank selected Zigbee networks. Keep Bluetooth history when
        // the plan changes, including BLE 39 on the shared channel 26.
        if cfg.survey_receivers.is_empty() && !plan.contains_key(&w.mhz) {
            if w.bluetooth.is_none() {
                return;
            }
            w.bluetooth_only = true;
        }
        if w.bluetooth_only || (w.mhz == 2480 && !channel26) {
            w.counts.retain(|id, _| id.contains(':'));
        }
        if let Some(i) = w.rx.filter(|_| !w.simultaneous) {
            *sampled.entry(i).or_default() += w.ms;
        }
        latest = latest.max(w.at + w.ms);
        if w.heard_ble_band() {
            ble_ms += w.ms;
        }
        for (lap, count) in w.classic_links {
            let entry = links.entry(lap).or_default();
            entry.0 += count;
            entry.1 = entry.1.max(w.at);
        }
        if let Some(bt) = w.bluetooth {
            classic_ms += w.ms;
            let row = bluetooth.entry(w.mhz).or_default();
            row.ms += w.ms;
            row.counts.classic += bt.classic;
            row.counts.advertising += bt.advertising;
            row.counts.requests += bt.requests;
            row.counts.data += bt.data;
        }
        if !w.bluetooth_only {
            *coverage.entry(w.mhz).or_default() += w.ms;
        }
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
    })?;
    let mut items = vec![];
    for ((fc, id), s) in senders {
        let classic = id.strip_prefix(bluetooth::CLASSIC_PREFIX);
        let ms = if classic.is_some() {
            classic_ms
        } else if fc == 0 {
            ble_ms
        } else if fc == 2480 {
            channel26_ms
        } else {
            coverage[&fc]
        };
        let mut row = json!({"channel":if fc==0{0}else{(fc-2405)/5+11},"id":classic.unwrap_or(&id),"ms":ms,"count":s.count,"last":s.last,"windows":s.windows,"meta":s.meta});
        if classic.is_some() {
            row["band"] = json!("classic");
        }
        items.push(row);
    }
    Ok(
        json!({"classic_links":links,"bluetooth":bluetooth,"ble_ms":ble_ms,"sampled":sampled,"senders":items,"coverage":coverage,"channel26_ms":channel26_ms,"latest":latest}),
    )
}

// Share only phase history. Wi-Fi names, audio, receiver health and retained
// Classic identities still come from the current request.
pub type DayCache = Arc<tokio::sync::Mutex<Option<(u64, Value)>>>;

async fn phase_summary(a: Shared, at: u64, minutes: u64) -> Result<Value> {
    let cache = if minutes == 1440 {
        let cache = a.day_listens.clone().lock_owned().await;
        if let Some((_, summary)) = cache
            .as_ref()
            .filter(|(created, _)| at.abs_diff(*created) < 60_000)
        {
            return Ok(summary.clone());
        }
        Some(cache)
    } else {
        None
    };
    // Keep the scan off both the async executor and the recorder's connection.
    // The worker owns the guard even if the requesting tab closes mid-scan.
    tokio::task::spawn_blocking(move || {
        let cfg = a.cfg.talkers.as_ref().unwrap();
        let after = at.saturating_sub(60_000 * minutes);
        let summary = if a.cfg.database == ":memory:" {
            summarize(&a.db.lock().unwrap(), after, cfg)?
        } else {
            let reader = Store(rusqlite::Connection::open_with_flags(
                &a.cfg.database,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?);
            summarize(&reader, after, cfg)?
        };
        if let Some(mut cache) = cache {
            *cache = Some((at, summary.clone()));
        }
        Ok(summary)
    })
    .await?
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
        let mut result = phase_summary(a.clone(), now, p.minutes)
            .await
            .map_err(fail)?;
        result["channels"] = json!(cfg.channels());
        let cutoff = now.saturating_sub(a.cfg.retention_days * 86_400_000);
        result["classic_known"] =
            json!(a.db.lock().unwrap().classic_known(cutoff).map_err(fail)?);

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
            windows.iter(),
            read_at,
            wifi::Period::History(after, cfg),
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
        let mut db = Store::open(":memory:").unwrap();
        db.save_listens(&[
            visit(500, None),
            visit(3000, None),
            visit(500, Some(false)),
            shared,
        ])
        .unwrap();
        let j = summarize(&db, 0, &toml::from_str("").unwrap()).unwrap();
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
        let j = summarize(&db, 0, &toml::from_str("").unwrap()).unwrap();
        assert_eq!(j["senders"][0]["ms"], 1500);
        assert_eq!(j["senders"][0]["count"], 4);
        assert_eq!(j["senders"][1]["ms"], 1000);
        assert_eq!(j["senders"][1]["count"], 3);
        assert_eq!(db.listens(40000).unwrap().len(), 2);
    }

    #[test]
    fn bluetooth_rotation_covers_every_centre_and_reuses_shared_windows() {
        let mut t: Settings = toml::from_str("channels = [15,25]").unwrap();
        let mut visited = t.plan();
        let mut cursor = 0;
        for _ in 0..19 {
            let extra = t.bluetooth_plan(0, &mut cursor, Some(2410), false);
            assert_eq!(extra.len(), 4);
            for f in extra {
                assert!(!t.plan().contains_key(&f) && f != 2410);
                visited.insert(f, 100);
            }
        }
        visited.insert(2410, 500);
        assert!(visited.keys().copied().eq(2402..=2480));
        let mut channels: Vec<_> = visited
            .keys()
            .filter_map(|&f| bluetooth::channel(f))
            .collect();
        channels.sort();
        assert!(channels.into_iter().eq(0..40));
        t.bluetooth_windows = Some(76);
        assert_eq!(t.bluetooth_plan(1, &mut cursor, None, false).len(), 74);
        t.bluetooth_windows = Some(77);
        assert!(t.validate(&crate::example()).is_err());
        t.bluetooth_windows = Some(0);
        assert!(t.bluetooth_plan(1, &mut cursor, None, false).is_empty());
    }

    #[test]
    fn paired_rounds_cover_each_location_independently() {
        let mut t: Settings = toml::from_str("channels = [15,25]").unwrap();
        let mut first = None;
        for receiver in 0..2 {
            let mut cursor = 0;
            let mut seen = t.plan();
            for _ in 0..19 {
                for f in t.bluetooth_plan(receiver, &mut cursor, None, true) {
                    seen.insert(f, 100);
                }
            }
            assert!(seen.keys().copied().eq(2402..=2480));
            t.bluetooth_windows = Some(76);
            let visits = phase::pairs(t.bluetooth_plan(receiver, &mut cursor, None, true));
            assert_ne!(first, Some(visits[0]));
            first = Some(visits[0]);
            let mut full = t.plan();
            for &(f, pair) in &visits {
                assert!(full.insert(f, 100).is_none());
                if pair {
                    assert!(full.insert(f + 8, 100).is_none());
                }
            }
            assert!(full.keys().copied().eq(2402..=2480));
            assert_eq!(visits.len(), 38);
            assert_eq!(visits.iter().filter(|(_, paired)| *paired).count(), 36);
            t.bluetooth_windows = None;
        }
    }

    #[test]
    fn bluetooth_windows_preserve_historical_coverage_and_zigbee_rates() {
        let mut db = Store::open(":memory:").unwrap();
        for (i, (mhz, ms, extra)) in [
            (2410, 500, false),
            (2410, 100, true),
            (2403, 100, true),
            (2402, 500, false),
        ]
        .into_iter()
        .enumerate()
        {
            let mut w = Window {
                mhz,
                ms,
                at: 1000 * i as u64,
                bluetooth_only: extra,
                bluetooth: extra.then(bluetooth::Counts::default),
                ..Default::default()
            };
            if i == 0 {
                w.counts.insert("A123/4567".into(), (1, 1));
            }
            if i == 1 {
                w.counts.insert("FF:01".into(), (1, 1001));
            }
            db.save_listen(&w).unwrap();
        }
        let report = summarize(&db, 0, &toml::from_str("").unwrap()).unwrap();
        assert_eq!(report["ble_ms"], 600);
        assert_eq!(report["senders"][0]["ms"], 600);
        assert_eq!(report["senders"][1]["ms"], 500);
        assert_eq!(report["bluetooth"]["2410"]["ms"], 100);
        assert_eq!(report["coverage"]["2410"], 500);
        assert!(report["coverage"].get("2403").is_none());
        for (band, ms) in [("ble", 600), ("zigbee", 500)] {
            assert_eq!(
                db.0.query_row("SELECT sum(ms) FROM airtime WHERE band=?", [band], |r| r
                    .get::<_, u64>(0))
                    .unwrap(),
                ms
            );
        }
    }
}
