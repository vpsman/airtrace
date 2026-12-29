//! Volatile, bounded progress for Monitor. Snapshots let a slow browser
//! reconnect without delaying a receiver or replaying queued events.
use super::*;
use axum::response::sse::{Event, Sse};
use std::collections::{BTreeMap, VecDeque};

// Monitor uses the full retention window. Topology and earlier clients use one minute.
pub const SENDER_MS: u64 = 300_000;
pub const ACTIVITY_MS: u64 = 60_000;
// One extra minute seeds the left edge of Monitor's trailing-minute line.
// These samples cannot bring back a sender or contribute to its count.
pub const TRACE_MS: u64 = SENDER_MS + ACTIVITY_MS;
const MESH_MS: u64 = 86_400_000;

// Timestamp volatile captures and snapshots on the same continuous clock.
// Wall time is still used for recordings, mesh data and API timestamps.
#[derive(Clone, Copy)]
pub struct Clock {
    pub wall: u64,
    pub steady: u64,
}

// Use a clock that includes sleep so old captures cannot return as fresh
// frames when a collector wakes up. The clock names differ by platform.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn ticks_ms() -> u64 {
    use rustix::time::{clock_gettime, ClockId};
    #[cfg(target_os = "linux")]
    let t = clock_gettime(ClockId::Boottime);
    #[cfg(target_os = "macos")]
    let t = clock_gettime(ClockId::Monotonic);
    t.tv_sec as u64 * 1000 + t.tv_nsec as u64 / 1_000_000
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn ticks_ms() -> u64 {
    static START: std::sync::LazyLock<Instant> = std::sync::LazyLock::new(Instant::now);
    START.elapsed().as_millis() as u64
}

impl Clock {
    pub fn read() -> Self {
        static ORIGIN: std::sync::LazyLock<(u64, u64)> =
            std::sync::LazyLock::new(|| (ticks_ms(), now()));
        let (start, epoch) = *ORIGIN;
        let steady = epoch + (ticks_ms() - start);
        Self {
            wall: now(),
            steady,
        }
    }

    pub fn wall_at(self, steady: u64) -> u64 {
        self.wall
            .saturating_add_signed(steady as i64 - self.steady as i64)
    }

    pub fn steady_at(self, wall: u64) -> u64 {
        self.steady
            .saturating_add_signed(wall as i64 - self.wall as i64)
    }
}

// Stored history and fixed-time fixtures already use a single time base.
impl From<u64> for Clock {
    fn from(t: u64) -> Self {
        Self { wall: t, steady: t }
    }
}

// The oldest fraction of Monitor's five minutes can fall in clock bucket
// 300. Keep it there until the exact timestamp expires, so it never jumps
// back into bucket 299. Earlier clients still use elapsed whole seconds.
pub fn activity_bucket(t: u64, at: u64, activity_ms: u64) -> u64 {
    if activity_ms == SENDER_MS {
        (t / 1000).saturating_sub(at / 1000)
    } else {
        t.saturating_sub(at) / 1000
    }
}

// Keep one timestamp per short address and per attempted hop, independently
// of the small frame buffer used for activity. Keys include channel and PAN.
#[derive(Default)]
struct MeshNode {
    last: u64,
    hops: BTreeMap<u16, u64>,
}

#[derive(Default)]
struct Mesh {
    channels: BTreeMap<u16, BTreeMap<String, MeshNode>>,
    pruned: u64,
}

impl Mesh {
    fn observe(&mut self, mhz: u16, id: &str, at: u64, peer: Option<u16>) {
        if id.len() != 9 || id.as_bytes()[4] != b'/' || id.starts_with("FFFF/") {
            return;
        }
        if at.saturating_sub(self.pruned) >= 60_000 {
            for nodes in self.channels.values_mut() {
                nodes.retain(|_, node| {
                    node.hops.retain(|_, t| at.saturating_sub(*t) < MESH_MS);
                    at.saturating_sub(node.last) < MESH_MS
                });
            }
            self.pruned = at;
        }
        let node = self
            .channels
            .entry(11 + (mhz - 2405) / 5)
            .or_default()
            .entry(id.into())
            .or_default();
        node.last = node.last.max(at);
        if let Some(dst) = peer {
            let t = node.hops.entry(dst).or_default();
            *t = (*t).max(at);
        }
    }

