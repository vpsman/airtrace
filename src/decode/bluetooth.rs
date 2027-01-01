//! Passive Bluetooth observations from 4 Msps hard decisions. A BR/EDR
//! access code can be shared by a whole piconet. Never turn it into a MAC.
use super::{local_name, packed, packed::Filter, Hit};
use serde::{Deserialize, Serialize};
use std::ops::Range;

mod fhs;
pub(crate) use fhs::PREFIX as CLASSIC_PREFIX;

pub(super) const ADV: u32 = 0x8e89bed6;

pub fn channel(mhz: u16) -> Option<u8> {
    match mhz {
        2402 => Some(37),
        2426 => Some(38),
        2480 => Some(39),
        2404..=2478 if mhz.is_multiple_of(2) => {
            Some(((mhz - if mhz < 2426 { 2404 } else { 2406 }) / 2) as u8)
        }
        _ => None,
    }
}

#[derive(Default, Serialize, Deserialize)]
pub struct Counts {
    pub classic: u64,
    pub advertising: u64,
    pub requests: u64,
    pub data: u64,
}

// Public link parameters from a CRC-valid connection request. Keep them
// briefly in RAM to check data CRCs. Neither endpoint can be inferred from
// the directionless access address of a data packet.
#[derive(Clone, Copy)]
struct Link {
    aa: u32,
    crc: u32,
    at: u64,
}
#[derive(Default)]
pub struct Links(Vec<Link>);
impl Links {
    fn remember(&mut self, link: Link) {
        // Concurrent receivers can finish their windows out of order.
        if let Some(i) = self.0.iter().position(|l| l.aa == link.aa) {
            if self.0[i].at > link.at {
                return;
            }
            self.0.remove(i);
        }
        if self.0.len() >= 64 {
            self.0.remove(0);
        }
        self.0.push(link);
    }
    pub fn start(&mut self, at: u64) -> Survey {
        self.0.retain(|link| at.saturating_sub(link.at) < 300_000);
        let mut survey = Survey {
            at,
            ..Default::default()
        };
        for link in &self.0 {
            survey.index(*link);
        }
        survey
    }
    pub fn finish(&mut self, survey: Survey) -> Counts {
        for link in survey.updates.0 {
            self.remember(link);
        }
        survey.counts
    }
}

#[derive(Default)]
pub struct Survey {
    at: u64,
    counts: Counts,
    // Remaining sample phases of the last match at a read boundary.
    skip_le: usize,
    codes: Option<Vec<(usize, u64)>>,
    rejected: Vec<usize>,
    activity: Vec<(usize, u32)>,
    // Reject most random bit windows before looking up an access address.
    prefixes: [u64; 16],
    links: Links,
    updates: Links,
}
impl Survey {
    pub fn track_codes(&mut self) {
        self.codes = Some(Vec::new());
    }

