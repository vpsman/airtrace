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
    pub fn start(cfg: &Config) -> Option<Self> {
        let settings = cfg.talkers.as_ref()?;
        if !settings.paired_survey || matches!(settings.bluetooth_windows, Some(0 | 1)) {
            return None;
        }
        let stats: BTreeMap<_, _> = cfg
            .receiver
            .iter()
            .enumerate()
            .filter(|(_, r)| r.phase_pairs && settings.survey_enabled(r))
            .map(|(i, _)| (i, Stats::default()))
            .collect();
        // Channel 26 already shares the dedicated BLE 39 dwell.
        let channels: BTreeMap<_, _> = (11..=25)
            .filter(|ch| !settings.fixed_channels().contains(ch))
            .map(|ch| (2405 + (ch - 11) * 5, ch))
            .collect();
        if stats.is_empty() || channels.is_empty() {
            return None;
        }
        if channels.len() == 1 {
            // Every round reserves the only rotating channel for its dedicated
            // dwell. Only a full scan can revisit it on a spare Classic lane.
            // Full scans pair the same set regardless of the receiver offset.
            let mhz = *channels.first_key_value()?.0;
            if settings.bluetooth_windows != Some(76)
                || !phase::pairs(settings.bluetooth_plan(0, &mut 0, Some(mhz), true))
                    .into_iter()
                    .filter_map(|(f, two)| phase::pair_low(f, two, true))
                    .any(|low| low == mhz || low + 8 == mhz)
            {
                return None;
            }
        }
        let stats = Arc::new(stats);
        let totals = stats.clone();
        let (tx, rx) = mpsc::sync_channel::<Job>(4);
        if let Err(e) = std::thread::Builder::new()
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
            })
        {
            eprintln!("Paired survey unavailable: {e}");
            return None;
        }
        Some(Self {
            tx,
            stats,
            channels,
        })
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
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(Survey::start(&cfg).is_none());
        cfg.talkers.as_mut().unwrap().paired_survey = true;
        cfg.receiver[0].phase_pairs = false;
        assert!(Survey::start(&cfg).is_none());
        cfg.receiver[0].phase_pairs = true;
        let survey = Survey::start(&cfg).unwrap();
        assert!(survey.stats().keys().copied().eq([0]));
        assert!(survey
            .channels
            .values()
            .copied()
            .eq((11..=24).filter(|ch| *ch != 15)));
        for windows in [0, 1, 2] {
            cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(windows);
            assert_eq!(
                Survey::start(&cfg).is_some(),
                windows >= 2,
                "windows={windows}"
            );
        }
        cfg.talkers.as_mut().unwrap().bluetooth_windows = None;
        for fixed in [None, Some((11..=25).collect()), Some((11..=26).collect())] {
            cfg.talkers.as_mut().unwrap().channels = fixed;
            assert!(Survey::start(&cfg).is_none());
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
            assert!(Survey::start(&cfg).is_none(), "channel {ch}");
            cfg.talkers.as_mut().unwrap().bluetooth_windows = Some(76);
            assert_eq!(
                Survey::start(&cfg).is_some(),
                matches!(ch, 13 | 23),
                "channel {ch}"
            );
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
    }
}