    fn include<'a>(&'a self, now: u64, rows: &mut BTreeMap<(u16, &'a str), Recent>) {
        let recent = |at: u64| now.saturating_sub(at) < MESH_MS;
        for (&channel, nodes) in &self.channels {
            let mut include = |id: &'a str, last: u64, hop: Option<(u16, u64)>| {
                let row = rows.entry((channel, id)).or_default();
                row.mhz = 2405 + (channel - 11) * 5;
                row.last = row.last.max(last);
                if let Some((dst, at)) = hop {
                    row.peers.insert(dst, at);
                }
            };
            for (id, node) in nodes {
                if !recent(node.last) {
                    continue;
                }
                if id.ends_with("/0000") {
                    include(id, node.last, None);
                }
                for (&dst, &at) in &node.hops {
                    if !recent(at) {
                        continue;
                    }
                    let address = format!("{}/{dst:04X}", &id[..4]);
                    // Require an independently heard transmitter on this PAN.
                    let Some((other, heard)) = nodes.get_key_value(&address) else {
                        continue;
                    };
                    if !recent(heard.last) {
                        continue;
                    }
                    include(id, node.last, Some((dst, at)));
                    include(other, heard.last, None);
                }
            }
        }
    }
}

#[derive(Default)]
pub struct Radio {
    pub start: u64,
    pub bins: Vec<i8>,
    pub wideband: bool,
    pub scanning: bool,
    pub tuning: Option<u16>,
    pub window_completed: bool,
    pub survey_channel: u16,
    // Resume a cut-short fixed group independently of the other groups.
    pub fixed_resume: BTreeMap<u16, usize>,
    pub bluetooth_last_mhz: u16,
    pub bluetooth_recovering: bool,
    pub bluetooth_only: bool,
    pub paired_mhz: Option<u16>,
    pub phase_reused: u64,
    pub phase_retries: u64,
    pub phase_pairs: u64,
    pub passive_fhs: u64,
    pub pair_fallbacks: u64,
    pub error: Option<String>,
    pub wifi_error: Option<String>,
    pub health: Health,
}

impl App {
    pub fn health(&self) -> Vec<Health> {
        self.radios
            .iter()
            .map(|s| s.lock().unwrap().health.clone())
            .collect()
    }
    pub fn listeners(&self) -> Vec<Value> {
        self.radios
            .iter()
            .enumerate()
            .map(|(i, s)| s.lock().unwrap().status(self, i))
            .collect()
    }
}
impl Radio {
    pub fn finish_window(&mut self, success: bool) {
        self.tuning = None;
        self.paired_mhz = None;
        self.bluetooth_only = false;
        if success {
            // Even a quiet window confirms the receiver is responding.
            self.window_completed = true;
            self.health.connected = true;
        } else if self.health.error.is_some() && !self.window_completed {
            // A failed spectrum and a failed listen are enough to report an
            // outage. A later success can still restore connectivity.
            self.health.connected = false;
        }
    }

    fn status(&self, a: &App, i: usize) -> Value {
        json!({"start":self.start,"wideband":self.wideband,"scanning":self.scanning,"tuning":self.tuning,"bluetooth_only":self.bluetooth_only,
            "paired_mhz":self.paired_mhz,"phase_reused":self.phase_reused,"phase_retries":self.phase_retries,
            "phase_pairs":self.phase_pairs,"passive_fhs":self.passive_fhs,"pair_fallbacks":self.pair_fallbacks,"error":self.error.as_ref().or(self.wifi_error.as_ref()),"wifi_error":self.wifi_error,
            "receiver":a.cfg.receiver[i].name,"connected":self.health.connected,
            "enabled":a.cfg.talkers.is_some() || a.cfg.wifi.as_ref().is_some_and(|w|w.enabled(&a.cfg.receiver[i]))})
    }
}