    // A receiver can recover an inquiry response with a damaged prefix.
    // Merge before comparing the two lanes so the mirror veto still applies.
    pub fn merge_remote(&mut self, hits: &mut Vec<Hit>, at: usize, mac: &[u8; 6]) {
        const GIAC: u64 = 0x4e7a2cce331a3ae2;
        let codes = self.codes.as_mut().unwrap();
        let offset = if let Some(&(t, _)) = codes
            .iter()
            .find(|(t, code)| *code == GIAC && t.abs_diff(at) <= 4)
        {
            t
        } else {
            self.counts.classic += 1;
            codes.push((at, GIAC));
            codes.sort_unstable();
            at
        };
        if hits
            .iter()
            .any(|h| h.offset.abs_diff(offset) <= 4 && h.address.0.starts_with(CLASSIC_PREFIX))
        {
            return;
        }
        let id = mac
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":");
        hits.push(Hit {
            offset,
            address: (format!("{CLASSIC_PREFIX}{id}"), None, None),
            us: 366,
        });
    }

    // Only compare synchronous matches of the same code. With too little
    // power separation we cannot say which channel carried the packet.
    pub fn reject_mirrors(&mut self, other: &mut Self, power: &[[u8; 2]]) {
        let mut upper = other.codes.take().unwrap().into_iter().peekable();
        for (at, code) in self.codes.take().unwrap() {
            while upper.next_if(|(t, _)| *t + 4 < at).is_some() {}
            let Some((other_at, _)) = upper.next_if(|(t, c)| t.abs_diff(at) <= 4 && *c == code)
            else {
                continue;
            };
            let mut energy = [0u64; 2];
            for sample in &power[(at - 268).div_ceil(64)..(at + 1) / 64] {
                for i in 0..2 {
                    energy[i] += (1u64 << sample[i]) - 1;
                }
            }
            if energy[0] <= 16 * energy[1] {
                self.counts.classic -= 1;
                self.rejected.push(at);
            }
            if energy[1] <= 16 * energy[0] {
                other.counts.classic -= 1;
                other.rejected.push(other_at);
            }
        }
    }

    // Apply the same paired-lane mirror veto to potential link activity.
    // Never construct a sender from a lower address part (LAP).
    pub fn activity(&self) -> std::collections::BTreeMap<u32, u64> {
        let mut counts = std::collections::BTreeMap::new();
        for &(offset, lap) in &self.activity {
            if self.rejected.binary_search(&offset).is_err() {
                *counts.entry(lap).or_default() += 1;
            }
        }
        counts
    }

    pub fn keep(&self, hit: &Hit) -> bool {
        !hit.address.0.starts_with(CLASSIC_PREFIX)
            || self.rejected.binary_search(&hit.offset).is_err()
    }

    fn index(&mut self, link: Link) {
        self.prefixes[(link.aa as usize >> 6) & 15] |= 1 << (link.aa & 63);
        self.links.remember(link);
    }
    fn crc(&self, aa: u32) -> Option<u32> {
        if aa == ADV {
            return Some(0xaaaaaa);
        }
        if self.prefixes[(aa as usize >> 6) & 15] & (1 << (aa & 63)) == 0 {
            return None;
        }
        self.links.0.iter().find(|l| l.aa == aa).map(|l| l.crc)
    }
}

// Core Vol 2, Part B §6.3.3. Check all 64 sync bits (including the
// seven-bit Barker sequence) and the alternating preamble. No error repair.
fn classic<'a>(word: u64, bits: impl Fn() -> &'a [u8], end: usize) -> bool {
    if !matches!(word >> 57, 0x58 | 0x27) || end < 67 * 4 {
        return false;
    }
    if !matches!(sync_remainder(word), 0 | 0x3_7cd0_eb66) {
        return false;
    }
    let bits = bits();
    (0..4).all(|j| bits[end - (67 - j) * 4] == (word as u8 & 1) ^ (j as u8 % 2))
}

// Require a trailer and a plausible 1/3-rate repeated header. A short
// paging ID or general inquiry must not look like an established link.
// These are still candidates only. Neither endpoint is established here.
fn link_lap(word: u64, bits: &[u8], end: usize) -> Option<u32> {
    let word = if sync_remainder(word) == 0 {
        word
    } else {
        !word
    };
    let lap = ((word >> 34) & 0xffffff) as u32;
    if (0x9e8b00..=0x9e8b3f).contains(&lap) {
        return None;
    }
    for phase in 0..4 {
        let at = end + phase;
        let samples = bits.get(at..=at + 58 * 4)?;
        // The trailer alternates, beginning opposite the last sync bit.
        if (1..=4).any(|i| samples[4 * i] != samples[0] ^ (i as u8 & 1)) {
            continue;
        }
        let damaged = (0..18)
            .filter(|i| {
                let j = 20 + 12 * i;
                samples[j] != samples[j + 4] || samples[j] != samples[j + 8]
            })
            .count();
        if damaged <= 2 && samples[20..].iter().step_by(4).any(|&b| b != samples[20]) {
            return Some(lap);
        }
    }
    None
}

fn sync_remainder(word: u64) -> u64 {
    let mut check = word ^ 0x83848d96bbcc54fc;
    for i in (0..30).rev() {
        if check & (1 << (34 + i)) != 0 {
            check ^= 0x585713da9 << i;
        }
    }
    // Inverted polarity adds the remainder of the all-ones word.
    check
}

fn crc24(data: &[u8], mut reg: u32) -> u32 {
    for &b in data {
        reg ^= b as u32;
        for _ in 0..8 {
            reg = (reg >> 1) ^ if reg & 1 > 0 { 0xda6000 } else { 0 }
        }
    }
    reg
}

#[derive(Clone, Copy, PartialEq)]
enum Phy {
    One,
    Two,
    Coded(usize),
}
impl Phy {
    fn duration(self, len: usize) -> u64 {
        match self {
            Self::One => (10 + len as u64) * 8,
            Self::Two => (11 + len as u64) * 4,
            Self::Coded(s) => (376 + ((5 + len) * 8 + 3) * s) as u64,
        }
    }
}

