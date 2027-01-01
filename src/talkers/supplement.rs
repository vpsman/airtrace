//! Best-effort 802.15.4 counts from lower-rate paired Bluetooth lanes.
//! Never pass these samples through Window, live state or the recorder.
use super::*;
use std::sync::{atomic::AtomicU64, mpsc};

#[derive(Default, Serialize)]
struct Counts {
    listening_mhz: u16,
    windows: u64,
    frames: u64,
    us: u64,
    inverted_frames: u64,
    inverted_us: u64,
}

#[derive(Default, Serialize)]
struct Stats {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    schedule_warning: Option<&'static str>,
    unmatched_pairs: AtomicU64,
    skipped: AtomicU64,
    channels: Mutex<BTreeMap<u16, Counts>>,
}

struct Job {
    rx: usize,
    channel: u16,
    listening_mhz: u16,
    data: Vec<u8>,
}

pub struct PairedSurvey {
    tx: mpsc::SyncSender<Job>,
    worker: std::thread::JoinHandle<()>,
    stats: Arc<BTreeMap<usize, Stats>>,
    channels: BTreeMap<u16, u16>,
}

// Count eligible pairs in one normal round, before failures or queue pressure.
fn scheduled_lanes(
    settings: &Settings,
    i: usize,
    receiver: &Receiver,
    channels: &BTreeMap<u16, u16>,
    (channel, last_mhz): &mut (u16, u16),
) -> usize {
    let survey = settings.next_survey(receiver, channel).map(|w| w.0);
    let plan = settings.bluetooth_plan(i, last_mhz, survey, true);
    phase::pairs(plan)
        .into_iter()
        .filter_map(|(f, two)| phase::pair_low(f, two, settings.full_bluetooth_scan()))
        .filter(|&low| channels.contains_key(&low) || channels.contains_key(&(low + 8)))
        .count()
}

// Follow the normal rotation once at startup. The two cursors determine the
// next round (at most 15 channels × 76 frequencies plus the initial state).
// Peer overlap avoidance only reorders visits. Recovery can move the cursor.
fn has_scheduled_lane(
    settings: &Settings,
    i: usize,
    receiver: &Receiver,
    channels: &BTreeMap<u16, u16>,
) -> bool {
    let mut cursors = (0, 0);
    let mut seen = std::collections::BTreeSet::new();
    while seen.insert(cursors) {
        if scheduled_lanes(settings, i, receiver, channels, &mut cursors) > 0 {
            return true;
        }
    }
    false
}

impl PairedSurvey {
    pub fn start(cfg: &Config) -> Result<Option<Self>> {
        let Some(settings) = cfg.talkers.as_ref().filter(|s| s.paired_survey) else {
            return Ok(None);
        };
        ensure!(
            !matches!(settings.bluetooth_windows, Some(0 | 1)),
            "bluetooth_windows must be at least 2 to form a pair"
        );
        ensure!(
            !settings.survey_receivers.is_empty(),
            "survey_receivers is empty"
        );
        // Channel 26 already shares the dedicated BLE 39 dwell.
        let channels: BTreeMap<_, _> = (11..=25)
            .filter(|ch| !settings.fixed_channels().contains(ch))
            .map(|ch| (2405 + (ch - 11) * 5, ch))
            .collect();
        let mut stats = BTreeMap::new();
        for (i, receiver) in cfg.receiver.iter().enumerate() {
            if !receiver.phase_pairs || !settings.survey_enabled(receiver) {
                continue;
            }
            let (_, channel) = channels
                .first_key_value()
                .context("all channels from 11 to 25 are fixed")?;
            let mut entry = Stats {
                name: receiver.name.clone(),
                ..Default::default()
            };
            if !has_scheduled_lane(settings, i, receiver, &channels) {
                // All receivers reserve a sole rotating channel every round.
                // Only a full scan can revisit it, and the set of full-scan
                // pairs is the same for every receiver offset.
                ensure!(
                    channels.len() > 1,
                    "no spare lane revisits the only rotating channel ({channel})"
                );
                let warning = "startup plan has no paired lane on a rotating channel";
                eprintln!(
                    "Paired survey receiver {i} ({:?}): {warning}",
                    receiver.name
                );
                entry.schedule_warning = Some(warning);
            }
            stats.insert(i, entry);
        }
        ensure!(
            !stats.is_empty(),
            "no receiver in survey_receivers has phase_pairs enabled"
        );
        let stats = Arc::new(stats);
        let totals = stats.clone();
        let (tx, rx) = mpsc::sync_channel::<Job>(4);
        let worker = std::thread::Builder::new()
            .name("paired-survey".into())
            .spawn(move || {
                for job in rx {
                    let sample = decode::survey_counts(&job.data);
                    let mut channels = totals[&job.rx].channels.lock().unwrap();
                    let counts = channels.entry(job.channel).or_insert(Counts {
                        listening_mhz: job.listening_mhz,
                        ..Default::default()
                    });
                    counts.windows += 1;
                    counts.frames += sample.frames;
                    counts.us += sample.us;
                    counts.inverted_frames += sample.inverted_frames;
                    counts.inverted_us += sample.inverted_us;
                }
            })?;
        Ok(Some(Self {
            tx,
            worker,
            stats,
            channels,
        }))
    }

