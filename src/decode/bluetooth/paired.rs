//! Host model of phase_pair.h and single-frequency controls. Run with cargo test --release paired -- --nocapture.
//! See firmware/poe/bluetooth-pairs.md for the assumptions and limitations.
use super::{tests::bits, Survey};
use std::f64::consts::{LN_2, TAU};

type Iq = (i32, i32);

// At 16 MS/s the two digital mixers at ±4 MHz are quarter turns.
// Share the even and odd differences. S3 input has inverted Q.
fn split([(i0, q0), (i1, q1), (i2, q2), (i3, q3)]: [Iq; 4]) -> [Iq; 2] {
    let (a, b) = (i0 - i2, q0 - q2);
    let (c, d) = (i1 - i3, q1 - q3);
    [(a + d, b - c), (a - d, b + c)]
}

fn separate(samples: [Iq; 4], last: &mut Iq) -> [[Iq; 2]; 2] {
    let paired = split(samples);
    // Add a second zero at the other carrier after mixing. Summing
    // adjacent samples before the boxcar needs only the edge correction
    // from the previous and current fourth samples (+j and -j).
    let (i, q) = samples[3];
    let (di, dq) = (last.0 - i, last.1 - q);
    *last = (i, q);
    let [(a, b), (c, d)] = paired;
    let filtered = [(2 * a - dq, 2 * b + di), (2 * c + dq, 2 * d - di)];

    [paired, filtered]
}

fn adc(x: f64, seed: &mut u32) -> i32 {
    *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
    let noise = f64::from(*seed >> 24) / 32. - 4.;
    (x + noise).round().clamp(-512., 511.) as i32
}

// Model the eight-sample sums, lag and sign in firmware/main/poe/phase.h.
#[derive(Default)]
struct Phase {
    last: Iq,
    lag: [Iq; 2],
    energy: u32,
    power: Vec<u8>,
    byte: u8,
    packed: Vec<u8>,
}
impl Phase {
    fn push(&mut self, k: usize, sum: Iq, paired: bool) {
        let (i, q) = (sum.0 + self.last.0, sum.1 + self.last.1);
        self.last = sum;
        if k % 16 == 15 {
            self.energy += (i * i + q * q) as u32;
            if k % 64 == 63 {
                self.power.push((32 - self.energy.leading_zeros()) as u8);
                self.energy = 0;
            }
        }
        if paired && k.is_multiple_of(2) {
            return;
        }
        let (a, b) = std::mem::replace(&mut self.lag[k % 2], (i, q));
        let bit = u8::from(a * q < b * i);
        self.byte = if paired {
            (self.byte << 2) | (3 * bit)
        } else {
            (self.byte << 1) | bit
        };
        if k % 8 == 7 {
            self.packed.push(self.byte);
        }
    }
}

// Synthetic GFSK. Smooth the rectangular frequency pulses
// with a unit-gain Gaussian (BT=0.5), then integrate to obtain phase.
fn waveform(packet: &[u8], deviation: f64, offset: f64) -> Vec<f64> {
    let samples = if deviation == 500_000. { 8 } else { 16 };
    let sigma = samples as f64 * LN_2.sqrt() / (TAU * 0.5);
    let kernel = (-20..=20)
        .map(|j| (-0.5 * (j as f64 / sigma).powi(2)).exp())
        .collect::<Vec<_>>();
    let gain = kernel.iter().sum::<f64>();
    let mut phase = 0.;
    (0..packet.len() * samples)
        .map(|n| {
            let bit = kernel
                .iter()
                .enumerate()
                .map(|(j, weight)| {
                    let idx = ((n + j).saturating_sub(20) / samples).min(packet.len() - 1);
                    weight * (2. * packet[idx] as f64 - 1.)
                })
                .sum::<f64>()
                / gain;
            phase -= TAU * (offset + bit * deviation) / 16_000_000.;
            phase
        })
        .collect()
}

