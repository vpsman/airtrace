//! Volatile, bounded progress for Monitor. Snapshots let a slow browser
//! reconnect without delaying a receiver or replaying queued events.
use super::*;
use axum::response::sse::{Event, Sse};
use std::collections::{BTreeMap, VecDeque};

// Keep identities across listening cycles without extending the activity graph.
pub const SENDER_MS: u64 = 300_000;
pub const ACTIVITY_MS: u64 = 60_000;

#[derive(Default)]
pub struct Radio {
    pub start: u64,
    pub bins: Vec<i8>,
    pub scanning: bool,
    pub tuning: Option<u16>,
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
    fn status(&self, a: &App, i: usize) -> Value {
        json!({"start":self.start,"scanning":self.scanning,"tuning":self.tuning,"error":self.error.as_ref().or(self.wifi_error.as_ref()),"wifi_error":self.wifi_error,
            "receiver":a.cfg.receiver[i].name,"connected":self.health.connected,
            "enabled":a.cfg.talkers.is_some() || a.cfg.wifi.as_ref().is_some_and(|w|w.enabled(&a.cfg.receiver[i]))})
    }
}

#[derive(Default)]
pub struct Live {
    heard: VecDeque<Seen>,
    audio: VecDeque<audio::Interval>,
    pub wifi: VecDeque<Arc<wifi::Window>>,
}
#[derive(Default)]
struct Recent {
    count: usize,
    last: u64,
    mhz: u16,
    meta: Option<String>,
    history: BTreeMap<u64, u32>,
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
    pub fn audio_interval(&mut self, interval: &audio::Interval) {
        // At one sample every two seconds this covers the sender window.
        if self.audio.len() >= 160 {
            self.audio.pop_front();
        }
        self.audio.push_back(*interval);
    }

    fn audio_report(&self, t: u64) -> Value {
        let mut ms = 0;
        let mut tx = 0;
        let mut ack = 0;
        let mut latest = None;
        let mut last_ack = None;
        let mut history = Vec::new();
        // Same whole-interval rule as the Devices report. Plot each delta
        // at its actual completion time, without inventing packet times.
        for w in &self.audio {
            if w.at > t || t - w.at >= SENDER_MS {
                continue;
            }
            latest = Some(w.at);
            if w.ack > 0 {
                last_ack = Some(w.at);
            }
            if w.at.saturating_sub(w.ms) < t.saturating_sub(ACTIVITY_MS) {
                continue;
            }
            ms += w.ms;
            tx += w.tx;
            ack += w.ack;
            history.push([(t - w.at) / 1000, w.tx, w.ack]);
        }
        let Some(at) = latest else {
            return Value::Null;
        };
        json!({"at":at,"last_ack":last_ack,"ms":ms,"tx":tx,"ack":ack,
            "fresh": t-at < 10_000,"history":history})
    }