    pub fn status(&self) -> (Option<Value>, Option<String>) {
        // A worker panic can poison a counter lock before the thread exits.
        // Snapshot here so the HTTP response never serializes a poisoned lock.
        let stats = serde_json::to_value(self.stats.as_ref()).ok();
        let stopped = stats.is_none() || self.worker.is_finished();
        (
            stats,
            stopped.then(|| "paired survey worker stopped".into()),
        )
    }

    pub(super) fn offer(&self, rx: usize, low: u16, raw: [Vec<u8>; 2]) {
        let Some(stats) = self.stats.get(&rx) else {
            return;
        };
        // Only one of two lanes 8 MHz apart can lie on the 5 MHz grid.
        for (mhz, data) in [low, low + 8].into_iter().zip(raw) {
            if let Some(&channel) = self.channels.get(&mhz) {
                let job = Job {
                    rx,
                    channel,
                    listening_mhz: mhz,
                    data,
                };
                if self.tx.try_send(job).is_err() {
                    stats.skipped.fetch_add(1, Ordering::Relaxed);
                }
                return;
            }
        }
        stats.unmatched_pairs.fetch_add(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_inactive(cfg: &Config, reason: &str) {
        let err = PairedSurvey::start(cfg)
            .err()
            .expect("expected an inactive paired survey");
        assert!(err.to_string().contains(reason), "{err}");
    }

    #[test]
    fn only_opted_in_pairs_and_rotating_channels_participate() {
        let mut cfg = crate::example();
        cfg.talkers = Some(
            toml::from_str(
                r#"channels = [15,25]
            survey_receivers = ["Receiver A", "Receiver B"]"#,
            )
            .unwrap(),
        );
        cfg.receiver[0].phase_pairs = true;
        assert!(PairedSurvey::start(&cfg).unwrap().is_none());
        cfg.talkers.as_mut().unwrap().paired_survey = true;
        let receivers = std::mem::take(&mut cfg.talkers.as_mut().unwrap().survey_receivers);
        assert_inactive(&cfg, "survey_receivers is empty");
        cfg.talkers.as_mut().unwrap().survey_receivers = receivers;
        cfg.receiver[0].phase_pairs = false;
        assert_inactive(&cfg, "phase_pairs");
        cfg.receiver[0].phase_pairs = true;
        let survey = PairedSurvey::start(&cfg).unwrap().unwrap();
        assert!(survey.stats.keys().copied().eq([0]));
        assert!(survey
            .channels
            .values()
            .copied()
            .eq((11..=24).filter(|ch| *ch != 15)));
        for windows in [0, 1] {
            cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(windows);
            assert_inactive(&cfg, "bluetooth_windows");
        }
        cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(2);
        assert!(PairedSurvey::start(&cfg).unwrap().is_some());
        cfg.talkers.as_mut().unwrap().bluetooth_windows = None;
        for fixed in [None, Some((11..=25).collect()), Some((11..=26).collect())] {
            cfg.talkers.as_mut().unwrap().channels = fixed;
            assert_inactive(&cfg, "fixed");
        }
    }

    #[test]
    fn sole_rotating_channel_needs_a_spare_lane() {
        let mut cfg = crate::example();
        cfg.receiver[0].phase_pairs = true;
        cfg.talkers = Some(
            toml::from_str(
                r#"paired_survey = true
            survey_receivers = ["Receiver A"]"#,
            )
            .unwrap(),
        );
        for ch in 11..=25 {
            let settings = cfg.talkers.as_mut().unwrap();
            settings.channels = Some((11..=25).filter(|&c| c != ch).collect());
            settings.bluetooth_windows = None;
            assert_inactive(&cfg, "spare lane");
            cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(76);
            if matches!(ch, 13 | 23) {
                assert!(PairedSurvey::start(&cfg).unwrap().is_some(), "channel {ch}");
            } else {
                assert_inactive(&cfg, "spare lane");
            }
        }
    }

    #[test]
    fn guide_estimates_match_scheduled_lanes_per_round() {
        let mut cfg = crate::example();
        cfg.receiver[0].phase_pairs = true;
        cfg.talkers = Some(
            toml::from_str(
                r#"paired_survey = true
                survey_receivers = ["Receiver A"]
                channels = [15,25]"#,
            )
            .unwrap(),
        );
        // Count opportunities before queueing, independent of decoding success.
        // Use the precision of the estimates in docs/guide.md.
        const ROUNDS: usize = 1300;
        for (windows, expected) in [(None, 0.45..0.55), (Some(76), 11.5..12.5)] {
            cfg.talkers.as_mut().unwrap().bluetooth_windows = windows;
            let settings = cfg.talkers.as_ref().unwrap();
            let survey = PairedSurvey::start(&cfg).unwrap().unwrap();
            for offset in 0..8 {
                let mut cursors = (0, 0);
                let mut lanes = 0;
                for _ in 0..ROUNDS {
                    lanes += scheduled_lanes(
                        settings,
                        offset,
                        &cfg.receiver[0],
                        &survey.channels,
                        &mut cursors,
                    );
                }
                let rate = lanes as f64 / ROUNDS as f64;
                assert!(
                    expected.contains(&rate),
                    "{windows:?}, receiver {offset}: {rate}"
                );
            }
        }
    }

    #[test]
    fn sparse_rotation_warns_without_excluding_either_channel() {
        let mut cfg = crate::example();
        cfg.receiver[0].phase_pairs = true;
        cfg.talkers = Some(
            toml::from_str(
                r#"
            paired_survey = true
            survey_receivers = ["Receiver A"]
            channels = [12,13,14,15,16,17,18,19,20,21,22,23,24]
            bluetooth_windows = 2
        "#,
            )
            .unwrap(),
        );
        let survey = PairedSurvey::start(&cfg).unwrap().unwrap();
        assert!(survey.stats[&0]
            .schedule_warning
            .unwrap()
            .contains("startup"));
        assert_eq!(survey.channels.get(&2405), Some(&11));
        assert_eq!(survey.channels.get(&2475), Some(&25));
        cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(76);
        let full = PairedSurvey::start(&cfg).unwrap().unwrap();
        assert!(full.stats[&0].schedule_warning.is_none());
    }

    fn two_receiver_survey() -> PairedSurvey {
        let mut cfg = crate::example();
        for r in &mut cfg.receiver {
            r.phase_pairs = true;
        }
        cfg.talkers = Some(
            toml::from_str(
                r#"
            paired_survey = true
            survey_receivers = ["Receiver A", "Receiver B"]
            channels = [15,25]
        "#,
            )
            .unwrap(),
        );
        PairedSurvey::start(&cfg).unwrap().unwrap()
    }

    #[test]
    fn busy_worker_limits_the_queue_across_receivers() {
        let survey = two_receiver_survey();
        // Hold the first result at publication. The worker can take at most
        // one job off the four-slot queue, irrespective of thread timing.
        let busy = survey.stats[&0].channels.lock().unwrap();
        for _ in 0..8 {
            for i in 0..2 {
                survey.offer(i, 2410, [vec![0; 50000], vec![0; 50000]]);
            }
        }
        drop(busy);
        assert!(survey.status().1.is_none());
        let skips = |i| survey.stats[&i].skipped.load(Ordering::Relaxed);
        assert!((11..=12).contains(&(skips(0) + skips(1))));
        assert!(skips(0) <= 6 && skips(1) <= 6);
    }

    #[test]
    fn status_survives_interrupted_counter_publication() {
        let survey = two_receiver_survey();
        let (snapshot, error) = survey.status();
        assert!(error.is_none());

        // Reproduce the interval after a panic releases the lock but before
        // the worker thread finishes. The HTTP response is still being built.
        let channels = &survey.stats[&0].channels;
        assert!(std::panic::catch_unwind(|| {
            let _guard = channels.lock().unwrap();
            panic!("interrupted publication");
        })
        .is_err());
        assert!(!survey.worker.is_finished());
        assert_eq!(json!(snapshot)["0"]["name"], "Receiver A");
        let (stats, error) = survey.status();
        assert!(stats.is_none());
        assert_eq!(error.as_deref(), Some("paired survey worker stopped"));
    }

    #[test]
    fn full_or_disconnected_queue_skips_only_eligible_lanes() {
        let (tx, rx) = mpsc::sync_channel(1);
        // Keep the queue full until both offers have arrived, then let
        // the worker take one job and exit while the sender is still live.
        let (release, wait) = mpsc::channel();
        let (taken, result) = mpsc::channel();
        let survey = PairedSurvey {
            tx,
            worker: std::thread::spawn(move || {
                wait.recv().unwrap();
                taken.send(rx.try_recv().unwrap()).unwrap();
            }),
            stats: Arc::new(BTreeMap::from([(1, Stats::default())])),
            channels: BTreeMap::from([(2405, 11), (2410, 12)]),
        };
        survey.offer(0, 2405, [vec![], vec![]]);
        survey.offer(1, 2425, [vec![], vec![]]);
        survey.offer(1, 2402, [vec![1], vec![2]]);
        survey.offer(1, 2405, [vec![], vec![]]);
        assert!(survey.status().1.is_none());
        release.send(()).unwrap();
        let job = result.recv().unwrap();
        assert_eq!(
            (job.rx, job.channel, job.listening_mhz, job.data),
            (1, 12, 2410, vec![2])
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !survey.worker.is_finished() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        let (stats, error) = survey.status();
        assert_eq!(error.as_deref(), Some("paired survey worker stopped"));
        let stats = stats.unwrap();
        assert_eq!(stats["1"]["skipped"], 1);
        assert_eq!(stats["1"]["unmatched_pairs"], 1);
        survey.offer(1, 2405, [vec![], vec![]]);
        assert_eq!(survey.status().0.unwrap()["1"]["skipped"], 2);
    }
}