fn trial(
    ble: &[f64],
    classic: &[f64],
    phase: f64,
    classic_gain: f64,
    noise: &mut u32,
) -> [[usize; 2]; 3] {
    // 2408 MHz LO, LE channel 0 at 2404 and Classic channel 10 at 2412.
    // Keep the shorter access code entirely inside the LE transmission.
    let mut streams: [[Phase; 2]; 3] = Default::default();
    let mut last = (0, 0);
    for k in 0..800 {
        let mut isolated = [(0, 0); 2];
        let samples = std::array::from_fn(|j| {
            let n = k * 4 + j;
            let turn = TAU * j as f64 / 4.;
            let (lq, li) = ble
                .get(n.wrapping_sub(64))
                .map_or((0., 0.), |p| (p + turn).sin_cos());
            let (hq, hi) = classic
                .get(n.wrapping_sub(512))
                .map_or((0., 0.), |p| (p - turn + phase).sin_cos());
            // Control: each signal alone, with identical noise, at the tuning centre.
            {
                let low = ble
                    .get(n.wrapping_sub(64))
                    .map_or((0., 0.), |p| p.sin_cos());
                let high = classic
                    .get(n.wrapping_sub(512))
                    .map_or((0., 0.), |p| (p + phase).sin_cos());
                for (sum, ((q, i), gain)) in
                    isolated.iter_mut().zip([(low, 1.), (high, classic_gain)])
                {
                    let mut control_noise = *noise;
                    sum.0 += adc(40. * i * gain, &mut control_noise);
                    sum.1 += adc(40. * q * gain, &mut control_noise);
                }
            }
            (
                adc(40. * (li + classic_gain * hi), noise),
                adc(40. * (lq + classic_gain * hq), noise),
            )
        });
        let [paired, filtered] = separate(samples, &mut last);
        for (idx, (pair, sums)) in streams
            .iter_mut()
            .zip([isolated, paired, filtered])
            .enumerate()
        {
            for (stream, sum) in pair.iter_mut().zip(sums) {
                stream.push(k, sum, idx != 0);
            }
        }
    }
    streams.map(|[low, high]| {
        let mut le = Survey::default();
        let mut br = Survey::default();
        let hits = crate::decode::batch(2404, &low.packed, 0, true, true, &mut le);
        assert!(crate::decode::batch(2412, &high.packed, 0, true, true, &mut br).is_empty());
        assert_eq!(le.counts.classic, 0);
        [hits.len(), br.counts.classic as usize]
    })
}

#[test]
fn paired_classic_and_ble() {
    let le = bits("aad6be898e47bebbc21e35495b80f09f938094655ea9");
    let mut br = vec![0, 1, 0, 1];
    br.extend(bits("e23a1a33ce2c7a4e"));
    for offset in [0., 50_000.] {
        let ble = waveform(&le, 250_000., offset);
        let classic = waveform(&br, 160_000., -offset);
        for gain in [0.1, 0.25, 1., 4., 10.] {
            let mut noise = 42;
            let mut totals = [[0; 2]; 3];
            for j in 0..32 {
                let phase = TAU * j as f64 / 32.;
                let result = trial(&ble, &classic, phase, gain, &mut noise);
                if gain == 1. {
                    assert_eq!(result, [[1, 1]; 3]);
                }
                for (total, counts) in totals.iter_mut().zip(result) {
                    total[0] += counts[0];
                    total[1] += counts[1];
                }
            }
            println!("opposing offsets {offset} Hz, Classic/LE amplitude {gain}, 32 trials [LE, Classic] isolated, paired, filtered {totals:?}");
        }
    }
}

