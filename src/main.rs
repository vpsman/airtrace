mod activity;
mod airtime;
mod audio;
mod decode;
mod inventory;
mod live;
mod mqtt;
mod radio;
mod store;
mod talkers;
mod wideband;
mod wifi;
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::Html,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use store::Store;

const N: usize = 1670;
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    listen: SocketAddr,
    #[serde(default)]
    allowed_hosts: Vec<String>,
    database: String,
    retention_days: u64,
    settle_ms: usize,
    dwell_ms: usize,
    busy_db: i8,
    event_db: i8,
    receiver: Vec<Receiver>,
    mqtt: Option<mqtt::Settings>,
    audio: Option<audio::Settings>,
    talkers: Option<talkers::Settings>,
    wifi: Option<wifi::Settings>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receiver {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    address: SocketAddr,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wideband_sweeps: Option<u8>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    whole_sweeps: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    wifi_batch: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    phase_batch: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    phase_pairs: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    wifi_airtime: bool,
}
fn one_round() -> usize {
    1
}
impl Config {
    fn validate(&self) -> Result<()> {
        ensure!(
            (1..=8).contains(&self.receiver.len()),
            "Configure 1 to 8 receivers"
        );
        for name in &self.allowed_hosts {
            ensure!(
                name.len() <= 253
                    && name.split('.').all(|label| {
                        (1..=63).contains(&label.len())
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                            && label
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    }),
                "allowed_hosts entries must be exact DNS names without ports"
            );
        }
        for (i, r) in self.receiver.iter().enumerate() {
            ensure!(
                !r.name.trim().is_empty()
                    && !self.receiver[..i]
                        .iter()
                        .any(|v| v.address == r.address || v.name == r.name),
                "Unique receiver names and addresses required"
            );
            ensure!(
                r.wideband_sweeps.unwrap_or_default() <= 4,
                "wideband_sweeps must be 0..4"
            );
            ensure!(
                !r.whole_sweeps || r.wideband_sweeps == Some(1),
                "whole_sweeps alternates one wideband and one I/Q sweep. Set wideband_sweeps = 1"
            );
            if let Some(description) = &r.description {
                ensure!(
                    !description.trim().is_empty()
                        && description.encode_utf16().count() <= 64
                        && !description.chars().any(char::is_control),
                    "Receiver descriptions must be a single line of up to 64 characters"
                );
            }
        }
        ensure!(
            (1..=365).contains(&self.retention_days),
            "Invalid retention"
        );
        ensure!(
            (4..=100).contains(&self.settle_ms) && (4..=100).contains(&self.dwell_ms),
            "Timing must be 4..100 ms"
        );
        ensure!(
            (3..=40).contains(&self.busy_db) && (self.busy_db..=70).contains(&self.event_db),
            "Invalid thresholds"
        );
        if let Some(t) = &self.talkers {
            t.validate(self)?;
        }
        if let Some(w) = &self.wifi {
            w.validate(self)?;
        }
        if let Some(m) = &self.mqtt {
            m.validate()?
        }
        Ok(())
    }
}
// Independent of the live TOML, including receiver count and detection thresholds.
fn demo_config() -> &'static Config {
    static DEMO: std::sync::LazyLock<Config> = std::sync::LazyLock::new(|| Config {
        listen: ([127, 0, 0, 1], 8787).into(),
        allowed_hosts: Vec::new(),
        database: ":memory:".into(),
        retention_days: 1,
        settle_ms: 20,
        dwell_ms: 16,
        busy_db: 9,
        event_db: 17,
        receiver: ["Demo A", "Demo B"]
            .into_iter()
            .enumerate()
            .map(|(i, name)| Receiver {
                name: name.into(),
                description: None,
                wideband_sweeps: None,
                whole_sweeps: false,
                wifi_batch: false,
                phase_batch: false,
                phase_pairs: false,
                wifi_airtime: false,
                address: ([127, 0, 0, 1], 1234 + i as u16).into(),
            })
            .collect(),
        mqtt: None,
        audio: None,
        talkers: None,
        wifi: None,
    });
    &DEMO
}

#[cfg(test)]
fn example() -> Config {
    toml::from_str(include_str!("../airtrace.example.toml")).unwrap()
}

