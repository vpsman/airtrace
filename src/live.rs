//! Volatile, bounded progress for Monitor. Snapshots let a slow browser
//! reconnect without delaying a receiver or replaying queued events.
use super::*;
use axum::response::sse::{Event, Sse};
use std::collections::{BTreeMap, VecDeque};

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
    pub wifi: VecDeque<wifi::Window>,
}
#[derive(Default)]
struct Recent {
    count: usize,
    last: u64,
    mhz: u16,
    meta: Option<String>,
    history: BTreeMap<u64, u32>,
}
struct Seen {
    at: u64,
    mhz: u16,
    id: String,
    meta: Option<String>,
}
impl Live {
    pub fn audio_interval(&mut self, interval: &audio::Interval) {
        // The console is sampled every two seconds. Keep a bounded minute
        // separate from the SDR frame buffer, even under heavy TX traffic.
        if self.audio.len() >= 64 {
            self.audio.pop_front();
        }
        self.audio.push_back(*interval);
    }

    fn audio_report(&self, t: u64) -> Value {
        let mut ms = 0;
        let mut tx = 0;
        let mut ack = 0;
        let mut at = 0;
        let mut last_ack = None;
        let mut history = Vec::new();
        // Same whole-interval rule as the Devices report. Plot each delta
        // at its actual completion time, without inventing packet times.
        for w in &self.audio {
            if w.at > t || w.at.saturating_sub(w.ms) < t.saturating_sub(60_000) {
                continue;
            }
            ms += w.ms;
            tx += w.tx;
            ack += w.ack;
            at = w.at;
            if w.ack > 0 {
                last_ack = Some(at);
            }
            history.push([(t - at) / 1000, w.tx, w.ack]);
        }
        if ms == 0 {
            return Value::Null;
        }
        json!({"at":at,"last_ack":last_ack,"ms":ms,"tx":tx,"ack":ack,
            "fresh": t-at < 10_000,"history":history})
    }

    pub fn seen(&mut self, at: u64, mhz: u16, id: &str, meta: Option<String>) {
        if self.heard.len() >= 8192 {
            self.heard.pop_front();
        }
        self.heard.push_back(Seen {
            at,
            mhz,
            id: id.into(),
            meta,
        });
    }
    fn senders(&self, t: u64) -> Vec<Value> {
        let mut senders = BTreeMap::<(u16, &str), Recent>::new();
        for h in self.heard.iter().filter(|h| t.saturating_sub(h.at) < 60000) {
            let channel = if h.id.contains(':') {
                0
            } else {
                11 + (h.mhz - 2405) / 5
            };
            let v = senders.entry((channel, &h.id)).or_default();
            v.count += 1;
            *v.history.entry(t.saturating_sub(h.at) / 1000).or_default() += 1;
            if h.at >= v.last {
                v.last = h.at;
                v.mhz = h.mhz
            }
            talkers::merge(&mut v.meta, h.meta.as_deref(), channel == 0);
        }
        let mut rows: Vec<_> = senders.into_iter().collect();
        rows.sort_by_key(|(_, v)| std::cmp::Reverse(v.last));
        // Names, filters and ranking are browser-local. Send the whole bounded minute.
        rows.into_iter().map(|((channel,id),Recent{count,last,mhz,meta,history})|
       json!({"id":id,"channel":channel,"count":count,"last":last,"mhz":mhz,"meta":meta,"history":history.into_iter().collect::<Vec<_>>()})).collect()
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
            let wifi = wifi::summarize(
                windows.iter().filter(|w| w.at + 60000 > t),
                t,
                true,
                &mut senders,
            );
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
        assert!(loss["last_ack"].is_null());
        assert_eq!(live.audio_report(102_001)["fresh"], true);
        assert!(live.audio_report(160_001).is_null());
    }

    #[test]
    fn busy_sender_survives_more_than_a_hundred_newer_addresses() {
        let mut live = Live::default();
        for ms in 0..=12 {
            live.seen(ms, 2425, "1234/0001", None);
        }
        for i in 2..=102 {
            live.seen(100 + i, 2425, &format!("1234/{i:04X}"), None);
        }
        let rows = live.senders(60_000);
        assert_eq!(rows.len(), 102);
        let busy = rows.iter().find(|r| r["id"] == "1234/0001").unwrap();
        assert_eq!(busy["count"], 12);
        assert_eq!(busy["history"], json!([[59, 12]]));
    }
}
