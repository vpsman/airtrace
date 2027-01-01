use crate::{now, Config, Frame, Receiver, Signal, N};
use anyhow::{ensure, Result};
use rustfft::{num_complex::Complex32 as C, FftPlanner};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

// Keep the central 200 kHz of a 250 kS/s complex stream. Each output
// value represents the mean spectral density in a 50 kHz sub-band.
fn tune(stream: &mut impl Write, cmd: u8, n: u32) -> Result<()> {
    let mut buf = [cmd; 5];
    buf[1..].copy_from_slice(&n.to_be_bytes());
    stream.write_all(&buf)?;
    Ok(())
}

const FFT: usize = 512;
// Negative bins -204..=-103, -102..=-3, then positive bins 3..=102 and 103..=204.
const GROUPS: [std::ops::Range<usize>; 4] = [308..410, 410..510, 3..103, 103..205];
const HOPS: usize = N.div_ceil(4);

#[derive(Default)]
pub struct Round {
    pub phase: bool,
    pub wifi: bool,
}

// The last round always follows publication of the completed sweep. Share
// a single reconnect when both listeners are due at the same hop.
pub fn breaks(r: &Receiver, cfg: &Config, hops: usize) -> BTreeMap<usize, Round> {
    let mut plan = BTreeMap::<usize, Round>::new();
    if r.whole_sweeps {
        return plan;
    }
    if let Some(phase) = &cfg.talkers {
        for n in 1..phase.rounds {
            plan.entry(n * hops / phase.rounds).or_default().phase = true;
        }
    }
    if let Some(wifi) = cfg.wifi.as_ref().filter(|w| w.enabled(r)) {
        for n in 1..wifi.rounds {
            plan.entry(n * hops / wifi.rounds).or_default().wifi = true;
        }
    }
    plan
}

fn spectrum_stream(addr: SocketAddr) -> Result<TcpStream> {
    let timeout = Duration::from_secs(3);
    let mut s = TcpStream::connect_timeout(&addr, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    s.set_nodelay(true)?;
    let mut hdr = [0; 12];
    s.read_exact(&mut hdr)?;
    ensure!(hdr.starts_with(b"RTL0"), "Expected an rtl_tcp RTL0 header");
    tune(&mut s, 2, 250000)?;
    Ok(s)
}

pub fn sweep(
    r: &Receiver,
    cfg: &Config,
    progress: impl Fn(&[i8]),
    listen: impl Fn(&Round),
) -> Result<(Vec<i8>, Vec<crate::activity::Burst>)> {
    let plan = breaks(r, cfg, HOPS);
    let mut s = spectrum_stream(r.address)?;
    let fft = FftPlanner::new().plan_fft_forward(FFT);
    let mut bursts = Vec::new();
    let mut bins = Vec::with_capacity(N + 2);
    let win: Vec<_> = (0..FFT)
        .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / FFT as f32).cos())
        .collect();
    let offset = cfg.settle_ms * 500;
    let transforms = (cfg.dwell_ms * 250).div_ceil(FFT);
    let mut wire = vec![0; offset + transforms * 2 * FFT];
    let mut scratch = vec![C::default(); fft.get_inplace_scratch_len()];
    let mut samples = [C::default(); FFT];
    for i in 0..HOPS {
        tune(&mut s, 1, 2_400_100_000 + i as u32 * 200000)?;
        // No tune acknowledgement in rtl_tcp. Drain old samples and PLL settling.
        s.read_exact(&mut wire)?;
        let data = &wire[offset..];
        if let Some(b) = crate::activity::measure(i, data) {
            bursts.push(b)
        }
        let mut sum = [0f64; 4];
        for part in data.as_chunks::<{ 2 * FFT }>().0 {
            for (j, iq) in part.as_chunks::<2>().0.iter().enumerate() {
                samples[j] = C::new(iq[0] as f32 - 127.5, iq[1] as f32 - 127.5) * (win[j] / 128.);
            }
            fft.process_with_scratch(&mut samples, &mut scratch);
            for (acc, group) in sum.iter_mut().zip(GROUPS) {
                for z in &samples[group] {
                    *acc += z.norm_sqr() as f64;
                }
            }
        }
        for k in 0..4 {
            // Hann equivalent noise bandwidth. Sum power per sub-band,
            // normalised to unit complex sinusoid, correcting skipped DC bins.
            let p = sum[k] * 102.4
                / ((GROUPS[k].len() * transforms) as f64 * 0.375 * (FFT * FFT) as f64);
            bins.push((10. * p.log10()).round().clamp(-110., 0.) as i8);
        }
        let round = plan.get(&(i + 1));
        if i % 2 == 0 || bins.len() >= N || round.is_some() {
            progress(&bins[..bins.len().min(N)]);
        }
        if let Some(round) = round {
            // The firmware accepts one client. Resume on a fresh stream
            // with the usual retune and settling discard at the next hop.
            drop(s);
            listen(round);
            s = spectrum_stream(r.address)?;
        }
    }
    bins.truncate(N);
    Ok((bins, bursts))
}