#[derive(Serialize, Deserialize, Clone)]
struct Signal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wideband: Option<wideband::Timing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bursts: Option<Vec<activity::Burst>>,
    bins: Vec<i8>,
    elapsed: u64,
    floor: i8,
    busy: u8,
}
#[derive(Serialize, Deserialize, Clone)]
struct Frame {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    audio: Option<audio::Snapshot>,
    t: u64,
    rows: Vec<Option<Signal>>,
    events: Vec<Event>,
}
#[derive(Serialize, Deserialize, Clone)]
struct Event {
    t: u64,
    rx: usize,
    lo: usize,
    hi: usize,
    peak: usize,
    db: i8,
}
#[derive(Default, Serialize, Clone)]
struct Health {
    connected: bool,
    last: Option<u64>,
    progress: usize,
    error: Option<String>,
}
struct App {
    cfg: Config,
    airtime: airtime::Cache,
    day_listens: talkers::DayCache,
    paired_survey: Result<Option<talkers::PairedSurvey>>,
    db: Mutex<Store>,
    radios: Vec<Mutex<live::Radio>>,
    broker: AtomicBool,
    audio: Mutex<Option<audio::Snapshot>>,
    devices: Mutex<inventory::Devices>,
    live: Mutex<live::Live>,
    bluetooth: Mutex<decode::bluetooth::Links>,
    roaming: Mutex<Option<wifi::roaming::Watch>>,
}
type Shared = Arc<App>;

// Only the recorder orders writes. No receiver waits on a socket, retry,
// database transaction or decoder belonging to another receiver.
enum Recording {
    Sweep(usize, Signal, Option<audio::Snapshot>),
    Listen(Vec<talkers::Window>),
    Wifi(wifi::Window, Option<wifi::roaming::Uplinks>),
}
type Recorder = std::sync::mpsc::SyncSender<Recording>;
fn submit(tx: &Recorder, item: Recording) {
    if let Err(e) = tx.try_send(item) {
        eprintln!("Recording dropped: {e}");
    }
}

// In whole-sweep mode all packet rounds run between complete spectra.
// Divide each round across the three BLE advertising frequencies.
fn packet_rounds(a: &App, i: usize, tx: &Recorder, failed: bool) {
    let phase = a.cfg.talkers.as_ref();
    let wifi = a
        .cfg
        .wifi
        .as_ref()
        .filter(|w| w.enabled(&a.cfg.receiver[i]));
    let phases = phase.map_or(0, |p| p.rounds);
    let scans = wifi.map_or(0, |w| w.rounds);
    let rounds = phases.max(scans);
    if rounds == 0 {
        if failed {
            a.radios[i].lock().unwrap().health.connected = false;
        }
        std::thread::sleep(Duration::from_millis(if failed { 6000 } else { 250 }));
        return;
    }
    let groups = phase.map(talkers::Settings::groups);
    let started = Instant::now();
    a.radios[i].lock().unwrap().window_completed = false;
    for n in 0..rounds {
        let do_phase = (n + 1) * phases / rounds != n * phases / rounds;
        let do_wifi = (n + 1) * scans / rounds != n * scans / rounds;
        let mut phase_error = None;
        let mut wifi_error = None;
        for g in 0..3 {
            if let Some(parts) = groups.as_ref().filter(|_| do_phase) {
                if let Err(e) = talkers::collect_group(a, i, tx, parts[g].iter().copied(), g == 2) {
                    phase_error.get_or_insert_with(|| e.to_string());
                }
            }
            if let Some(w) = wifi.filter(|_| do_wifi) {
                let len = w.channels.len();
                let channels = &w.channels[g * len / 3..(g + 1) * len / 3];
                if let Err(e) = wifi::collect_channels(a, i, tx, w, channels) {
                    wifi_error = Some(e.to_string());
                }
            }
        }
        let mut state = a.radios[i].lock().unwrap();
        if do_phase {
            state.error = phase_error;
        }
        if do_wifi {
            state.wifi_error = wifi_error;
        }
    }
    if failed && !a.radios[i].lock().unwrap().window_completed {
        // A refused connection can fail every window immediately.
        std::thread::sleep(Duration::from_secs(6).saturating_sub(started.elapsed()));
    }
}