// LE Coded, Vol 6 Part B §3.3. Accept only unambiguous symbol pairs
// consistent with both convolutional generators. No FEC error correction.
fn coded_bit(bits: &mut impl Iterator<Item = u8>, state: &mut u8, s: usize) -> Option<u8> {
    let mut symbol = || {
        let b = bits.next()?;
        if s == 8 && (bits.next()? != b || bits.next()? == b || bits.next()? == b) {
            return None;
        }
        Some(b)
    };
    let bit = symbol()? ^ ((*state).count_ones() as u8 & 1);
    if symbol()? != bit ^ ((*state & 6).count_ones() as u8 & 1) {
        return None;
    }
    *state = (*state << 1 | bit) & 7;
    Some(bit)
}

// An outer None rejects the packet. A verified anonymous or connected
// packet contributes only to channel counts, without creating a sender.
fn packet(
    bits: &[u8],
    offset: usize,
    ch: u8,
    mut phy: Phy,
    mut aa: u32,
    inv: u8,
    survey: &mut Survey,
) -> Option<Option<Hit>> {
    let step = if phy == Phy::Two { 2 } else { 4 };
    let mut symbols = bits
        .get(offset + step..)?
        .iter()
        .step_by(step)
        .map(|b| b ^ inv);
    let mut state = 0;
    if matches!(phy, Phy::Coded(_)) {
        let mut block = 0u64;
        for j in 0..37 {
            block |= u64::from(coded_bit(&mut symbols, &mut state, 8)?) << j;
        }
        aa = block as u32;
        phy = match block >> 32 {
            0 => Phy::Coded(8),
            1 => Phy::Coded(2),
            _ => return None,
        };
    }
    let init = survey.crc(aa)?;
    let mut whitening = ch | 64;
    let mut p = [0u8; 261];
    let mut end = 2;
    for i in 0..p.len() {
        for j in 0..8 {
            let bit = match phy {
                Phy::Coded(s) => coded_bit(&mut symbols, &mut state, s)?,
                _ => symbols.next()?,
            };
            p[i] |= (bit ^ (whitening & 1)) << j;
            whitening = (whitening >> 1) ^ if whitening & 1 > 0 { 0x44 } else { 0 };
        }
        if i == 1 {
            // Data headers may include a one-octet CTEInfo field.
            end = 5 + p[1] as usize + usize::from(aa != ADV && p[0] & 0x20 != 0);
        }
        if i + 1 == end {
            break;
        }
    }
    if let Phy::Coded(s) = phy {
        for _ in 0..3 {
            if coded_bit(&mut symbols, &mut state, s)? != 0 {
                return None;
            }
        }
    }
    if crc24(&p[..end], init) != 0 {
        return None;
    }
    if aa != ADV {
        if ch >= 37 || p[0] & 3 == 0 {
            return None;
        }
        survey.counts.data += 1;
        survey.updates.remember(Link {
            aa,
            crc: init,
            at: survey.at,
        });
        return Some(None);
    }
    let payload = &p[2..end - 3];
    let n = payload.len();
    let primary = ch >= 37;
    let kind = p[0] & 15;
    let legacy = primary && phy == Phy::One;
    let (address, name) = match kind {
        0 | 2 | 4 | 6 if legacy && (6..=37).contains(&n) => {
            (&payload[..6], local_name(&payload[6..]))
        }
        1 if legacy && n == 12 => (&payload[..6], None),
        3 | 5 if (!primary || legacy) && n == if kind == 3 { 12 } else { 34 } => {
            if kind == 5 {
                let link = Link {
                    aa: u32::from_le_bytes(payload[12..16].try_into().ok()?),
                    crc: u32::from_le_bytes([payload[16], payload[17], payload[18], 0])
                        .reverse_bits()
                        >> 8,
                    at: survey.at,
                };
                // Reject impossible data access addresses before indexing them.
                let changes = link.aa ^ (link.aa >> 1);
                if (link.aa ^ ADV).count_ones() <= 1
                    || link.aa.rotate_left(8) == link.aa
                    || (0..26).any(|i| (changes >> i) & 63 == 0)
                {
                    return None;
                }
                survey.updates.remember(link);
                survey.index(link);
            }
            // ScanA / InitA is the transmitter, AdvA is the recipient.
            (&payload[..6], None)
        }
        7 | 8 if kind == 7 || !primary => {
            let (&mode, rest) = payload.split_first()?;
            let len = usize::from(mode & 63);
            let header = rest.get(..len)?;
            let flags = header.first().copied().unwrap_or(0);
            let required = [6, 6, 1, 2, 3, 18, 1]
                .iter()
                .enumerate()
                .filter(|(i, _)| flags & (1 << i) != 0)
                .map(|(_, n)| n)
                .sum::<usize>();
            if mode >> 6 == 3
                || len < required + usize::from(len > 0)
                || (primary && (len != rest.len() || n > 37))
                || (kind == 8 && (mode != 13 || flags != 3 || n != 14))
            {
                return None;
            }
            if flags & 1 == 0 {
                survey.counts.advertising += 1;
                return Some(None);
            }
            (&header[1..7], local_name(&rest[len..]))
        }
        _ => return None,
    };
    if matches!(kind, 3 | 5) {
        survey.counts.requests += 1;
    } else {
        survey.counts.advertising += 1;
    }
    Some(Some(Hit {
        offset,
        address: (
            address
                .iter()
                .rev()
                .map(|b| format!("{b:02X}"))
                .collect::<Vec<_>>()
                .join(":"),
            name,
            None,
        ),
        us: phy.duration(n),
    }))
}