#[derive(Default)]
pub struct Live {
    heard: VecDeque<Seen>,
    mesh: Mesh,
    audio: VecDeque<audio::Interval>,
    pub wifi: VecDeque<Arc<wifi::Window>>,
    pub wifi_cutoff: u64,
}
#[derive(Default)]
struct Recent {
    count: usize,
    last: u64,
    mhz: u16,
    meta: Option<String>,
    history: BTreeMap<u64, u32>,
    prior: BTreeMap<u64, u32>,
    peers: BTreeMap<u16, u64>,
}
struct Seen {
    at: u64,
    mhz: u16,
    id: String,
    meta: Option<String>,
    peer: Option<u16>,
}
impl Live {
    pub fn restore_mesh(&mut self, db: &Store, channels: &[u16], t: u64) -> Result<()> {
        db.visit_listens(t.saturating_sub(MESH_MS + 3000), |w| {
            if !channels.iter().any(|&ch| 2405 + (ch - 11) * 5 == w.mhz) {
                return;
            }
            for (id, (_, last)) in &w.counts {
                self.mesh.observe(w.mhz, id, *last, None);
                if let Some(hops) = w.hops.get(id) {
                    for (&dst, &at) in hops {
                        self.mesh.observe(w.mhz, id, at, Some(dst));
                    }
                }
            }
        })
    }

    pub fn audio_interval(&mut self, interval: &audio::Interval) {
        // At one sample every two seconds this covers the trace and its lead-in.
        if self.audio.len() >= 180 {
            self.audio.pop_front();
        }
        self.audio.push_back(*interval);
    }

    fn audio_report(&self, clock: impl Into<Clock>, activity_ms: u64) -> Value {
        let clock = clock.into();
        let t = clock.steady;
        let mut ms = 0;
        let mut tx = 0;
        let mut ack = 0;
        let mut latest = None;
        let mut last_ack = None;
        let mut history = Vec::new();
        let mut prior = Vec::new();
        // Same whole-interval rule as the Devices report. Plot each delta
        // at its actual completion time, without inventing packet times.
        for w in &self.audio {
            if w.at > t {
                continue;
            }
            if t - w.at >= SENDER_MS {
                if activity_ms == SENDER_MS && t - w.at < TRACE_MS {
                    prior.push([activity_bucket(t, w.at, activity_ms), w.tx, w.ack]);
                }
                continue;
            }
            latest = Some(clock.wall_at(w.at));
            if w.ack > 0 {
                last_ack = Some(clock.wall_at(w.at));
            }
            let complete = w.at.saturating_sub(w.ms) >= t.saturating_sub(activity_ms);
            if complete {
                ms += w.ms;
                tx += w.tx;
                ack += w.ack;
            }
            // Monitor keeps the completion dot until it moves into prior,
            // even when the interval has just left the whole-interval total.
            if complete || activity_ms == SENDER_MS {
                history.push([activity_bucket(t, w.at, activity_ms), w.tx, w.ack]);
            }
        }
        let Some(at) = latest else {
            return Value::Null;
        };
        let mut report = json!({"at":at,"last_ack":last_ack,"ms":ms,"tx":tx,"ack":ack,
            "fresh": clock.wall.saturating_sub(at) < 10_000,"history":history});
        if !prior.is_empty() {
            report["prior"] = json!(prior);
        }
        report
    }

