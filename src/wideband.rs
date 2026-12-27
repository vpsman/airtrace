//! AT-FFT02 receiver spectra. Preserve the same 50 kHz grid as the I/Q path.
//! Non-contiguous FFTs do not provide continuous burst duration measurements.
use crate::{radio, Config, Receiver, N};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    net::TcpStream,
    time::{Duration, Instant},
};

const CENTRES: [u16; 9] = [2406, 2415, 2424, 2433, 2442, 2451, 2460, 2469, 2478];
const SHOTS: usize = 720;
const FFT: usize = 1024;
const HEADER: usize = 20 + 5 * SHOTS;
const SIZE: usize = HEADER + 10 * FFT;
const TICKS: u32 = 6144; // 1024 samples at 40 MS/s, CPU clock 240 MHz

#[derive(Serialize, Deserialize, Clone)]
pub struct Timing {
    spectrum_ms: u64,
    median_gap_us: f64,
    max_gap_us: f64,
    sampled_pct: f64,
    // Fraction of possible 128 us pulse starts *within each capture train*
    // that land entirely in a gap. This is a timing model, not a packet count.
    missed_128_pct: f64,
}

#[derive(Default)]
struct Stats {
    gaps: Vec<u32>,
    span: u64,
    missed: u64,
}

fn report(r: &Receiver, mhz: u16) -> Result<Vec<u8>> {
    let timeout = Duration::from_secs(3);
    let mut s = TcpStream::connect_timeout(&r.address, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    let [hi, lo] = mhz.to_be_bytes();
    let [a, b] = (SHOTS as u16).to_be_bytes();
    s.write_all(&[0xe7, a, b, hi, lo])?;
    let mut greeting = [0; 12];
    s.read_exact(&mut greeting)?;
    ensure!(greeting.starts_with(b"RTL0"), "Invalid greeting");
    let mut buf = vec![0; SIZE];
    for _ in 0..=32 {
        s.read_exact(&mut buf[..8])?;
        if &buf[..8] == b"AT-FFT02" {
            s.read_exact(&mut buf[8..])?;
            return Ok(buf);
        }
        s.read_exact(&mut buf[8..1440])?;
    }
    anyhow::bail!("No AT-FFT02 acknowledgement")
}

fn decode(buf: &[u8], mhz: u16, stats: &mut Stats) -> Result<Vec<f64>> {
    ensure!(
        buf.len() == SIZE && &buf[..8] == b"AT-FFT02",
        "Invalid FFT report"
    );
    let word = |i: usize| u32::from_le_bytes(buf[i..i + 4].try_into().unwrap());
    ensure!(
        word(8) == mhz as u32 && word(16) == SHOTS as u32 && word(20) == 0,
        "FFT tuning or count mismatch"
    );
    let mut prev = 0;
    for i in 1..SHOTS {
        let t = word(20 + 4 * i);
        ensure!(t >= prev + TICKS && t <= 120_000_000, "Invalid FFT clock");
        let gap = t - prev - TICKS;
        stats.gaps.push(gap);
        stats.missed += gap.saturating_sub(128 * 240) as u64;
        prev = t;
    }
    ensure!(
        prev + TICKS <= word(12).saturating_mul(240),
        "Invalid FFT span"
    );
    stats.span += (prev + TICKS) as u64;
    let mut mean = Vec::with_capacity(FFT);
    for i in 0..FFT {
        let power = f32::from_bits(word(HEADER + 4 * i)) as f64;
        let peak = word(HEADER + 4 * (FFT + i));
        let pos = HEADER + 8 * FFT + 2 * i;
        let index = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
        ensure!(
            index < SHOTS && peak <= 1 << 31 && power >= 0. && power <= peak as f64 * 1.0001,
            "Invalid FFT power"
        );
        mean.push(power / (32768. * 32768. * 0.375));
    }
    ensure!(mean.iter().any(|p| *p > 0.), "Empty spectrum");
    Ok(mean)
}

// Use units of 1/32 kHz: input cell = 1250, output cell = 1600.
// Avoid the centre ±250 kHz and edges beyond ±9.5 MHz, including cell margins.
fn source(bin: usize) -> (usize, i32) {
    let mid = bin as i32 * 1600 + 800;
    CENTRES
        .iter()
        .enumerate()
        .map(|(i, &m)| (i, mid - (m as i32 - 2400) * 32000))
        .filter(|(_, x)| (9425..=302575).contains(&x.abs()))
        .min_by_key(|(_, x)| x.abs())
        .expect("fixed grid fully covered")
}

fn integrate(power: &[f64], mid: i32) -> i8 {
    let left = mid - 800;
    let first = (left + 625).div_euclid(1250);
    let mut sum = 0.;
    for k in first..first + 3 {
        let overlap = ((left + 1600).min(k * 1250 + 625) - left.max(k * 1250 - 625)).max(0);
        sum += power[k.rem_euclid(FFT as i32) as usize] * overlap as f64 / 1250.;
    }
    (10. * sum.log10()).round().clamp(-110., 0.) as i8
}

pub fn sweep(
    r: &Receiver,
    cfg: &Config,
    progress: impl Fn(&[i8]),
    listen: impl Fn(&radio::Round),
) -> Result<(Vec<i8>, Timing)> {
    let plan = radio::breaks(r, cfg, CENTRES.len());
    let mut stats = Stats::default();
    let mut bins = Vec::with_capacity(N);
    let mut reports = Vec::new();
    let mut elapsed = Duration::ZERO;
    for (i, mhz) in CENTRES.into_iter().enumerate() {
        let start = Instant::now();
        reports.push(decode(&report(r, mhz)?, mhz, &mut stats)?);
        while bins.len() < N {
            let (j, x) = source(bins.len());
            if j > i {
                break;
            }
            bins.push(integrate(&reports[j], x));
        }
        elapsed += start.elapsed();
        progress(&bins);
        if let Some(round) = plan.get(&(i + 1)) {
            listen(round);
        }
    }
    ensure!(bins.len() == N, "Incomplete wideband coverage");
    let mid = stats.gaps.len() / 2;
    let median = *stats.gaps.select_nth_unstable(mid).1;
    let count = CENTRES.len() as u64;
    Ok((
        bins,
        Timing {
            spectrum_ms: elapsed.as_millis() as u64,
            median_gap_us: median as f64 / 240.,
            max_gap_us: *stats.gaps.iter().max().unwrap() as f64 / 240.,
            sampled_pct: 100. * (count * SHOTS as u64 * TICKS as u64) as f64 / stats.span as f64,
            missed_128_pct: 100. * stats.missed as f64 / (stats.span - count * 128 * 240) as f64,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grid_excludes_notches_and_preserves_flat_density() {
        let mut power = vec![1e-5; FFT];
        for (i, p) in power.iter_mut().enumerate() {
            let distance = i.min(FFT - i) * 1250;
            if !(8000..=304000).contains(&distance) {
                *p = 1.;
            }
        }
        for i in 0..N {
            let (_, mid) = source(i);
            assert_eq!(integrate(&power, mid), -49);
        }
    }
    #[test]
    fn report_integrity() {
        let mut b = vec![0; SIZE];
        b[..8].copy_from_slice(b"AT-FFT02");
        for (i, n) in [2406u32, 100000, 720].into_iter().enumerate() {
            b[8 + 4 * i..12 + 4 * i].copy_from_slice(&n.to_le_bytes());
        }
        for i in 0..SHOTS {
            b[20 + 4 * i..24 + 4 * i].copy_from_slice(&(i as u32 * 24000).to_le_bytes());
        }
        b[HEADER..HEADER + 4].copy_from_slice(&1f32.to_le_bytes());
        b[HEADER + 4096] = 2;
        let mut stats = Stats::default();
        assert!(decode(&b, 2406, &mut stats).is_ok());
        assert_eq!(stats.missed, 0);
        assert!(decode(&b, 2415, &mut stats).is_err());
        assert!(decode(&b[..SIZE - 1], 2406, &mut stats).is_err());
        b[HEADER + 4096] = 0;
        assert!(decode(&b, 2406, &mut stats).is_err());
        b[HEADER + 4096] = 2;
        b[24..28].fill(0);
        assert!(decode(&b, 2406, &mut stats).is_err());
    }
}