// A single transmitter can leak into its mirror channel when I/Q gains
// differ. The Classic detector accepts both polarities, so check both lanes.
#[test]
fn paired_mirror_probe() {
    let mut br = vec![0, 1, 0, 1];
    br.extend(bits("e23a1a33ce2c7a4e"));
    let classic = waveform(&br, 160_000., 0.);
    for imbalance in [0., 0.02, 0.05, 0.10] {
        let mut totals = [[0u64; 2]; 2];
        let mut seed = 42u32;
        for j in 0..64 {
            let wanted = j / 32;
            let side = if wanted == 0 { 1. } else { -1. };
            let mut streams: [[Phase; 2]; 2] = Default::default();
            let mut last = (0, 0);
            for k in 0usize..320 {
                let samples = std::array::from_fn(|m| {
                    let (q, i) = classic
                        .get((k * 4 + m).wrapping_sub(64))
                        .map_or((0., 0.), |p| {
                            (p + TAU * ((j % 32) as f64 / 32. + side * m as f64 / 4.)).sin_cos()
                        });
                    (
                        adc(400. * i, &mut seed),
                        adc(400. * q * (1. + imbalance), &mut seed),
                    )
                });
                for (pair, sums) in streams.iter_mut().zip(separate(samples, &mut last)) {
                    for (stream, sum) in pair.iter_mut().zip(sums) {
                        stream.push(k, sum, true);
                    }
                }
            }
            for (total, pair) in totals.iter_mut().zip(streams) {
                let [mut low, mut high] = std::array::from_fn(|i| {
                    let mut s = Survey::default();
                    s.track_codes();
                    crate::decode::batch([2404, 2412][i], &pair[i].packed, 0, true, true, &mut s);
                    s
                });
                let detected = [low.counts.classic, high.counts.classic];
                assert_eq!(detected[wanted], 1);
                total[0] += detected[1 - wanted];
                let power: Vec<_> = pair[0]
                    .power
                    .iter()
                    .zip(&pair[1].power)
                    .map(|(&x, &y)| [x, y])
                    .collect();
                low.reject_mirrors(&mut high, &power);
                let counts = [low.counts.classic, high.counts.classic];
                assert_eq!(counts[wanted], 1);
                total[1] += counts[1 - wanted];
            }
        }
        println!("Q gain error {imbalance}, 64 single-carrier trials [mirror hits, after rejection] paired, filtered {totals:?}");
        assert_eq!(totals[1][1], 0);
        if imbalance == 0. {
            assert_eq!(totals[1][0], 0);
        }
    }
}

#[test]
fn paired_only_rejects_coincident_identical_codes() {
    for (delay, code, power, expected) in [
        (0, 1, [20, 5], [1, 0]),
        (4, 1, [5, 20], [0, 1]),
        (0, 1, [15, 15], [0, 0]),
        (5, 1, [20, 5], [1, 1]),
        (0, 2, [20, 5], [1, 1]),
    ] {
        let [mut a, mut b] = [(268, 1), (268 + delay, code)].map(|event| {
            let mut s = Survey {
                codes: Some(vec![event]),
                ..Default::default()
            };
            s.counts.classic = 1;
            s
        });
        a.reject_mirrors(&mut b, &[power; 5]);
        assert_eq!([a.counts.classic, b.counts.classic], expected);
    }
}

#[test]
fn paired_le_symbol_alignment() {
    // Vary packet start by one ADC sample through every decision alignment.
    for deviation in [250_000., 500_000.] {
        let packet = bits("aaaad6be898e47bebbc21e35495b80f09f938094655ea9");
        let wave = waveform(&packet, deviation, 0.);
        let mut counts = [0; 2];
        for offset in 0..8 {
            let mut noise = 42;
            let mut last = (0, 0);
            let mut streams: [Phase; 2] = Default::default();
            for k in 0usize..800 {
                let mut isolated = (0, 0);
                let samples = std::array::from_fn(|j| {
                    let Some(&p) = wave.get((k * 4 + j).wrapping_sub(64 + offset)) else {
                        return (0, 0);
                    };
                    let mut control_noise = noise;
                    isolated.0 += adc(100. * p.cos(), &mut control_noise);
                    isolated.1 += adc(100. * p.sin(), &mut control_noise);
                    let (q, i) = (p + TAU * j as f64 / 4.).sin_cos();
                    (adc(100. * i, &mut noise), adc(100. * q, &mut noise))
                });
                streams[0].push(k, isolated, false);
                streams[1].push(k, separate(samples, &mut last)[1][0], true);
            }
            for (n, stream) in counts.iter_mut().zip(streams) {
                *n += crate::decode::batch(
                    2404,
                    &stream.packed,
                    0,
                    true,
                    true,
                    &mut Survey::default(),
                )
                .len();
            }
        }
        println!("LE deviation {deviation}, 8 alignments [single, paired] {counts:?}");
        assert_eq!(counts[0], 8);
        assert!(counts[1] >= if deviation == 250_000. { 8 } else { 7 });
    }
}