#[cfg(test)]
pub fn scan(mhz: u16, bits: &[u8], range: Range<usize>, survey: &mut Survey, out: &mut Vec<Hit>) {
    let mut v = vec![0u64; 5 + bits.len().div_ceil(64)];
    for (i, &x) in bits.iter().enumerate() {
        v[i / 64 + 5] |= (x as u64) << (i % 64);
    }
    packed_scan(&v, mhz, || bits, range, survey, out);
}

// A connection learned mid-batch may be missing from the precomputed masks.
// Finish with rolling words so further connections need no additional passes.
fn scalar(mhz: u16, bits: &[u8], range: Range<usize>, survey: &mut Survey, out: &mut Vec<Hit>) {
    let mut slow = [0u64; 4];
    let mut fast = [0u32; 2];
    let candidates = bits.iter().take(range.end).enumerate().map(|(i, &bit)| {
        let w = (slow[i % 4] >> 1) | (u64::from(bit) << 63);
        let f = (fast[i % 2] >> 1) | (u32::from(bit) << 31);
        slow[i % 4] = w;
        fast[i % 2] = f;
        (i, w, f)
    });
    scan_candidates::<false>(mhz, || bits, range, survey, out, candidates)
}

pub(super) fn packed_scan<'a>(
    words: &[u64],
    mhz: u16,
    bits: impl Fn() -> &'a [u8],
    range: Range<usize>,
    survey: &mut Survey,
    out: &mut Vec<Hit>,
) {
    let filter = match channel(mhz) {
        None => Filter::Classic,
        Some(37..) => Filter::Primary,
        Some(_) => Filter::Data,
    };
    let end = range.end;
    let mut masks = packed::masks(words, end, filter);
    let data = matches!(filter, Filter::Data);
    if data {
        for link in &survey.links.0 {
            packed::add_link(words, &mut masks, link.aa);
        }
    }
    let candidates = masks
        .into_iter()
        .enumerate()
        .flat_map(|(j, mask)| packed::indices(mask, j * 64, end))
        .map(|i| {
            let f = if data { packed::fast_word(words, i) } else { 0 };
            (i, packed::slow_word(words, i), f)
        });
    scan_candidates::<true>(mhz, bits, range, survey, out, candidates)
}