fn receiver_loop(a: Shared, i: usize, tx: Recorder) {
    let r = &a.cfg.receiver[i];
    let state = &a.radios[i];
    let wideband_count = r.wideband_sweeps.unwrap_or_default();
    let mut remaining = wideband_count;
    // Start each location with the same sweep. No barrier on slower peers.
    loop {
        let start = now();
        let wide = remaining > 0;
        {
            let mut s = state.lock().unwrap();
            s.start = start;
            s.wideband = wide;
            s.scanning = true;
            s.bins.clear();
            s.health.progress = 0;
        }
        let progress = |bins: &[i8]| {
            let mut s = state.lock().unwrap();
            s.bins.clear();
            s.bins.extend_from_slice(bins);
            s.health.connected = true;
            s.health.progress = bins.len();
            s.health.error = None;
        };
        let listen = |round: &radio::Round| {
            state.lock().unwrap().scanning = false;
            if round.phase {
                talkers::collect(&a, i, &tx);
            }
            if round.wifi {
                wifi::collect(&a, i, &tx);
            }
            state.lock().unwrap().scanning = true;
        };
        let result = if wide {
            match wideband::sweep(r, &a.cfg, progress, listen) {
                Ok((bins, timing)) => {
                    remaining -= 1;
                    Ok((bins, None, Some(timing)))
                }
                Err(e) => {
                    // Discard the entire partial sweep. Restart on a fresh I/Q
                    // connection even if a receiver reverted to older firmware.
                    eprintln!("Receiver {i} wideband scan failed, using I/Q: {e}");
                    remaining = 0;
                    if !r.whole_sweeps {
                        continue;
                    }
                    Err(e)
                }
            }
        } else {
            radio::sweep(r, &a.cfg, progress, listen).map(|(bins, bursts)| {
                remaining = wideband_count;
                (bins, Some(bursts), None)
            })
        };
        {
            let mut s = state.lock().unwrap();
            s.scanning = false;
            if let Err(e) = &result {
                s.bins.clear();
                // Whole-sweep mode checks the listeners before going offline.
                if !r.whole_sweeps {
                    s.health.connected = false;
                }
                s.health.progress = 0;
                s.health.error = Some(e.to_string());
            } else {
                s.health.last = Some(now());
            }
        }
        if let Ok((bins, bursts, timing)) = result {
            let mut row = radio::analyse(bins, now().saturating_sub(start), a.cfg.busy_db);
            row.bursts = bursts;
            row.wideband = timing;
            submit(&tx, Recording::Sweep(i, row, audio::current(&a)));
            if r.whole_sweeps {
                packet_rounds(&a, i, &tx, false);
            } else {
                talkers::collect(&a, i, &tx);
                wifi::collect(&a, i, &tx);
                std::thread::sleep(Duration::from_millis(250));
            }
        } else if r.whole_sweeps {
            // Drop incomplete data and keep listening even after a broken I/Q stream.
            if !wide {
                remaining = wideband_count;
            }
            packet_rounds(&a, i, &tx, true);
        } else {
            std::thread::sleep(Duration::from_secs(6));
        }
    }
}

// recv_timeout wakes an idle recorder. Checking the deadline on every item
// also guarantees cleanup when the queue never empties.
fn receive_until_cleanup(
    rx: &std::sync::mpsc::Receiver<Recording>,
    deadline: &mut Instant,
    interval: Duration,
    mut cleanup: impl FnMut(),
) -> Option<Recording> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            cleanup();
            *deadline = Instant::now() + interval;
            continue;
        }
        match rx.recv_timeout(remaining) {
            Ok(item) => return Some(item),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return None,
        }
    }
}

