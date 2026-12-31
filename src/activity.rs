//! Candidate signals only. A sweep contains neither PHY headers nor device IDs.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Burst {
    pub hop: usize,
    pub us: u32,
    pub rise: u8,
}

// Look inside a dwell, before FFT averaging hides short transmissions.
// Remove the constant complex offset using the dwell mean. Reject bursts
// cut off at either edge since the receiver may still be settling.
pub fn measure(hop: usize, iq: &[u8]) -> Option<Burst> {
    const SAMPLES: usize = 16; // 64 us at 250 kS/s
    let (pairs, _) = iq.as_chunks::<2>();
    let n = pairs.len() as f32;
    let (i, q) = pairs
        .iter()
        .fold((0., 0.), |(i, q), p| (i + p[0] as f32, q + p[1] as f32));
    let (i, q) = (i / n, q / n);
    let powers: Vec<f32> = pairs
        .as_chunks::<SAMPLES>()
        .0
        .iter()
        .map(|block| {
            block
                .iter()
                .map(|p| (p[0] as f32 - i).powi(2) + (p[1] as f32 - q).powi(2))
                .sum::<f32>()
                / SAMPLES as f32
        })
        .collect();
    if powers.len() < 8 {
        return None;
    }
    let mut levels = powers.clone();
    let floor = levels
        .select_nth_unstable_by(powers.len() / 2, f32::total_cmp)
        .1
        .max(1.);
    let mut best = None;
    let mut start = 0;
    for (k, &v) in powers.iter().enumerate() {
        if v >= floor * 10. {
            continue;
        }
        if start > 0 && k >= start + 2 {
            let peak = powers[start..k].iter().copied().fold(0., f32::max);
            let rise = (10. * (peak / floor).log10()).round() as u8;
            if rise >= 13 && best.as_ref().is_none_or(|b: &Burst| rise > b.rise) {
                best = Some(Burst {
                    hop,
                    us: ((k - start) * 64) as u32,
                    rise,
                });
            }
        }
        start = k + 1;
    }
    best
}

#[derive(Default)]
struct Track {
    times: BTreeSet<u64>,
    audio: BTreeSet<u64>,
    pulses: Vec<(u64, usize, u32, u8)>,
    strongest: Option<(i8, u64, usize)>,
}
impl Track {
    fn see(&mut self, t: u64, hop: usize, s: &Signal, pulse: Option<&Burst>) {
        self.times.insert(t);
        let k = (hop * 4..(hop * 4 + 4).min(N))
            .max_by_key(|&k| s.bins[k])
            .unwrap();
        let db = s.bins[k] - s.floor;
        if self.strongest.is_none_or(|x| db >= x.0) {
            self.strongest = Some((db, t, k))
        }
        if let Some(p) = pulse {
            self.pulses.push((t, hop, p.us, p.rise))
        }
    }
    fn describe(&self, rx: usize, kind: &str, channel: Option<u8>, why: &str) -> Value {
        let (db, t, k) = self.strongest.unwrap();
        let pulse = self.pulses.iter().max_by_key(|p| p.3);
        json!({"audio":self.audio.len(),"rx":rx,"kind":kind,"channel":channel,"why":why,"hits":self.times.len(),
         "first":self.times.first(),"last":self.times.last(),"times":self.times,"db":db,"t":t,"peak":k,
         "bursts":self.pulses.len(),"us":pulse.map(|p|p.2),"rise":pulse.map(|p|p.3)})
    }
}

// The midpoint of hop h in tenths of a MHz above 2400.
fn distance(h: usize, mhz: usize) -> usize {
    (2 * h + 1).abs_diff(10 * mhz)
}