fn scan_candidates<'a, const FILTERED: bool>(
    mhz: u16,
    bits: impl Fn() -> &'a [u8],
    range: Range<usize>,
    survey: &mut Survey,
    out: &mut Vec<Hit>,
    candidates: impl Iterator<Item = (usize, u64, u32)>,
) {
    let ch = channel(mhz);
    let mut skip_classic = 0;
    let mut skip_le = range.start + survey.skip_le;
    // remember() appends new addresses even when it evicts an old one.
    // A scan request leaves the index alone and needs no restart.
    let newest = |s: &Survey| s.links.0.last().map(|link| link.aa);
    let masked_last = newest(survey);
    for (i, w, f) in candidates {
        if i >= skip_classic && classic(w, &bits, i) {
            if i >= range.start {
                survey.counts.classic += 1;
                if let Some(hit) = fhs::sender(w, bits(), i) {
                    out.push(hit);
                } else if let Some(lap) = link_lap(w, bits(), i) {
                    survey.activity.push((i, lap));
                }
                if let Some(codes) = &mut survey.codes {
                    codes.push((i, w.min(!w)));
                }
            }
            skip_classic = i + 4;
        }
        let Some(ch) = ch else { continue };
        if i < 62 || i < skip_le {
            continue;
        }
        let slow = (w >> 32) as u32;
        for (word, phy) in [(slow, Phy::One), (f, Phy::Two)] {
            if (phy == Phy::Two && ch >= 37) || (phy == Phy::One && i < 124) {
                continue;
            }
            let d = (word ^ ADV).count_ones();
            let links = ch < 37 && !survey.links.0.is_empty();
            let (phy, aa, inv) = if links && survey.crc(word).is_some() {
                (phy, word, 0)
            } else if links && survey.crc(!word).is_some() {
                (phy, !word, 1)
            } else if !(3..=29).contains(&d) {
                (phy, ADV, u8::from(d > 16))
            } else if phy == Phy::One
                && i >= 316
                && matches!(word, 0x3c3c3c3c | 0xc3c3c3c3)
                && (32..80).all(|j| bits()[i - j * 4] == ((word >> (31 - j % 32)) & 1) as u8)
            {
                (Phy::Coded(8), 0, (word & 1) as u8)
            } else {
                continue;
            };
            if let Some(hit) = packet(bits(), i, ch, phy, aa, inv, survey) {
                if let Some(hit) = hit {
                    out.push(hit);
                }
                skip_le = i + 4;
                if FILTERED && ch < 37 && newest(survey) != masked_last {
                    // Rebuild rolling history without committing an earlier hit twice.
                    survey.skip_le = skip_le - (i + 1);
                    return scalar(mhz, bits(), i + 1..range.end, survey, out);
                }
                break;
            }
        }
    }
    survey.skip_le = skip_le.saturating_sub(range.end);
}

#[cfg(test)]
mod paired;

#[cfg(test)]
mod tests {
    use super::*;

    // Independently whitened packets, with the access address first.
    pub(super) fn bits(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .flat_map(|i| {
                let byte = u8::from_str_radix(&hex[i..i + 2], 16).unwrap();
                (0..8).map(move |j| (byte >> j) & 1)
            })
            .collect()
    }

    fn receive(survey: &mut Survey, mhz: u16, air: &[u8], step: usize) -> Vec<Hit> {
        let stream: Vec<_> = air
            .iter()
            .flat_map(|&b| std::iter::repeat_n(b, step))
            .collect();
        let mut hits = Vec::new();
        scan(mhz, &stream, 0..stream.len(), survey, &mut hits);
        hits
    }

    #[test]
    fn classic_preamble_parity_and_polarity() {
        // GIAC, LAP 0x9e8b33. Access codes must never create BLE senders.
        let mut air = vec![0, 1, 0, 1];
        air.extend(bits("e23a1a33ce2c7a4e"));
        let mut survey = Survey::default();
        assert!(receive(&mut survey, 2402, &air, 4).is_empty());
        for bit in &mut air {
            *bit ^= 1;
        }
        receive(&mut survey, 2479, &air, 4);
        assert_eq!(survey.counts.classic, 2);
        for j in 0..air.len() {
            air[j] ^= 1;
            receive(&mut survey, 2403, &air, 4);
            air[j] ^= 1;
        }
        assert_eq!(survey.counts.classic, 2);
    }

    #[test]
    fn overlapping_batches_commit_a_sender_once() {
        let mut air = vec![0; 3];
        air.extend(
            bits("d6be898e8dd456a33ea363b637c4e3")
                .into_iter()
                .flat_map(|b| [b; 4]),
        );
        for split in 125..133 {
            let mut s = Survey::default();
            let mut hits = Vec::new();
            scan(2402, &air, 0..split, &mut s, &mut hits);
            scan(2402, &air, split..air.len(), &mut s, &mut hits);
            assert_eq!(hits.len(), 1);
            assert_eq!(s.counts.advertising, 1);
        }
    }