fn collect(a: Shared) -> Result<()> {
    let (tx, rx) = std::sync::mpsc::sync_channel(256);
    for i in 0..a.cfg.receiver.len() {
        let (app, tx) = (a.clone(), tx.clone());
        std::thread::Builder::new()
            .name(format!("radio-{i}"))
            .spawn(move || receiver_loop(app, i, tx))?;
    }
    let mut last = a.db.lock().unwrap().bounds()?.1.unwrap_or(0);
    std::thread::Builder::new()
        .name("recorder".to_owned())
        .spawn(move || {
            // A persistent signal can have different contrast in I/Q and wideband.
            let mut previous = vec![[None, None]; a.radios.len()];
            let interval = Duration::from_secs(3600);
            let mut deadline = Instant::now() + interval;
            while let Some(item) = receive_until_cleanup(&rx, &mut deadline, interval, || {
                let db = a.db.lock().unwrap();
                let t = now();
                if let Err(e) = db.prune(t.saturating_sub(a.cfg.retention_days * 86_400_000)) {
                    eprintln!("Retention: {e}");
                }
                if let Err(e) = wifi::roaming::expire_guests(&db, &a.roaming, t) {
                    eprintln!("Discovery retention: {e}");
                }
            }) {
                let t = now();
                let result = match item {
                    Recording::Wifi(w, links) => {
                        // Only the recorder writes observations. Keep SQLite off the radio threads.
                        let db = a.db.lock().unwrap();
                        if let Err(e) = wifi::roaming::checkpoint(&a, &db) {
                            eprintln!("Roaming checkpoint failed: {e}");
                        }
                        db.save_tracked_wifi(&w, links.filter(|l| l.current(&a)).as_ref())
                    }
                    Recording::Listen(w) => a.db.lock().unwrap().save_listens(&w),
                    Recording::Sweep(i, row, audio) => {
                        // A monotonic playback cursor even for same-ms completions.
                        last = t.max(last + 1);
                        let mut f = Frame {
                            t: last,
                            audio,
                            rows: vec![None; a.radios.len()],
                            events: vec![],
                        };
                        let prior = &mut previous[i][usize::from(row.wideband.is_some())];
                        f.rows[i] = Some(row);
                        radio::detect(&mut f, prior.as_ref(), &a.cfg);
                        let result = a.db.lock().unwrap().put(&f);
                        *prior = Some(f);
                        result
                    }
                };
                if let Err(e) = result {
                    eprintln!("Recording failed: {e}")
                }
            }
        })?;
    Ok(())
}

