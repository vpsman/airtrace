//! Best-effort 802.15.4 counts from lower-rate paired Bluetooth lanes.
//! Never pass these samples through Window, live state or the recorder.
use super::*;
use std::sync::{atomic::AtomicU64, mpsc};

#[derive(Default, Serialize)]
struct Counts {
    windows: u64,
    frames: u64,
    us: u64,
}

#[derive(Default, Serialize)]
pub struct Stats {
    name: String,
    unmatched_pairs: AtomicU64,
    skipped: AtomicU64,
    channels: Mutex<BTreeMap<u16, Counts>>,
}

struct Job {
    rx: usize,
    channel: u16,
    data: Vec<u8>,
}

pub struct Survey {
    tx: mpsc::SyncSender<Job>,
    stats: Arc<BTreeMap<usize, Stats>>,
    channels: BTreeMap<u16, u16>,
}

impl Survey {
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
        let stats: BTreeMap<_, _> = cfg
            .receiver
            .iter()
            .enumerate()
            .filter(|(_, r)| r.phase_pairs && settings.survey_enabled(r))
            .map(|(i, r)| {
                (
                    i,
                    Stats {
                        name: r.name.clone(),
                        ..Default::default()
                    },
                )
            })
            .collect();
        ensure!(
            !stats.is_empty(),
            "no receiver in survey_receivers has phase_pairs enabled"
        );
        // Channel 26 already shares the dedicated BLE 39 dwell.
        let channels: BTreeMap<_, _> = (11..=25)
            .filter(|ch| !settings.fixed_channels().contains(ch))
            .map(|ch| (2405 + (ch - 11) * 5, ch))
            .collect();
        let (&mhz, &channel) = channels
            .first_key_value()
            .context("all channels from 11 to 25 are fixed")?;
        if channels.len() == 1 {
            // Every round reserves the only rotating channel for its dedicated
            // dwell. Only a full scan can revisit it on a spare Classic lane.
            // Full scans pair the same set regardless of the receiver offset.
            ensure!(
                settings.full_bluetooth_scan()
                    && phase::pairs(settings.bluetooth_plan(0, &mut 0, Some(mhz), true))
                        .into_iter()
                        .filter_map(|(f, two)| phase::pair_low(f, two, true))
                        .any(|low| low == mhz || low + 8 == mhz),
                "no spare lane revisits the only rotating channel ({channel})"
            );
        }
        let stats = Arc::new(stats);
        let totals = stats.clone();
        let (tx, rx) = mpsc::sync_channel::<Job>(4);
        std::thread::Builder::new()
            .name("paired-survey".into())
            .spawn(move || {
                for job in rx {
                    let (frames, us) = decode::survey_counts(&job.data);
                    let mut channels = totals[&job.rx].channels.lock().unwrap();
                    let counts = channels.entry(job.channel).or_default();
                    counts.windows += 1;
                    counts.frames += frames;
                    counts.us += us;
                }
            })?;
        Ok(Some(Self {
            tx,
            stats,
            channels,
        }))
    }

    pub fn stats(&self) -> &BTreeMap<usize, Stats> {
        &self.stats
    }

    pub(super) fn offer(&self, rx: usize, low: u16, raw: [Vec<u8>; 2]) {
        let Some(stats) = self.stats.get(&rx) else {
            return;
        };
        // Only one of two lanes 8 MHz apart can lie on the 5 MHz grid.
        for (mhz, data) in [low, low + 8].into_iter().zip(raw) {
            if let Some(&channel) = self.channels.get(&mhz) {
                if self.tx.try_send(Job { rx, channel, data }).is_err() {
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
        let err = Survey::start(cfg)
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
        assert!(Survey::start(&cfg).unwrap().is_none());
        cfg.talkers.as_mut().unwrap().paired_survey = true;
        let receivers = std::mem::take(&mut cfg.talkers.as_mut().unwrap().survey_receivers);
        assert_inactive(&cfg, "survey_receivers is empty");
        cfg.talkers.as_mut().unwrap().survey_receivers = receivers;
        cfg.receiver[0].phase_pairs = false;
        assert_inactive(&cfg, "phase_pairs");
        cfg.receiver[0].phase_pairs = true;
        let survey = Survey::start(&cfg).unwrap().unwrap();
        assert!(survey.stats().keys().copied().eq([0]));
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
        assert!(Survey::start(&cfg).unwrap().is_some());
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
                assert!(Survey::start(&cfg).unwrap().is_some(), "channel {ch}");
            } else {
                assert_inactive(&cfg, "spare lane");
            }
        }
    }

    #[test]
    fn full_or_disconnected_queue_skips_only_eligible_lanes() {
        let (tx, rx) = mpsc::sync_channel(1);
        let survey = Survey {
            tx,
            stats: Arc::new(BTreeMap::from([(1, Stats::default())])),
            channels: BTreeMap::from([(2405, 11), (2410, 12)]),
        };
        survey.offer(0, 2405, [vec![], vec![]]);
        survey.offer(1, 2425, [vec![], vec![]]);
        survey.offer(1, 2402, [vec![1], vec![2]]);
        survey.offer(1, 2405, [vec![], vec![]]);
        let job = rx.try_recv().unwrap();
        assert_eq!((job.rx, job.channel, job.data), (1, 12, vec![2]));
        drop(rx);
        survey.offer(1, 2405, [vec![], vec![]]);
        assert_eq!(survey.stats[&1].skipped.load(Ordering::Relaxed), 2);
        assert_eq!(survey.stats[&1].unmatched_pairs.load(Ordering::Relaxed), 1);
    }
}
