//! BR/EDR frequency hop synchronization, Core Vol 2 Part B §§6.5.1.4, 7.
//! The sender's address is in the FHS payload. The outer access code may
//! instead be an inquiry code or belong to the recipient.
use super::{sync_remainder, Hit};

pub(crate) const PREFIX: &str = "classic:";

// The public header check and payload CRC share the same initialization.
// Bits arrive in transmission order, including the check bits.
fn check(bits: &[u8], mut state: u16, width: u32, poly: u16) -> u16 {
    let top = 1 << (width - 1);
    for &bit in bits {
        let feedback = (state & top != 0) ^ (bit != 0);
        state <<= 1;
        if feedback {
            state ^= poly;
        }
    }
    state & (top | (top - 1))
}

fn correct(block: &mut [u8]) -> Option<()> {
    let parity = block[10..].iter().fold(0, |n, &b| n * 2 + u16::from(b));
    let syndrome = check(&block[..10], 0, 5, 0x15) ^ parity;
    if syndrome != 0 {
        // Single-bit syndromes of the shortened (15,10) code, in air order.
        let i = [26, 13, 28, 14, 7, 25, 22, 11, 31, 21, 16, 8, 4, 2, 1]
            .iter()
            .position(|&v| v == syndrome)?;
        block[i] ^= 1;
    }
    Some(())
}

fn field(bits: &[u8]) -> u64 {
    bits.iter().rev().fold(0, |n, &b| n * 2 + u64::from(b))
}

fn unwhiten(bits: &mut [u8], mut state: u8) {
    for bit in bits {
        let output = state >> 6;
        *bit ^= output;
        state = ((state << 1) & 0x7f) ^ (output * 0x11);
    }
}

fn decode(word: u64, bits: &[u8], end: usize, inv: u8) -> Option<u64> {
    let mut air = [0u8; 4 + 54 + 240];
    let samples = bits.get(end + 4..=end + air.len() * 4)?;
    for (bit, sample) in air.iter_mut().zip(samples.iter().step_by(4)) {
        *bit = sample ^ inv;
    }
    if field(&air[..4]) != if word >> 63 == 0 { 5 } else { 10 } {
        return None;
    }
    let mut data = [0u8; 18 + 160];
    for (bit, triple) in data[..18].iter_mut().zip(air[4..58].as_chunks::<3>().0) {
        *bit = u8::from(triple.iter().sum::<u8>() >= 2);
    }
    for (dst, block) in data[18..]
        .as_chunks_mut::<10>()
        .0
        .iter_mut()
        .zip(air[58..].as_chunks_mut::<15>().0)
    {
        correct(block)?;
        dst.copy_from_slice(&block[..10]);
    }

    // Inquiry and page responses use X with two high bits set. A role
    // switch uses the normal clock-based sequence. Only accept an address
    // with matching sender sync parity, header check and payload CRC.
    let inquiry = (word >> 34) & 0xffffc0 == 0x9e8b00;
    for seed in (if inquiry { 96 } else { 64 })..128 {
        let mut plain = data;
        unwhiten(&mut plain, seed);
        let (header, p) = plain.split_at(18);
        if field(&header[3..7]) != 2 || field(&p[62..64]) != 2 {
            continue;
        }
        let lap = field(&p[34..58]);
        let barker = if lap >> 23 == 0 { 0x2c } else { 0x13 };
        if sync_remainder(field(&p[..58]) | (barker << 58)) != 0 {
            continue;
        }
        let address = field(&p[64..88]) << 24 | lap;
        if matches!(address, 0 | 0xffffffffffff) || (0x9e8b00..=0x9e8b3f).contains(&lap) {
            continue;
        }
        // Inquiry uses DCI=0. Otherwise the peer's UAP isn't in the
        // payload. Require the same check seed to validate both fields.
        let last = if inquiry { 0 } else { 255 };
        if (0..=last)
            .any(|init| check(header, init, 8, 0xa7) == 0 && check(p, init, 16, 0x1021) == 0)
        {
            return Some(address);
        }
    }
    None
}