#[derive(Deserialize, Default)]
struct Params {
    demo: Option<bool>,
    before: Option<u64>,
    after: Option<u64>,
}
type Web = std::result::Result<Json<Value>, StatusCode>;
fn fail(e: anyhow::Error) -> StatusCode {
    eprintln!("Database: {e}");
    StatusCode::INTERNAL_SERVER_ERROR
}
async fn status(State(a): State<Shared>, Query(p): Query<Params>) -> Web {
    if p.demo.unwrap_or(false) {
        let cfg = demo_config();
        let end = radio::demo_time();
        let health = vec![
            Health {
                connected: true,
                last: Some(end),
                ..Health::default()
            };
            cfg.receiver.len()
        ];
        return Ok(Json(json!({
            "now": now(), "demo": true, "first": end - 86_400_000, "last": end,
            "receivers": cfg.receiver, "health": health, "zigbee_channels": [15, 25],
            "busy": cfg.busy_db, "threshold": cfg.event_db, "days": cfg.retention_days,
            "mqtt": "Disabled", "roaming": false
        })));
    }
    let (first, last) = a.db.lock().unwrap().bounds().map_err(fail)?;
    let zigbee2mqtt_channel = a.devices.lock().unwrap().channel;
    let (survey, survey_error) = match &a.paired_survey {
        Ok(Some(worker)) => worker.status(),
        Ok(None) => (None, None),
        Err(e) => (None, Some(e.to_string())),
    };
    Ok(Json(json!({
        "now": now(), "demo": false, "first": first, "last": last,
        "receivers": a.cfg.receiver, "health": a.health(),
        "zigbee_channels": a.cfg.talkers.as_ref().map(|t| t.channels()),
        "zigbee2mqtt_channel": zigbee2mqtt_channel,
        "paired_survey": survey,
        "paired_survey_error": survey_error,
        "zigbee_fixed_channels": a.cfg.talkers.as_ref().map(|t| t.fixed_channels()),
        "zigbee_survey_receivers": a.cfg.talkers.as_ref().map(|t| &t.survey_receivers),
        "roaming": a.roaming.lock().unwrap().is_some(),
        "can_discover": a.cfg.wifi.as_ref().is_some_and(|w| !w.discover_receivers.is_empty()),
        "busy": a.cfg.busy_db, "threshold": a.cfg.event_db, "days": a.cfg.retention_days,
        "mqtt": if a.cfg.mqtt.is_none() { "Disabled" }
                else if a.broker.load(Ordering::Relaxed) { "Connected" }
                else { "Disconnected" }
    })))
}
async fn data(State(a): State<Shared>, Query(p): Query<Params>) -> Web {
    read(&a, p, false)
}
async fn events(State(a): State<Shared>, Query(p): Query<Params>) -> Web {
    read(&a, p, true)
}
fn read(a: &App, p: Params, events: bool) -> Web {
    let before = p.before.unwrap_or_else(now).min(i64::MAX as u64);
    let after = p.after.unwrap_or(0).min(i64::MAX as u64);
    if !p.demo.unwrap_or(false) {
        let db = a.db.lock().unwrap();
        return Ok(Json(if events {
            json!(db.events(before).map_err(fail)?)
        } else {
            json!(db.window(before, after).map_err(fail)?)
        }));
    }
    let last = radio::demo_time();
    let before = if after > 0 {
        before.min(after + 120 * radio::STEP)
    } else {
        before
    };
    let end = before.min(last) / radio::STEP * radio::STEP;
    let start = end
        .saturating_sub(119 * radio::STEP)
        .max(last - 86400000)
        .max(after.saturating_add(1).div_ceil(radio::STEP) * radio::STEP);
    if start > end {
        return Ok(Json(json!([])));
    }
    let mut out = vec![];
    let mut prev = radio::demo_frame(start - radio::STEP, demo_config());
    for t in (start..=end).step_by(radio::STEP as usize) {
        let mut f = radio::demo_frame(t, demo_config());
        radio::detect(&mut f, Some(&prev), demo_config());
        prev = f.clone();
        out.push(f);
    }
    Ok(Json(if events {
        json!(out.iter().rev().flat_map(|f| &f.events).collect::<Vec<_>>())
    } else {
        json!(out)
    }))
}
async fn activity(State(a): State<Shared>, Query(p): Query<Params>) -> Web {
    let before = p.before.unwrap_or_else(now).min(i64::MAX as u64);
    let demo = p.demo.unwrap_or(false);
    let cfg = if demo { demo_config() } else { &a.cfg };
    let frames = if demo {
        let end = before.min(radio::demo_time()) / radio::STEP;
        (end.saturating_sub(59)..=end)
            .map(|n| radio::demo_frame(n * radio::STEP, cfg))
            .collect()
    } else {
        a.db.lock().unwrap().window(before, 0).map_err(fail)?
    };
    Ok(Json(activity::report(
        &frames[frames.len().saturating_sub(60)..],
        cfg,
    )))
}
async fn devices(State(a): State<Shared>, Query(p): Query<Params>) -> Web {
    if p.demo.unwrap_or(false) {
        return Ok(Json(
            json!({"audio":audio::demo(now()),"enabled":true,"devices":[]}),
        ));
    }
    let mut d = a.devices.lock().unwrap();
    Ok(Json(
        json!({"audio":audio::current(&a),"enabled":a.cfg.audio.is_some(),"devices":d.list()}),
    ))
}
// Reject arbitrary DNS names even on loopback. The reverse proxy must
// validate its public Host before rewriting it to a local address.
fn accepted_host(cfg: &Config, value: &str) -> bool {
    let Ok(authority) = value.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    if value.contains('@') {
        return false;
    }
    let host = authority.host();
    let ip = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    host.eq_ignore_ascii_case("localhost")
        || ip.parse::<std::net::IpAddr>().is_ok()
        || cfg
            .allowed_hosts
            .iter()
            .any(|name| name.eq_ignore_ascii_case(host))
}