    pub fn seen(
        &mut self,
        at: impl Into<Clock>,
        mhz: u16,
        id: &str,
        meta: Option<String>,
        peer: Option<u16>,
    ) {
        let at = at.into();
        self.mesh.observe(mhz, id, at.wall, peer);
        let at = at.steady;
        // Keep the same per-minute headroom for all six minutes of the trace.
        while self.heard.len() >= 6 * 8192
            || self
                .heard
                .front()
                .is_some_and(|h| at.saturating_sub(h.at) >= TRACE_MS)
        {
            self.heard.pop_front();
        }
        self.heard.push_back(Seen {
            at,
            mhz,
            id: id.into(),
            meta,
            peer,
        });
    }
    fn senders(&self, clock: impl Into<Clock>, topology: bool, activity_ms: u64) -> Vec<Value> {
        let clock = clock.into();
        let t = clock.steady;
        let mut senders = BTreeMap::<(u16, &str), Recent>::new();
        for h in &self.heard {
            let Some(age) = t.checked_sub(h.at) else {
                continue;
            };
            if age >= TRACE_MS || (age >= SENDER_MS && activity_ms != SENDER_MS) {
                continue;
            }
            let channel = if h.id.contains(':') {
                0
            } else {
                11 + (h.mhz - 2405) / 5
            };
            let v = senders.entry((channel, &h.id)).or_default();
            let bucket = activity_bucket(t, h.at, activity_ms);
            if age >= SENDER_MS {
                *v.prior.entry(bucket).or_default() += 1;
                continue;
            }
            if age < activity_ms {
                v.count += 1;
                *v.history.entry(bucket).or_default() += 1;
            }
            let at = clock.wall_at(h.at);
            if at >= v.last {
                v.last = at;
                v.mhz = h.mhz
            }
            if let Some(dst) = h.peer {
                let last = v.peers.entry(dst).or_default();
                *last = (*last).max(at);
            }
            talkers::merge(&mut v.meta, h.meta.as_deref(), channel == 0);
        }
        // Remove prior-only addresses before resolving any peer links.
        senders.retain(|_, v| v.mhz != 0);
        if topology {
            self.mesh.include(clock.wall, &mut senders);
        }
        let mut rows: Vec<_> = senders.iter().collect();
        rows.sort_by_key(|(_, v)| std::cmp::Reverse(v.last));
        // Names, filters and ranking are browser-local. Include quiet senders.
        rows.into_iter()
            .map(|(&(channel, id), v)| {
                let mut row = json!({
                    "id":id, "channel":channel, "count":v.count, "last":v.last,
                    "mhz":v.mhz, "meta":v.meta, "history":v.history.iter().collect::<Vec<_>>()
                });
                if !v.prior.is_empty() {
                    row["prior"] = json!(v.prior.iter().collect::<Vec<_>>());
                }
                if let Some(address) = id.strip_prefix(decode::bluetooth::CLASSIC_PREFIX) {
                    row["id"] = json!(address);
                    row["band"] = json!("classic");
                }
                // Only expose destinations independently heard on this PAN and
                // channel. A sender can outlive any one of its recorded hops.
                if !v.peers.is_empty() {
                    let pan = id.split('/').next().unwrap();
                    let peers: Vec<_> = v
                        .peers
                        .iter()
                        .filter_map(|(dst, at)| {
                            let address = format!("{pan}/{dst:04X}");
                            senders
                                .contains_key(&(channel, address.as_str()))
                                .then(|| (format!("{dst:04X}"), at))
                        })
                        .collect();
                    if !peers.is_empty() {
                        row["peers"] = json!(peers);
                    }
                }
                row
            })
            .collect()
    }
}

#[derive(Deserialize)]
pub struct LiveQuery {
    interval_ms: Option<u64>,
    activity_s: Option<u64>,
    #[serde(default)]
    topology: bool,
}