    pub fn seen(&mut self, at: u64, mhz: u16, id: &str, meta: Option<String>, peer: Option<u16>) {
        if self.heard.len() >= 8192 {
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
    fn senders(&self, t: u64) -> Vec<Value> {
        let mut senders = BTreeMap::<(u16, &str), Recent>::new();
        for h in &self.heard {
            let age = t.saturating_sub(h.at);
            if age >= SENDER_MS {
                continue;
            }
            let channel = if h.id.contains(':') {
                0
            } else {
                11 + (h.mhz - 2405) / 5
            };
            let v = senders.entry((channel, &h.id)).or_default();
            if age < ACTIVITY_MS {
                v.count += 1;
                *v.history.entry(age / 1000).or_default() += 1;
            }
            if h.at >= v.last {
                v.last = h.at;
                v.mhz = h.mhz
            }
            if let Some(dst) = h.peer {
                let last = v.peers.entry(dst).or_default();
                *last = (*last).max(h.at);
            }
            talkers::merge(&mut v.meta, h.meta.as_deref(), channel == 0);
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
}

pub async fn stream(
    State(a): State<Shared>,
    Query(query): Query<LiveQuery>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, std::convert::Infallible>>> {
    let mut timer = tokio::time::interval(Duration::from_millis(
        query.interval_ms.unwrap_or(250).clamp(250, 10_000),
    ));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    Sse::new(futures_util::stream::unfold(
        (a, timer),
        |(a, mut timer)| async move {
            timer.tick().await;
            let t = now();
            let mut bins = Vec::new();
            let mut radios = Vec::new();
            for (i, r) in a.radios.iter().enumerate() {
                let r = r.lock().unwrap();
                bins.push(r.bins.clone());
                radios.push(r.status(&a, i));
            }
            let (mut senders, windows, audio) = {
                let live = a.live.lock().unwrap();
                (live.senders(t), live.wifi.clone(), live.audio_report(t))
            };
            let wifi = wifi::summarize(windows.iter().map(Arc::as_ref), t, true, &mut senders);
            let cfg = a.cfg.talkers.as_ref();
            let body = json!({"now":t,"radios":radios,"bins":bins,"senders":senders,"wifi":wifi,"audio":audio,
                "networks":cfg.map(|c|&c.networks)});
            Some((Ok(Event::default().data(body.to_string())), (a, timer)))
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let both = live.audio_report(100_000);
        assert_eq!(both["tx"], 20);
        assert_eq!(both["last_ack"], 42000);
        assert_eq!(both["history"], json!([[58, 10, 7], [56, 10, 0]]));
        assert_eq!(both["fresh"], false);
        let loss = live.audio_report(100_001);
        assert_eq!(loss["tx"], 10);
        assert_eq!(loss["ack"], 0);
        assert_eq!(loss["last_ack"], 42000);
        assert_eq!(live.audio_report(102_001)["fresh"], true);
        let quiet = live.audio_report(160_001);
        assert_eq!(quiet["at"], 102000);
        assert_eq!(quiet["ms"], 0);
        assert_eq!(quiet["tx"], 0);
        assert_eq!(quiet["ack"], 0);
        assert_eq!(quiet["history"], json!([]));
        assert!(live.audio_report(402_000).is_null());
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
        let report = live.audio_report(301_999);
        assert_eq!(report["ack"], 0);
        assert_eq!(report["last_ack"], 2000);
        assert!(live.audio_report(302_000)["last_ack"].is_null());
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
        assert!(live.senders(320)[0].get("peers").is_none());
        live.seen(350, 2425, "1234/0002", None, None);
        live.seen(360, 2425, "1234/0003", None, None);
        live.seen(400, 2425, "1234/0001", None, None);
        assert_eq!(
            live.senders(400)[0]["peers"],
            json!([["0002", 200], ["0003", 300]])
        );
        assert_eq!(
            live.senders(SENDER_MS + 200)[0]["peers"],
            json!([["0003", 300]])
        );
        assert!(live.senders(SENDER_MS + 300)[0].get("peers").is_none());
    }
    #[test]
    fn quiet_senders_keep_their_identity_but_only_count_the_last_minute() {
        let mut live = Live::default();
        live.seen(1000, 2425, "1234/0001", None, None);
        live.seen(1000, 2402, "02:00:00:00:00:01", Some("Desk".into()), None);
        let quiet = live.senders(61_000);
        assert_eq!(quiet.len(), 2);
        for row in quiet {
            assert_eq!(row["last"], 1000);
            assert_eq!(row["count"], 0);
            assert_eq!(row["history"], json!([]));
        }
        live.seen(299_000, 2426, "02:00:00:00:00:01", None, None);
        assert_eq!(live.senders(300_999).len(), 2);
        let rows = live.senders(301_000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["mhz"], 2426);
        assert_eq!(rows[0]["history"], json!([[2, 1]]));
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
        let rows = live.senders(60_000);
        assert_eq!(rows.len(), 102);
        let busy = rows.iter().find(|r| r["id"] == "1234/0001").unwrap();
        assert_eq!(busy["count"], 12);
        assert_eq!(busy["history"], json!([[59, 12]]));
    }
}
