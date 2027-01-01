//! Bit-parallel prefilters for packed phase samples. Bit j of a mask
//! represents a possible delimiter ending at sample j in the current word.
//! A candidate still has to pass the protocol decoder and its integrity checks.
use super::{bluetooth::ADV, PAT};

#[derive(Clone, Copy)]
pub(super) enum Filter {
    Classic,
    Primary,
    Data,
    Zigbee,
    PairedZigbee,
    CompactZigbee,
}

// The wire sends the earliest sample first, MSB first. Put it in bit 0.
// Five zero words cover the 268 ticks back to the first Classic preamble bit.
pub(super) fn words(data: &[u8]) -> Vec<u64> {
    let mut words = Vec::with_capacity(data.len() / 8 + 6);
    words.resize(5, 0);
    for a in data.as_chunks::<8>().0 {
        words.push(u64::from_be_bytes(*a).reverse_bits());
    }
    let tail = data.as_chunks::<8>().1;
    if tail.is_empty() {
        return words;
    }
    let mut last = [0; 8];
    last[..tail.len()].copy_from_slice(tail);
    words.push(u64::from_be_bytes(last).reverse_bits());
    words
}

// Align samples k ticks earlier with all 64 possible end positions.
#[inline(always)]
fn at(a: &[u64; 6], k: usize) -> u64 {
    let j = 5 - k / 64;
    if k.is_multiple_of(64) {
        a[j]
    } else {
        a[j] << (k % 64) | a[j - 1] >> (64 - k % 64)
    }
}

// The alternating preamble and final seven Barker bits allow either polarity.
#[inline(always)]
fn classic_mask(a: &[u64; 6]) -> u64 {
    let first = at(a, 252);
    let pre =
        !(at(a, 268) ^ first) & (at(a, 264) ^ first) & !(at(a, 260) ^ first) & (at(a, 256) ^ first);
    let last = at(a, 0);
    pre & (last ^ at(a, 24))
        & (last ^ at(a, 20))
        & (last ^ at(a, 16))
        & !(last ^ at(a, 12))
        & !(last ^ at(a, 8))
        & (last ^ at(a, 4))
}

// Each bit of a word tracks a possible packet end, 64 in parallel.
// Add 31 mismatch flags using carry-save adders. All counters fit in five bits.
#[inline(always)]
fn add(x: u64, y: u64, z: u64) -> (u64, u64) {
    let t = x ^ y;
    (t ^ z, (x & y) | (t & z))
}

#[inline(always)]
fn distance<const PATTERN: u32, const STEP: usize>(a: &[u64; 6]) -> [u64; 5] {
    macro_rules! bit {
        ($i:expr) => {{
            let b = at(a, $i * STEP);
            if (PATTERN >> $i) & 1 != 0 {
                !b
            } else {
                b
            }
        }};
    }
    macro_rules! three {
        ($i:expr) => {
            add(bit!($i), bit!($i + 1), bit!($i + 2))
        };
    }
    macro_rules! nine {
        ($i:expr) => {{
            let (a, h) = three!($i);
            let (b, j) = three!($i + 3);
            let (c, k) = three!($i + 6);
            let (d, l) = add(a, b, c);
            let (e, m) = add(h, j, k);
            (d, l, e, m)
        }};
    }
    let (a, d, e, k) = nine!(0);
    let (b, f, g, l) = nine!(9);
    let (c, h, i, m) = nine!(18);
    let (p, j) = three!(27);
    let (q, r) = add(a, b, c);
    let (v0, s) = add(p, q, bit!(30));
    let (t, u) = add(d, f, h);
    let (v, w) = add(e, g, i);
    let (y, z) = add(j, r, s);
    let (v1, carry) = add(t, v, y);
    let (aa, bb) = add(k, l, m);
    let (cc, dd) = add(u, w, z);
    let (v2, ee) = add(aa, cc, carry);
    let (v3, v4) = add(bb, dd, ee);
    [v0, v1, v2, v3, v4]
}