async fn check_host(
    State(a): State<Shared>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<axum::response::Response, StatusCode> {
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let host = hosts.next();
    let authority = req.uri().authority();
    if (host.is_none() && authority.is_none())
        || hosts.next().is_some()
        || host.is_some_and(|v| !v.to_str().is_ok_and(|s| accepted_host(&a.cfg, s)))
        || authority.is_some_and(|v| !accepted_host(&a.cfg, v.as_str()))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(next.run(req).await)
}

#[test]
fn only_explicit_dashboard_names_are_accepted() {
    let mut cfg = example();
    for host in ["localhost:8787", "127.0.0.1", "[::1]:8787"] {
        assert!(accepted_host(&cfg, host));
    }
    assert!(!accepted_host(&cfg, "airtrace.example.invalid"));
    cfg.allowed_hosts.push("airtrace.example.invalid".into());
    cfg.validate().unwrap();
    assert!(accepted_host(&cfg, "Airtrace.example.invalid:443"));
    for host in [
        "localhost.invalid",
        "other.airtrace.example.invalid",
        "x@localhost",
        "",
    ] {
        assert!(!accepted_host(&cfg, host));
    }
    cfg.allowed_hosts.push("*.invalid".into());
    assert!(cfg.validate().is_err());
}

fn router(a: Shared) -> Router {
    Router::new()
 // The static web directory always runs the simulator. Only this server offers live mode.
 .route("/",get(||async{Html(include_str!("../web/index.html").replace(" data-standalone", ""))}))
 .route("/demo.js",get(||async{([(header::CONTENT_TYPE,"text/javascript")],include_str!("../web/demo.js"))}))
 .route("/topology.js",get(||async{([(header::CONTENT_TYPE,"text/javascript")],include_str!("../web/topology.js"))}))
 .route("/airtime.js",get(||async{([(header::CONTENT_TYPE,"text/javascript")],include_str!("../web/airtime.js"))}))
 .route("/app.css",get(||async{([(header::CONTENT_TYPE,"text/css")],include_str!("../web/app.css"))}))
 .route("/profile.js",get(||async{([(header::CONTENT_TYPE,"text/javascript")],include_str!("../web/profile.js"))}))
 .route("/app.js",get(||async{([(header::CONTENT_TYPE,"text/javascript")],include_str!("../web/app.js"))}))
 .route("/api/live", get(live::stream))
 .route("/api/wifi/roaming", axum::routing::post(wifi::roaming::manage).layer(axum::extract::DefaultBodyLimit::max(16384)))
 .route("/api/airtime",get(airtime::report))
 .route("/api/talkers",get(talkers::report)).route("/api/devices",get(devices)).route("/api/activity",get(activity))
 .route("/api/status",get(status)).route("/api/frames",get(data)).route("/api/events",get(events))
 .layer(axum::middleware::map_response(|mut r:axum::response::Response|async move{
   r.headers_mut().insert(header::CACHE_CONTROL,"no-store".parse().unwrap());
   r.headers_mut().insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'".parse().unwrap());r
 }))
 .layer(axum::middleware::from_fn_with_state(a.clone(), check_host))
 .with_state(a)
}

#[tokio::main]
async fn main() -> Result<()> {
    let path = std::env::args()
        .nth(1)
        .unwrap_or("airtrace.toml".to_owned());
    let cfg: Config =
        toml::from_str(&std::fs::read_to_string(&path).with_context(|| format!("Read {path}"))?)?;
    cfg.validate()?;
    if std::env::args().nth(2).as_deref() == Some("--check") {
        return Ok(());
    }
    let socket = tokio::net::TcpListener::bind(cfg.listen).await?;
    let db = Store::open(&cfg.database)?;
    // Expire old records before accepting the first API request after downtime.
    db.prune(now().saturating_sub(cfg.retention_days * 86_400_000))?;
    let roaming = if cfg.wifi.as_ref().is_some_and(|w| w.roaming) {
        wifi::roaming::restore(&db)
            .context("Cannot read saved Wi-Fi tracking record. See the user guide for recovery.")?
    } else {
        None
    };
    let roaming = Mutex::new(roaming);
    wifi::roaming::expire_guests(&db, &roaming, now())?;
    let mut live = live::Live::default();
    if let Some(talkers) = &cfg.talkers {
        live.restore_mesh(&db, talkers.channels(), now())?;
    }
    let a = Arc::new(App {
        airtime: Default::default(),
        day_listens: Default::default(),
        paired_survey: talkers::PairedSurvey::start(&cfg).inspect_err(|e| {
            eprintln!(
                "WARNING [talkers] paired_survey unavailable — {e}. Ordinary collection continues."
            );
        }),
        db: Mutex::new(db),
        radios: cfg.receiver.iter().map(|_| Mutex::default()).collect(),
        cfg,
        broker: AtomicBool::new(false),
        audio: Mutex::new(None),
        devices: Mutex::default(),
        live: Mutex::new(live),
        bluetooth: Mutex::default(),
        roaming,
    });
    mqtt::start(a.clone())?;
    audio::start(a.clone());
    collect(a.clone())?;
    println!("Airtrace listening on http://{}", socket.local_addr()?);
    axum::serve(socket, router(a)).await?;
    Ok(())
}