pub(super) fn sender(word: u64, bits: &[u8], end: usize) -> Option<Hit> {
    let inv = u8::from(sync_remainder(word) != 0);
    let word = if inv == 0 { word } else { !word };
    // The first phase with a valid access code can be on a symbol edge.
    for phase in 0..4 {
        if let Some(address) = decode(word, bits, end + phase, inv) {
            let mac = address.to_be_bytes()[2..]
                .iter()
                .map(|b| format!("{b:02X}"))
                .collect::<Vec<_>>()
                .join(":");
            return Some(Hit {
                offset: end,
                address: (format!("{PREFIX}{mac}"), None, None),
                us: 366,
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::{scan, tests::bits, Survey};
    use super::*;

    // Synthetic FHS vectors generated separately using polynomial long
    // division, the Core Part G FEC table and a bit-array whitening LFSR.
    const INQUIRY: &str = "2aaea331e3cca2e7543ff0ff387efcc0686b0457fbecf7b91ff70f2b7d20dab2b157019b8a5ec964b646d1d65f29";
    const PAGE: &str = "d546d51903235104abff011cc701fc87816469ea3b9882c12f9920e090281f3ff1ad5ade5d60bace7b3e2d12153d";
    // Correct FEC around an incorrect payload CRC.
    const BAD_CRC: &str = "2aaea331e3cca2e7543ff0ff387efcc0686b0457fbecf7b91ff70f2b7d20dab2b157019b8a5ec964b646d1d65f02";

    #[test]
    fn core_part_g_header_crc_and_whitening_examples() {
        // Vol 2 Part G, header 0x123 and 10-byte payload, UAP 0x47.
        assert_eq!(check(&bits("231900")[..18], 0x47, 8, 0xa7), 0);
        assert_eq!(
            check(&bits("4e0102030405060708096dd2"), 0x47, 16, 0x1021),
            0
        );
        let mut sequence = [0; 11];
        unwhiten(&mut sequence, 0x7f);
        assert_eq!(sequence, [1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 1]);
    }

    fn receive(air: &[u8]) -> Vec<Hit> {
        let mut survey = Survey::default();
        let mut out = vec![];
        let samples: Vec<_> = air.iter().flat_map(|&b| [b; 4]).collect();
        scan(2403, &samples, 0..samples.len(), &mut survey, &mut out);
        assert_eq!(survey.counts.classic, 1);
        out
    }

    #[test]
    fn classic_sender_is_the_fhs_address_on_either_polarity() {
        for (packet, mac) in [(INQUIRY, "02:12:34:56:78:9A"), (PAGE, "02:89:AB:CD:EF:12")] {
            let mut air = bits(packet);
            air.truncate(366);
            for _ in 0..2 {
                let hits = receive(&air);
                assert_eq!(hits.len(), 1);
                assert_eq!(hits[0].address.0, format!("classic:{mac}"));
                assert_eq!(hits[0].us, 366);
                for b in &mut air {
                    *b ^= 1;
                }
            }
        }
    }

    #[test]
    fn fec_corrects_each_single_error_and_rejects_double_errors() {
        let original = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 0];
        for i in 0..15 {
            let mut damaged = original;
            damaged[i] ^= 1;
            for j in i + 1..15 {
                let mut double = damaged;
                double[j] ^= 1;
                assert!(correct(&mut double).is_none());
            }
            correct(&mut damaged).unwrap();
            assert_eq!(damaged, original);
        }
    }

    #[test]
    fn classic_sender_requires_checked_payload() {
        let mut air = bits(INQUIRY);
        assert!(receive(&air[..365]).is_empty());
        assert!(receive(&bits(BAD_CRC)).is_empty());
        air[77] ^= 1;
        air[130] ^= 1;
        assert_eq!(receive(&air).len(), 1);
        // Two corrupt header check repetitions change a decoded bit.
        air[105] ^= 1;
        air[106] ^= 1;
        assert!(receive(&air).is_empty());
    }

    #[test]
    fn activity_needs_a_header_and_excludes_verified_senders_and_inquiries() {
        let observe = |hex: &str, len, invert| {
            let air = bits(hex);
            let samples: Vec<_> = air[..len].iter().flat_map(|&b| [b ^ invert; 4]).collect();
            let mut survey = Survey::default();
            scan(2403, &samples, 0..samples.len(), &mut survey, &mut vec![]);
            survey.activity()
        };
        assert!(observe(PAGE, 68, 0).is_empty());
        assert!(observe(PAGE, 366, 0).is_empty());
        assert!(observe(INQUIRY, 126, 0).is_empty());
        for inv in [0, 1] {
            assert_eq!(observe(PAGE, 126, inv).get(&0x11448c), Some(&1));
        }
    }

    #[test]
    fn receiver_hits_merge_once_and_preserve_power_veto() {
        let samples: Vec<_> = bits(INQUIRY).into_iter().flat_map(|b| [b; 4]).collect();
        let mut a = Survey::default();
        let mut b = Survey::default();
        a.track_codes();
        b.track_codes();
        let mut hits = vec![];
        let mut other = vec![];
        let mac = [2, 18, 52, 86, 120, 154];
        scan(2403, &samples, 0..samples.len(), &mut a, &mut hits);
        a.merge_remote(&mut hits, 270, &mac);
        b.merge_remote(&mut other, 268, &mac);
        assert_eq!(hits.len(), 1);
        assert_eq!(a.counts.classic, 1);
        assert_eq!(other[0].address, hits[0].address);
        a.reject_mirrors(&mut b, &[[20, 10]; 23]);
        assert!(a.keep(&hits[0]));
        assert!(!b.keep(&other[0]));
        assert_eq!(b.counts.classic, 0);
    }

    #[test]
    fn classic_mirror_does_not_create_a_second_sender() {
        let samples: Vec<_> = bits(INQUIRY).into_iter().flat_map(|b| [b; 4]).collect();
        let decode = || {
            let mut s = Survey::default();
            s.track_codes();
            let mut hits = vec![];
            scan(2403, &samples, 0..samples.len(), &mut s, &mut hits);
            (s, hits.pop().unwrap())
        };
        let (mut a, left) = decode();
        let (mut b, right) = decode();
        a.reject_mirrors(&mut b, &[[20, 10]; 23]);
        assert!(a.keep(&left));
        assert!(!b.keep(&right));
    }
}