// The delimiter accepts a distance of 0–5 or 26–31 (inverted).
#[inline(always)]
fn zig_mask<const PAIRED: bool, const STEP: usize>(a: &[u64; 6]) -> u64 {
    let [_, v1, v2, v3, v4] = distance::<{ PAT[10] }, STEP>(a);
    let normal = (!v4 & !v3 & !(v2 & v1)) | (v4 & v3 & (v2 | v1));
    if !PAIRED {
        return normal;
    }
    // Match the 17 stable signs of symbol 10 at the chosen sample spacing.
    // Keep shifts constant for SIMD. The scalar test checks this expansion
    // against boundary_match for every candidate position.
    let boundary = |inv: u64| {
        let chip = |n: usize| at(a, n * STEP) ^ inv;
        let ones = chip(16) & chip(17) & chip(18) & chip(19) & chip(20) & chip(25);
        let zeros = chip(2)
            | chip(3)
            | chip(8)
            | chip(9)
            | chip(10)
            | chip(13)
            | chip(14)
            | chip(22)
            | chip(23)
            | chip(27)
            | chip(30);
        ones & !zeros
    };
    normal | boundary(0) | boundary(u64::MAX)
}

#[inline(always)]
fn le<const STEP: usize>(a: &[u64; 6]) -> u64 {
    // An advertising access address with at most two wrong bits has
    // two exact octets, in either polarity. Recheck all 32 bits later.
    macro_rules! byte {
        ($i:expr) => {{
            let last = at(a, $i * STEP);
            macro_rules! eq {
                ($k:expr) => {{
                    let delta = last ^ at(a, ($i + $k) * STEP);
                    let code = ADV.reverse_bits() >> $i;
                    if (code ^ (code >> $k)) & 1 == 0 {
                        !delta
                    } else {
                        delta
                    }
                }};
            }
            eq!(1) & eq!(2) & eq!(3) & eq!(4) & eq!(5) & eq!(6) & eq!(7)
        }};
    }
    let p = byte!(0);
    let q = byte!(8);
    let r = byte!(16);
    let s = byte!(24);
    (p & q) | (r & s) | ((p | q) & (r | s))
}

// A 17-bit suffix of the repeated LE Coded preamble (0x3c or 0xc3).
#[inline(always)]
fn coded_mask(a: &[u64; 6]) -> u64 {
    let last = at(a, 0);
    !(last ^ at(a, 64))
        & !(last ^ at(a, 60))
        & !(last ^ at(a, 56))
        & (last ^ at(a, 52))
        & (last ^ at(a, 48))
        & (last ^ at(a, 44))
        & (last ^ at(a, 40))
        & !(last ^ at(a, 36))
        & !(last ^ at(a, 32))
        & !(last ^ at(a, 28))
        & !(last ^ at(a, 24))
        & (last ^ at(a, 20))
        & (last ^ at(a, 16))
        & (last ^ at(a, 12))
        & (last ^ at(a, 8))
        & !(last ^ at(a, 4))
}

pub(super) fn indices(mask: u64, base: usize, end: usize) -> impl Iterator<Item = usize> {
    let mut m = if base + 64 <= end {
        mask
    } else {
        mask & ((1u64 << (end - base)) - 1)
    };
    std::iter::from_fn(move || {
        if m == 0 {
            return None;
        }
        let i = m.trailing_zeros() as usize;
        m &= m - 1;
        Some(i + base)
    })
}