pub async fn stream(
    State(a): State<Shared>,
    Query(query): Query<LiveQuery>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, std::convert::Infallible>>> {
    let mut timer = tokio::time::interval(Duration::from_millis(
        query.interval_ms.unwrap_or(250).clamp(250, 10_000),
    ));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let topology = query.topology;
    let activity_ms = if !topology && query.activity_s == Some(SENDER_MS / 1000) {
        SENDER_MS
    } else {
        ACTIVITY_MS
    };
    Sse::new(futures_util::stream::unfold(
        (a, timer),
        move |(a, mut timer)| async move {
            timer.tick().await;
            let mut bins = Vec::new();
            let mut radios = Vec::new();
            for (i, r) in a.radios.iter().enumerate() {
                let r = r.lock().unwrap();
                bins.push(r.bins.clone());
                radios.push(r.status(&a, i));
            }
            let (clock, mut senders, windows, cutoff, audio) = {
                let live = a.live.lock().unwrap();
                let clock = Clock::read();
                (
                    clock,
                    live.senders(clock, topology, activity_ms),
                    live.wifi.clone(),
                    live.wifi_cutoff,
                    live.audio_report(clock, activity_ms),
                )
            };
            let wifi = wifi::summarize(
                windows.iter().map(Arc::as_ref),
                clock,
                wifi::Period::Live(cutoff, activity_ms),
                &mut senders,
            );
            let cfg = a.cfg.talkers.as_ref();
            let mut body = json!({"now":clock.wall,"radios":radios,"bins":bins,"senders":senders,"wifi":wifi,"audio":audio,
                "networks":cfg.map(|c|&c.networks)});
            if activity_ms == SENDER_MS {
                body["monotonic_ms"] = json!(clock.steady);
            }
            Some((Ok(Event::default().data(body.to_string())), (a, timer)))
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_windows_confirm_outages_and_recovery() {
        let mut radio = Radio::default();
        radio.health.connected = true;
        radio.finish_window(false);
        assert!(radio.health.connected); // The spectrum scan succeeded.

        radio.health.error = Some("scan failed".into());
        radio.finish_window(false);
        assert!(!radio.health.connected);
        radio.finish_window(true);
        assert!(radio.health.connected);
        radio.finish_window(false);
        assert!(radio.health.connected && radio.window_completed);
        assert_eq!(radio.health.error.as_deref(), Some("scan failed"));
    }

    #[test]
    fn audio_uses_complete_intervals_and_expires() {
        let mut live = Live::default();
        for (at, ack) in [(42000, 7), (44000, 0), (102000, 4)] {
            live.audio_interval(&audio::Interval {
                at,
                ms: 2000,
                tx: 10,
                ack,
            });
        }
        let both = live.audio_report(100_000, ACTIVITY_MS);
        assert_eq!(both["tx"], 20);
        assert_eq!(both["last_ack"], 42000);
        assert_eq!(both["history"], json!([[58, 10, 7], [56, 10, 0]]));
        assert_eq!(both["fresh"], false);
        let loss = live.audio_report(100_001, ACTIVITY_MS);
        assert_eq!(loss["tx"], 10);
        let monitor = live.audio_report(100_001, SENDER_MS);
        assert_eq!(monitor["tx"], 20);
        assert_eq!(monitor["ms"], 4000);
        let boundary = live.audio_report(340_001, SENDER_MS);
        assert_eq!(boundary["tx"], 20);
        assert_eq!(boundary["history"][0], json!([298, 10, 7]));
        assert_eq!(loss["history"], json!([[56, 10, 0]]));
        let tail = live.audio_report(343_000, SENDER_MS);
        assert_eq!(tail["tx"], 10);
        assert_eq!(tail["prior"], json!([[301, 10, 7]]));
        assert_eq!(loss["ack"], 0);
        assert_eq!(loss["last_ack"], 42000);
        assert_eq!(live.audio_report(102_001, ACTIVITY_MS)["fresh"], true);
        let quiet = live.audio_report(160_001, ACTIVITY_MS);
        assert_eq!(quiet["at"], 102000);
        assert_eq!(quiet["ms"], 0);
        assert_eq!(quiet["tx"], 0);
        assert_eq!(quiet["ack"], 0);
        assert_eq!(quiet["history"], json!([]));
        assert!(live.audio_report(402_000, ACTIVITY_MS).is_null());
    }

    #[test]
    fn last_ack_survives_five_minutes_of_unacknowledged_transmissions() {
        let mut live = Live::default();
        for at in (2000..=300_000).step_by(2000) {
            live.audio_interval(&audio::Interval {
                at,
                ms: 2000,
                tx: 1,
                ack: u64::from(at == 2000),
            });
        }
        let report = live.audio_report(301_999, ACTIVITY_MS);
        assert_eq!(report["ack"], 0);
        assert_eq!(report["last_ack"], 2000);
        assert!(live.audio_report(302_000, ACTIVITY_MS)["last_ack"].is_null());
    }

    #[test]
    fn mesh_history_survives_restart_without_faking_activity_or_extending_monitor() {
        let mut db = Store::open(":memory:").unwrap();
        // A window from before hops were recorded can still establish
        // presence, including an isolated coordinator on a different PAN.
        let old: talkers::Window = serde_json::from_value(json!({
            "mhz":2475,"ms":3000,"at":1000,
            "counts":{"ABCD/0000":[1,2200],"1234/0000":[1,2400],"1234/0002":[1,2600]}
        }))
        .unwrap();
        db.save_listen(&old).unwrap();
        let mut win = talkers::Window {
            mhz: 2475,
            at: 1000,
            ms: 3000,
            ..Default::default()
        };
        win.counts.insert("ABCD/0011".into(), (4, 3000));
        win.hops.insert(
            "ABCD/0011".into(),
            BTreeMap::from([(0, 1800), (2, 1900), (3, 2000)]),
        );
        db.save_listen(&win).unwrap();
        win.mhz = 2425;
        win.counts.insert("ABCD/0003".into(), (1, 2300));
        db.save_listen(&win).unwrap();

        let mut restored = Live::default();
        let t = MESH_MS - 100;
        restored.restore_mesh(&db, &[25], t).unwrap();
        assert!(restored.senders(t, false, ACTIVITY_MS).is_empty());
        let rows = restored.senders(t, true, ACTIVITY_MS);
        assert_eq!(rows.len(), 3);
        assert!(rows
            .iter()
            .all(|r| r["channel"] == 25 && r["count"] == 0 && r["history"] == json!([])));
        assert_eq!(rows[0]["id"], "ABCD/0011");
        assert_eq!(rows[0]["peers"], json!([["0000", 1800]]));
        assert_eq!(rows[1]["id"], "1234/0000");
        assert!(rows[1].get("peers").is_none());
        // The hop expires before either endpoint. Only coordinators remain.
        assert_eq!(restored.senders(MESH_MS + 1800, true, ACTIVITY_MS).len(), 2);
        assert!(restored
            .senders(MESH_MS + 2400, true, ACTIVITY_MS)
            .is_empty());
    }

    #[test]
    fn topology_needs_both_endpoints_and_uses_the_latest_hop() {
        let mut live = Live::default();
        live.seen(1000, 2475, "1234/0001", None, Some(0));
        live.seen(900, 2475, "1234/0001", None, Some(0));
        live.seen(1100, 2425, "1234/0000", None, None);
        live.seen(1200, 2475, "2222/0000", None, None);
        live.seen(1300, 2475, "FFFF/0000", None, None);
        let t = SENDER_MS + 1500;
        assert_eq!(live.senders(t, true, ACTIVITY_MS).len(), 2);
        live.seen(t, 2475, "1234/0000", None, None);
        let rows = live.senders(t, true, ACTIVITY_MS);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["count"], 1);
        assert_eq!(rows[3]["peers"], json!([["0000", 1000]]));
        assert_eq!(rows[3]["count"], 0);
        assert_eq!(live.senders(t, false, ACTIVITY_MS).len(), 1);
        live.seen(t + 1, 2475, "1234/0001", None, Some(0));
        assert_eq!(
            live.senders(t + 2, true, ACTIVITY_MS)[0]["peers"],
            json!([["0000", t + 1]])
        );
    }

    #[test]
    fn live_hops_expire_independently_of_the_sender() {
        let mut live = Live::default();
        live.seen(100, 2425, "1234/0001", None, Some(2));
        live.seen(200, 2425, "1234/0001", None, Some(2));
        live.seen(300, 2425, "1234/0001", None, Some(3));
        live.seen(305, 2430, "1234/0002", None, None);
        live.seen(310, 2425, "2222/0003", None, None);
        live.seen(320, 2425, "1234/0001", None, None);
        assert!(live.senders(320, false, ACTIVITY_MS)[0]
            .get("peers")
            .is_none());
        live.seen(350, 2425, "1234/0002", None, None);
        live.seen(360, 2425, "1234/0003", None, None);
        live.seen(400, 2425, "1234/0001", None, None);
        assert_eq!(
            live.senders(400, false, ACTIVITY_MS)[0]["peers"],
            json!([["0002", 200], ["0003", 300]])
        );
        assert_eq!(
            live.senders(SENDER_MS + 200, false, ACTIVITY_MS)[0]["peers"],
            json!([["0003", 300]])
        );
        assert!(live.senders(SENDER_MS + 300, false, ACTIVITY_MS)[0]
            .get("peers")
            .is_none());
    }
    #[test]
    fn monitor_only_includes_captures_as_of_the_snapshot() {
        let mut live = Live::default();
        live.seen(11_000, 2402, "02:00:00:00:00:01", None, None);
        assert!(live.senders(10_999, false, SENDER_MS).is_empty());
        let rows = live.senders(11_000, false, SENDER_MS);
        assert_eq!(rows[0]["history"], json!([[0, 1]]));
    }

    #[test]
    fn retained_captures_age_on_the_same_clock_across_wall_time_steps() {
        let mut live = Live::default();
        let start = Clock::from(100_750);
        live.seen(start, 2402, "02:00:00:00:00:01", None, None);
        live.audio_interval(&audio::Interval {
            at: start.steady,
            ms: 2000,
            tx: 5,
            ack: 3,
        });
        for (wall, steady) in [(140_250, 140_250), (120_750, 140_500), (180_000, 141_000)] {
            let clock = Clock { wall, steady };
            let expected = json!([[steady / 1000 - 100, 1]]);
            let row = &live.senders(clock, false, SENDER_MS)[0];
            assert_eq!(row["history"], expected);
            assert_eq!(row["last"], wall - (steady - start.steady));
            let report = live.audio_report(clock, SENDER_MS);
            assert_eq!(report["history"], json!([[steady / 1000 - 100, 5, 3]]));
            assert_eq!(report["last_ack"], row["last"]);
            assert_eq!(clock.steady_at(wall - 100), steady - 100);
        }
        let resumed = Clock {
            wall: 3_780_000,
            steady: 3_741_000,
        };
        assert!(live.senders(resumed, false, SENDER_MS).is_empty());
        assert!(live.audio_report(resumed, SENDER_MS).is_null());
    }

    #[test]
    fn monitor_groups_by_clock_second_but_expires_each_capture_at_five_minutes() {
        let mut live = Live::default();
        for at in [1100, 1650, 10_500] {
            live.seen(at, 2402, "02:00:00:00:00:01", None, None);
        }
        for now in [11_250, 11_750] {
            let rows = live.senders(now, false, SENDER_MS);
            assert_eq!(rows[0]["history"], json!([[1, 1], [10, 2]]));
        }
        let rows = live.senders(301_250, false, SENDER_MS);
        assert_eq!(rows[0]["count"], 2);
        assert_eq!(rows[0]["history"], json!([[291, 1], [300, 1]]));
        assert_eq!(rows[0]["prior"], json!([[300, 1]]));
        assert_eq!(
            live.senders(11_250, false, ACTIVITY_MS)[0]["history"],
            json!([[0, 1], [9, 1], [10, 1]])
        );
    }

    #[test]
    fn quiet_senders_keep_their_identity_but_only_count_the_last_minute() {
        let mut live = Live::default();
        live.seen(1000, 2425, "1234/0001", None, None);
        live.seen(1000, 2402, "02:00:00:00:00:01", Some("Desk".into()), None);
        let quiet = live.senders(61_000, false, ACTIVITY_MS);
        assert_eq!(quiet.len(), 2);
        for row in quiet {
            assert_eq!(row["last"], 1000);
            assert_eq!(row["count"], 0);
            assert_eq!(row["history"], json!([]));
        }
        live.seen(299_000, 2426, "02:00:00:00:00:01", None, None);
        let monitor = live.senders(300_999, false, SENDER_MS);
        assert_eq!(monitor.len(), 2);
        assert_eq!(monitor[0]["history"], json!([[1, 1], [299, 1]]));
        assert_eq!(monitor[0]["count"], 2);
        assert_eq!(monitor[1]["count"], 1);
        let rows = live.senders(301_000, false, SENDER_MS);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["mhz"], 2426);
        assert_eq!(rows[0]["history"], json!([[2, 1]]));
        assert_eq!(rows[0]["prior"], json!([[300, 1]]));
        assert!(live.senders(361_000, false, SENDER_MS)[0]
            .get("prior")
            .is_none());
        assert_eq!(rows[0]["count"], 1);
    }

    #[test]
    fn busy_sender_survives_more_than_a_hundred_newer_addresses() {
        let mut live = Live::default();
        for ms in 0..=12 {
            live.seen(ms, 2425, "1234/0001", None, None);
        }
        for i in 2..=102 {
            live.seen(100 + i, 2425, &format!("1234/{i:04X}"), None, None);
        }
        let rows = live.senders(60_000, false, ACTIVITY_MS);
        assert_eq!(rows.len(), 102);
        let busy = rows.iter().find(|r| r["id"] == "1234/0001").unwrap();
        assert_eq!(busy["count"], 12);
        assert_eq!(busy["history"], json!([[59, 12]]));
    }
}