fn median(bins: &[i8]) -> i8 {
    let mut tmp = bins.to_vec();
    *tmp.select_nth_unstable(bins.len() / 2).1
}

pub fn analyse(bins: Vec<i8>, elapsed: u64, busy_db: i8) -> Signal {
    let floor = median(&bins);
    let busy = (100 * bins.iter().filter(|&&x| x >= floor + busy_db).count() / N) as u8;
    Signal {
        bursts: None,
        wideband: None,
        bins,
        elapsed,
        floor,
        busy,
    }
}

// Join short notches, retain the strongest four distinct peaks per receiver.
// A sustained signal remains visible on the plots without a new alert each sweep.
pub fn detect(f: &mut Frame, previous: Option<&Frame>, cfg: &Config) {
    for (rx, row) in f.rows.iter().enumerate() {
        let Some(s) = row else { continue };
        let prev = previous
            .filter(|p| f.t.saturating_sub(p.t) < 180_000)
            .and_then(|p| p.rows.get(rx))
            .and_then(Option::as_ref);
        let mut hits = vec![];
        let mut i = 0;
        while i < N {
            if s.bins[i] - s.floor < cfg.event_db {
                i += 1;
                continue;
            }
            let lo = i;
            let mut hi = i;
            let mut peak = i;
            i += 1;
            while i < N && i <= hi + 4 {
                if s.bins[i] - s.floor >= cfg.event_db - 4 {
                    hi = i;
                }
                if s.bins[i] > s.bins[peak] {
                    peak = i;
                }
                i += 1;
            }
            let db = s.bins[peak] - s.floor;
            if prev.is_some_and(|p| {
                p.bins[lo..=hi]
                    .iter()
                    .any(|x| *x - p.floor >= cfg.event_db - 3 && *x - p.floor > db - 8)
            }) {
                continue;
            }
            hits.push(crate::Event {
                t: f.t,
                rx,
                lo,
                hi,
                peak,
                db,
            });
        }
        hits.sort_by_key(|e| -e.db);
        f.events.extend(hits.into_iter().take(4));
    }
}