#[inline(always)]
fn masks_inner(words: &[u64], out: &mut [u64], kind: Filter) {
    assert!(words.len() >= out.len() + 5);
    macro_rules! each {
        ($f:expr) => {{
            for (a, v) in words.windows(6).zip(out.iter_mut()) {
                let a: &[u64; 6] = a.try_into().unwrap();
                *v = ($f)(a);
            }
        }};
    }
    match kind {
        Filter::Classic => each!(classic_mask),
        Filter::Primary => each!(|a| classic_mask(a) | le::<4>(a) | coded_mask(a)),
        Filter::Data => {
            each!(|a| classic_mask(a) | le::<4>(a) | coded_mask(a));
            for (a, v) in words.windows(6).zip(out.iter_mut()) {
                *v |= le::<2>(a.try_into().unwrap());
            }
        }
        Filter::Zigbee => each!(zig_mask::<false, 2>),
        Filter::PairedZigbee => each!(zig_mask::<true, 2>),
        Filter::CompactZigbee => each!(zig_mask::<true, 1>),
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn masks_avx(words: &[u64], out: &mut [u64], kind: Filter) {
    masks_inner(words, out, kind);
}

pub(super) fn masks(words: &[u64], len: usize, kind: Filter) -> Vec<u64> {
    let mut out = vec![0; len.div_ceil(64)];
    #[cfg(target_arch = "x86_64")]
    if is_x86_feature_detected!("avx2") {
        // SAFETY: runtime detection above checks the only required CPU feature.
        unsafe { masks_avx(words, &mut out, kind) };
        return out;
    }
    masks_inner(words, &mut out, kind);
    out
}

// End-aligned 64-bit run with the latest sample in the high bit.
#[inline(always)]
fn run(words: &[u64], j: usize, i: usize) -> u64 {
    let shift = 63 - i % 64;
    (words[j] << shift) | ((words[j - 1] >> 1) >> (i % 64))
}

// Extract 32 symbols, sampled every two ticks.
#[inline(always)]
fn alternate(x: u64) -> u32 {
    let x = (x >> 1) & 0x5555555555555555;
    let x = (x | (x >> 1)) & 0x3333333333333333;
    let x = (x | (x >> 2)) & 0x0f0f0f0f0f0f0f0f;
    let x = (x | (x >> 4)) & 0x00ff00ff00ff00ff;
    let x = (x | (x >> 8)) & 0x0000ffff0000ffff;
    (x | (x >> 16)) as u32
}

// The paired reader holds each decision for two ticks. Both ticks give
// identical candidate masks and symbols, so filter just one of each pair.
// Fall back to both phases if any sample lacks its duplicate.
pub(super) fn compact_pairs(words: &[u64]) -> Option<Vec<u64>> {
    let raw = &words[5..];
    if raw
        .iter()
        .any(|&w| (w ^ (w >> 1)) & 0x5555555555555555 != 0)
    {
        return None;
    }
    let mut result = Vec::with_capacity(5 + raw.len().div_ceil(2));
    result.resize(5, 0);
    for pair in raw.chunks(2) {
        let lo = alternate(pair[0]);
        let hi = pair.get(1).map_or(0, |&w| alternate(w));
        result.push(u64::from(lo) | (u64::from(hi) << 32));
    }
    Some(result)
}

pub(super) fn fast_word(words: &[u64], i: usize) -> u32 {
    alternate(run(words, i / 64 + 5, i))
}

pub(super) fn slow_word(words: &[u64], i: usize) -> u64 {
    let j = i / 64 + 5;
    let a = |k| alternate(run(words, j - k, i)) as u64;
    let half = |k| alternate(a(k) << 32 | a(k + 1)) as u64;
    half(0) << 32 | half(2)
}

// Match a prefix in either polarity before the exact full address and CRC checks.
pub(super) fn add_link(words: &[u64], masks: &mut [u64], aa: u32) {
    let check =
        std::array::from_fn::<u64, 16, _>(|i| 0u64.wrapping_sub((((aa << i) ^ aa) >> 31) as u64));
    #[inline(always)]
    fn candidate<const STEP: usize>(a: &[u64; 6], check: &[u64; 16]) -> u64 {
        let last = a[5];
        macro_rules! mismatch {
            ($i:expr) => {
                at(a, STEP * $i) ^ last ^ check[$i]
            };
        }
        !(mismatch!(1)
            | mismatch!(2)
            | mismatch!(3)
            | mismatch!(4)
            | mismatch!(5)
            | mismatch!(6)
            | mismatch!(7)
            | mismatch!(8)
            | mismatch!(9)
            | mismatch!(10)
            | mismatch!(11)
            | mismatch!(12)
            | mismatch!(13)
            | mismatch!(14)
            | mismatch!(15))
    }
    for (a, m) in words.windows(6).zip(masks.iter_mut()) {
        let a = a.try_into().unwrap();
        *m |= candidate::<2>(a, &check) | candidate::<4>(a, &check);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_words_and_candidate_masks_match_scalar_decisions() {
        let mut seed = 987654321u64;
        let raw: Vec<u8> = (0..64003)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                seed as u8
            })
            .collect();
        let bits = super::super::unpack(&raw);
        let words = words(&raw);
        let [classic, one, two, zig, paired] = [
            Filter::Classic,
            Filter::Primary,
            Filter::Data,
            Filter::Zigbee,
            Filter::PairedZigbee,
        ]
        .map(|kind| {
            let masks = masks(&words, bits.len(), kind);
            let mut scalar = vec![0; masks.len()];
            masks_inner(&words, &mut scalar, kind);
            assert_eq!(masks, scalar);
            masks
        });
        let mut slow = [0u64; 4];
        let mut fast = [0u32; 2];
        let mut chip = [0u32; 2];
        for (i, &bit) in bits.iter().enumerate() {
            let (j, m) = (i / 64, 1u64 << (i % 64));
            slow[i % 4] = slow[i % 4] >> 1 | (u64::from(bit) << 63);
            fast[i % 2] = fast[i % 2] >> 1 | (u32::from(bit) << 31);
            chip[i % 2] = chip[i % 2] << 1 | u32::from(bit);
            assert_eq!(slow_word(&words, i), slow[i % 4]);
            assert_eq!(alternate(run(&words, j + 5, i)), fast[i % 2]);
            let d = super::super::dist(chip[i % 2], 10);
            assert_eq!(zig[j] & m != 0, !(6..=25).contains(&d));
            assert_eq!(
                paired[j] & m != 0,
                zig[j] & m != 0
                    || super::super::boundary_match(chip[i % 2], 10)
                    || super::super::boundary_match(!chip[i % 2], 10)
            );
            let code = slow[i % 4];
            if i >= 268
                && matches!(code >> 57, 0x58 | 0x27)
                && (0..4).all(|k| bits[i - (67 - k) * 4] == ((code as u8 & 1) ^ ((k % 2) as u8)))
            {
                assert_ne!(classic[j] & m, 0);
                assert_ne!(one[j] & m, 0);
                assert_ne!(two[j] & m, 0);
            }
        }
    }
    #[test]
    fn compact_filter_matches_both_ticks_including_a_partial_word() {
        let mut seed = 78321u32;
        let mut raw: Vec<u8> = (0..50003)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                let v = seed as u8 & 0x55;
                v | (v << 1)
            })
            .collect();
        let expanded = words(&raw);
        let compact = compact_pairs(&expanded).unwrap();
        let full = masks(&expanded, raw.len() * 8, Filter::PairedZigbee);
        let short = masks(&compact, raw.len() * 4, Filter::CompactZigbee);
        assert!(short.iter().any(|&m| m != 0));
        for i in 0..raw.len() * 8 {
            let j = i / 2;
            assert_eq!(
                (full[i / 64] >> (i % 64)) & 1,
                (short[j / 64] >> (j % 64)) & 1
            );
        }
        *raw.last_mut().unwrap() ^= 1;
        assert!(compact_pairs(&words(&raw)).is_none());
    }

    #[test]
    fn all_advertising_bit_pairs_and_polarities_survive_filter() {
        for step in [2, 4] {
            for inverted in [0, u32::MAX] {
                for p in 0..32 {
                    for q in p..32 {
                        let address = (ADV ^ inverted) ^ ((1 << p) | (1 << q));
                        for phase in 0..64 {
                            let mut a = [0u64; 6];
                            let end = 320 + phase;
                            for k in 0..32 {
                                let at = end - k * step;
                                a[at / 64] |= u64::from((address >> (31 - k)) & 1) << (at % 64);
                            }
                            let mask = if step == 4 { le::<4>(&a) } else { le::<2>(&a) };
                            assert_ne!(mask & (1 << phase), 0);
                        }
                    }
                }
            }
        }
    }
}