pub fn report(frames: &[Frame], cfg: &Config) -> Value {
    let mut signals = Vec::new();
    let mut coverage = vec![];
    for rx in 0..cfg.receiver.len() {
        let mut hops: BTreeMap<usize, Track> = BTreeMap::new();
        let mut rows = 0;
        let mut measured = 0;
        for f in frames {
            let Some(Some(s)) = f.rows.get(rx) else {
                continue;
            };
            rows += 1;
            if s.bursts.is_some() {
                measured += 1;
            }
            let mut bursts = s.bursts.as_deref().unwrap_or_default().iter().peekable();
            for (h, chunk) in s.bins.chunks(4).enumerate() {
                let pulse = bursts.next_if(|p| p.hop == h);
                if pulse.is_some() || chunk.iter().any(|x| *x - s.floor >= cfg.event_db) {
                    let track = hops.entry(h).or_default();
                    track.see(f.t, h, s, pulse);
                    if f.audio.as_ref().is_some_and(|a| {
                        a.channels
                            .iter()
                            .any(|c| distance(h, (*c as usize).saturating_sub(2400)) <= 10)
                    }) {
                        track.audio.insert(f.t);
                    }
                }
            }
        }
        coverage.push(json!({"rows":rows,"timed":measured}));
        // Compare each centre with the same total width in adjacent guard
        // bands. Count at most one hit per sweep, independently per receiver.
        let mut candidates = Vec::new();
        for (ch, fc) in
            (11u8..=26)
                .map(|ch| (ch, 5 * (ch - 10) as usize))
                .chain([(37, 2), (38, 26), (39, 80)])
        {
            let ble = ch >= 37;
            let width = if ble { 4 } else { 6 };
            let mut track = Track::default();
            let mut guard = BTreeSet::new();
            let mut distinct = BTreeSet::new();
            for (&h, s) in &hops {
                let d = distance(h, fc);
                if d >= width && !(14..14 + width).contains(&d) {
                    continue;
                }
                for &(t, _, us, _) in &s.pulses {
                    if s.audio.contains(&t) {
                        continue;
                    }
                    if !(if ble { 128..=576 } else { 640..=4480 }).contains(&us) {
                        continue;
                    }
                    if d < width {
                        let row = frames.iter().find(|f| f.t == t).unwrap().rows[rx]
                            .as_ref()
                            .unwrap();
                        track.see(
                            t,
                            h,
                            row,
                            row.bursts.as_ref().unwrap().iter().find(|b| b.hop == h),
                        );
                        distinct.insert(h);
                    } else if (14..14 + width).contains(&d) {
                        guard.insert(t);
                    }
                }
            }
            if track.times.len() >= 3 && distinct.len() >= 2 && track.times.len() > 2 * guard.len()
            {
                candidates.push((ch, track))
            }
        }
        let ble_channels = candidates
            .iter()
            .filter(|(c, _)| matches!(c, 37 | 38))
            .count();
        let mut explained = BTreeSet::new();
        for (ch, track) in candidates {
            let (kind, why) = if ch >= 37 {
                if ble_channels < 2 {
                    continue;
                }
                (
                    "ble",
                    "Short bursts concentrated on at least two BLE advertising frequencies",
                )
            } else {
                (
                    "zigbee",
                    "Repeated longer bursts near an IEEE 802.15.4 channel centre",
                )
            };
            // One BLE advertising channel and Zigbee 26 share 2480 MHz.
            // Do not label ambiguous evidence as a protocol.
            if ch == 26 || ch == 39 {
                continue;
            }
            for &(_, h, _, _) in &track.pulses {
                explained.insert(h);
            }
            signals.push(track.describe(rx, kind, Some(ch), why));
        }
        for (h, track) in hops {
            if explained.contains(&h) && track.audio.is_empty() {
                continue;
            }
            let why = if !track.audio.is_empty() {
                "Near an active wireless-audio hop during one or more observations"
            } else if distance(h, 80) < 6 {
                "Shared spectrum · Zigbee / Thread 26 and BLE advertising 39"
            } else if track.pulses.is_empty() {
                "Spectral peak without a matching burst pattern"
            } else {
                "Bursts without a distinctive channel pattern"
            };
            signals.push(track.describe(rx, "unknown", None, why));
        }
    }
    signals.sort_by_key(|x| {
        std::cmp::Reverse((x["hits"].as_u64(), x["last"].as_u64(), x["db"].as_i64()))
    });
    json!({"signals":signals,"coverage":coverage,"times":frames.iter().map(|x|x.t).collect::<Vec<_>>()})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_pulses() {
        let mut data = vec![128; 8192];
        let fill = |slice: &mut [u8]| {
            for (j, v) in slice.iter_mut().enumerate() {
                *v = if j % 4 < 2 { 88 } else { 168 }
            }
        };
        assert!(measure(1, &data).is_none());
        fill(&mut data[1024..1184]);
        assert_eq!(measure(1, &data).unwrap().us, 320);
        fill(&mut data);
        assert!(measure(1, &data).is_none());
        data[256..].fill(128);
        assert!(measure(1, &data).is_none());
    }
    #[test]
    fn candidates_are_conservative() {
        let cfg = example();
        let mut frames: Vec<_> = (1..=60)
            .map(|i| radio::demo_frame(i * 2000, &cfg))
            .collect();
        let count = |fs: &[Frame], kind: &str| {
            report(fs, &cfg)["signals"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["kind"] == kind)
                .count()
        };
        assert_eq!(count(&frames, "ble"), 4);
        assert_eq!(count(&frames, "zigbee"), 2);
        assert_eq!(count(&frames[..1], "ble"), 0);
        for f in &mut frames {
            f.audio.as_mut().unwrap().channels.extend([2402, 2406]);
        }
        assert_eq!(count(&frames, "ble"), 0);
        assert_eq!(count(&frames, "zigbee"), 0);
        for f in &mut frames {
            f.audio = None;
            for s in f.rows.iter_mut().flatten() {
                s.bursts = None;
            }
        }
        assert_eq!(count(&frames, "ble") + count(&frames, "zigbee"), 0);
        assert!(count(&frames, "unknown") > 0);
    }
}