pub const STEP: u64 = 2000;
pub fn demo_frame(t: u64, c: &Config) -> Frame {
    let n = t / STEP;
    let mut f = Frame {
        audio: None,
        t,
        rows: vec![],
        events: vec![],
    };
    f.audio = Some(crate::audio::demo(t));
    for r in 0..c.receiver.len() {
        let mut z = (n + 1) * 32347 + r as u64;
        let mut bins = vec![];
        let pulse = |x: f64, mu: f64, w: f64| (-((x - mu) / w).powi(2)).exp();
        for i in 0..N {
            z ^= z << 13;
            z ^= z >> 7;
            z ^= z << 17;
            let x = (i as f64 + 0.5) * 0.05;
            let a = r % 2 == 0;
            let noise = ((z % 1000) as f64 / 100. - 5.) + 1.7 * (x * 3. + n as f64).sin();
            let mut v = -84. + noise + if a { 0. } else { 2. };
            for (mu, w, h) in [
                (12., 6.7, if a { 21. } else { 12. }),
                (37., 7., if a { 11. } else { 20. }),
                (62., 6., if a { 17. } else { 12. }),
            ] {
                v += pulse(x, mu, w) * h * (0.7 + 0.32 * (n as f64 * 0.41 + mu).sin());
            }
            v += pulse(x, 19.75, 0.32) * if a { 31. } else { 19. };
            v += pulse(x, 44.5, 0.44) * if a { 39. } else { 21. };
            v += pulse(x, 73., 0.62) * if a { 14. } else { 32. };
            if n % 16 < 6 {
                v += pulse(x, 51., 3.) * if a { 17. } else { 33. };
            }
            if n % 7 < 2 {
                v += pulse(x, ((n / 7 * 19) % 78 + 2) as f64, 0.67) * 27.;
            }
            bins.push(v.round().clamp(-105., -10.) as i8);
        }
        let mut bursts = vec![];
        for (center, period, us) in [(2, 4, 320), (5, 3, 1152), (26, 5, 256), (80, 4, 320)] {
            if !n.is_multiple_of(period) {
                continue;
            }
            let hop = center * 5 - 1 + ((n / period) % 2) as usize;
            bursts.push(crate::activity::Burst { hop, us, rise: 24 });
            for v in &mut bins[4 * hop..4 * hop + 4] {
                *v = (*v + 20).min(-10)
            }
        }
        let mut row = analyse(bins, 1700, c.busy_db);
        row.bursts = Some(bursts);
        f.rows.push(Some(row));
    }
    f
}
pub fn demo_time() -> u64 {
    now() / STEP * STEP
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fft_groups_match_the_frequency_grid() {
        for k in 0..FFT {
            let bin = (k as i32 + 256) % 512 - 256;
            let expected = (3..=204)
                .contains(&bin.abs())
                .then(|| ((bin * 250 + 51200) / 25600) as usize);
            assert_eq!(GROUPS.iter().position(|group| group.contains(&k)), expected);
        }
    }

    #[test]
    fn shared_rounds_respect_enabled_modes() {
        let mut cfg = crate::example();
        cfg.talkers = Some(toml::from_str("channels = [15, 25]").unwrap());
        cfg.wifi = Some(toml::from_str("channels = [1, 6]").unwrap());
        cfg.validate().unwrap();
        assert!(breaks(&cfg.receiver[0], &cfg, HOPS).is_empty());

        cfg.talkers.as_mut().unwrap().rounds = 2;
        cfg.wifi.as_mut().unwrap().rounds = 4;
        cfg.validate().unwrap();
        for r in &cfg.receiver {
            let plan = breaks(r, &cfg, HOPS);
            assert_eq!(plan.keys().copied().collect::<Vec<_>>(), [104, 209, 313]);
            assert!(plan.values().all(|round| round.wifi));
            assert!(!plan[&104].phase && plan[&209].phase && !plan[&313].phase);
        }
        cfg.wifi.as_mut().unwrap().receivers = vec!["Receiver A".into()];
        let other = breaks(&cfg.receiver[1], &cfg, HOPS);
        assert_eq!(other.len(), 1);
        assert!(other[&209].phase && !other[&209].wifi);
        cfg.talkers = None;
        assert!(breaks(&cfg.receiver[1], &cfg, HOPS).is_empty());
        assert_eq!(breaks(&cfg.receiver[0], &cfg, HOPS).len(), 3);

        cfg.wifi.as_mut().unwrap().rounds = 5;
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn wire_format() {
        let mut b = vec![];
        tune(&mut b, 1, 2_412_000_000).unwrap();
        assert_eq!(&b[1..], &2412000000u32.to_be_bytes());
        assert_eq!(b[0], 1)
    }
    #[test]
    fn edges_and_persistence() {
        let c = crate::example();
        let mut b = vec![-70; N];
        b[0] = -40;
        b[N - 1] = -48;
        let mut f = Frame {
            audio: None,
            t: 12345,
            rows: vec![Some(analyse(b, 123, c.busy_db)), None],
            events: vec![],
        };
        detect(&mut f, None, &c);
        assert_eq!(f.events.len(), 2);
        let p = f.clone();
        f.t += 100;
        f.events.clear();
        detect(&mut f, Some(&p), &c);
        assert!(f.events.is_empty());
    }
}