    #[test]
    fn extended_advertising_and_scanners() {
        let mut s = Survey::default();
        let aux = bits("d6be898e47bebbc21e35495b80f09f938094655ea9");
        for (step, us) in [(2, 92), (4, 176)] {
            let hits = receive(&mut s, 2404, &aux, step);
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].address.0, "06:05:04:03:02:01");
            assert_eq!(hits[0].address.1.as_deref(), Some("AB"));
            assert_eq!(hits[0].us, us);
        }
        let primary = bits("d6be898ed1cd432158dce28b1ea3733553");
        assert_eq!(receive(&mut s, 2426, &primary, 4).len(), 1);
        assert!(receive(&mut s, 2426, &primary, 2).is_empty());
        // Addressless primary and malformed secondary with a short AdvA.
        assert!(receive(&mut s, 2402, &bits("d6be898e8ad753b13ea762370ea4"), 4).is_empty());
        assert!(receive(&mut s, 2404, &bits("d6be898e47b6bfc21d3443d5c9"), 4).is_empty());
        assert_eq!(s.counts.advertising, 4);
        let scan = receive(
            &mut s,
            2480,
            &bits("d6be898e1c3b4b5d86f2999cc6decc4e2b55373770"),
            4,
        );
        assert_eq!(scan[0].address.0, "06:05:04:03:02:01");
        assert_eq!(s.counts.requests, 1);
    }

    #[test]
    fn data_requires_recent_setup_and_valid_crc() {
        let mut links = Links::default();
        let mut setup = links.start(1);
        let mut data = bits("7b4125395233465a84");
        receive(&mut setup, 2428, &data, 4);
        assert_eq!(setup.counts.data, 0);
        let request = bits("d6be898e88f056a33ea363b6723918429d7b83a263d0667ba75233d8a2980824033b038e5c0b4a6178e9af");
        assert_eq!(
            receive(&mut setup, 2402, &request, 4)[0].address.0,
            "06:05:04:03:02:01"
        );
        assert_eq!(links.finish(setup).requests, 1);
        let mut s = links.start(100);
        for step in [2, 4] {
            assert!(receive(&mut s, 2428, &data, step).is_empty());
        }
        data[44] ^= 1;
        receive(&mut s, 2428, &data, 4);
        assert_eq!(links.finish(s).data, 2);
        data[44] ^= 1;
        // Retain the original address in both polarities up to the link cap.
        for n in 1..=63 {
            links.remember(Link {
                aa: 0x01234560 + (n << 16),
                crc: n,
                at: 1,
            });
            let mut s = links.start(100);
            for step in [2, 4] {
                for invert in [0, 1] {
                    let frame: Vec<_> = data.iter().map(|b| b ^ invert).collect();
                    receive(&mut s, 2428, &frame, step);
                }
            }
            assert_eq!(s.counts.data, 4);
        }
        let mut expired = links.start(300_100);
        receive(&mut expired, 2428, &data, 4);
        assert_eq!(expired.counts.data, 0);
    }

    #[test]
    fn auxiliary_connection_and_data_in_one_batch() {
        // A connection request whitened for channel 11, followed by data on
        // its new access address. The initial masks cannot know that address.
        let mut air = bits("d6be898e5611d9b89b0c21cd3cf478a9ff59138e8c20a1f6750592e505feb851322a4b182bf3a92791427f");
        air.extend(bits("7b4125395233465a84"));
        for step in [2, 4] {
            for invert in [0, 1] {
                let frame: Vec<_> = air.iter().map(|b| b ^ invert).collect();
                let mut s = Survey::default();
                assert_eq!(receive(&mut s, 2428, &frame, step).len(), 1);
                assert_eq!(s.counts.requests, 1);
                assert_eq!(s.counts.data, 1);
            }
        }
    }

    #[test]
    fn coded_primary_both_rates() {
        let packet = bits("d6be898ed1cd432158dce28b1ea3733553");
        for ci in [0, 1] {
            let mut air = bits(&"3c".repeat(10));
            let mut input = packet[..32].to_vec();
            input.extend([ci, 0, 0, 0, 0]);
            input.extend(&packet[32..]);
            input.extend([0, 0, 0]);
            let mut delay = [0; 3];
            for (i, x) in input.into_iter().enumerate() {
                let y = x ^ delay[1] ^ delay[2];
                for b in [y ^ delay[0], y] {
                    if i < 37 || ci == 0 {
                        air.extend([b, b, 1 - b, 1 - b]);
                    } else {
                        air.push(b);
                    }
                }
                delay = [x, delay[0], delay[1]];
            }
            let mut s = Survey::default();
            let hits = receive(&mut s, 2426, &air, 4);
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].us, air.len() as u64);
            air.pop();
            assert!(receive(&mut s, 2426, &air, 4).is_empty());
        }
    }
}
