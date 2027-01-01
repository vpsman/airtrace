//! Decode hard differential decisions. Return link addresses and public identity fields of
//! checksum-verified frames. No payloads or decryption.
// Sample offset, identity, and complete on-air frame duration in µs.
#[derive(Debug, PartialEq)]
pub struct Hit {
    pub offset: usize,
    pub address: Address,
    pub us: u64,
}
type Address = (String, Option<String>, Option<u16>);
pub mod bluetooth;
mod packed;
use packed::Filter;
#[cfg(test)]
fn scan(mhz: u16, data: &[u8]) -> Vec<Hit> {
    batch(mhz, data, 0, true, false, &mut bluetooth::Survey::default())
}

fn unpack(data: &[u8]) -> Vec<u8> {
    const TABLE: [[u8; 8]; 256] = {
        let mut a = [[0; 8]; 256];
        let mut i = 0;
        while i < 256 {
            let mut j = 0;
            while j < 8 {
                a[i][j] = ((i >> (7 - j)) & 1) as u8;
                j += 1;
            }
            i += 1;
        }
        a
    };
    let mut out = Vec::with_capacity(data.len() * 8);
    for &x in data {
        out.extend_from_slice(&TABLE[x as usize]);
    }
    out
}
fn crc16(data: &[u8]) -> u16 {
    let mut reg = 0u16;
    for &b in data {
        reg ^= b as u16;
        for _ in 0..8 {
            reg = (reg >> 1) ^ if reg & 1 > 0 { 0x8408 } else { 0 }
        }
    }
    reg
}
// Sender eligibility is separate from the frame checksum.
fn mac_address(d: &[u8]) -> Option<Address> {
    if d.len() < 7 {
        return None;
    }
    let f = u16::from_le_bytes([d[0], d[1]]);
    let version = (f >> 12) & 3;
    if version == 3 || (version < 2 && f & 0x0300 != 0) || !matches!(f & 7, 0 | 1 | 3) {
        return None;
    }
    // 2015 can omit the sequence number. With two extended addresses it
    // carries either just the destination PAN or no PAN. Skip both layouts
    // rather than attributing a sender to an uncertain network.
    let start = if f & 0x0100 == 0 { 3 } else { 2 };
    let dest = (f >> 10) & 3;
    if version == 2 && dest == 3 && f >> 14 == 3 {
        return None;
    }
    let mut i = start
        + match dest {
            0 => 0,
            2 => 4,
            3 => 10,
            _ => return None,
        };
    let word = |p: usize| -> Option<u16> { Some(u16::from_le_bytes([*d.get(p)?, *d.get(p + 1)?])) };
    let pan = if f & 64 != 0 {
        if dest == 0 {
            return None;
        };
        word(start)?
    } else {
        i += 2;
        word(i - 2)?
    };
    let end = d.len() - 2;
    match f >> 14 {
        2 if i + 2 <= end && word(i)? < 0xfffe => {
            let src = word(i)?;
            let ieee = if f & 0x020f == 1 {
                zigbee_ieee(&d[i + 2..end], src)
            } else {
                None
            };
            // A unicast MAC destination is evidence of a single attempted
            // hop, not necessarily the final network-layer recipient.
            let peer = if f & 7 == 1 && dest == 2 && pan != 0xffff && word(start)? == pan {
                let dst = word(start + 2)?;
                (dst < 0xfffe && dst != src).then_some(dst)
            } else {
                None
            };
            Some((format!("{pan:04X}/{src:04X}"), ieee, peer))
        }
        3 if i + 8 <= end => Some((
            format!(
                "{pan:04X}/{:016X}",
                u64::from_le_bytes(d[i..i + 8].try_into().ok()?)
            ),
            None,
            None,
        )),
        _ => None,
    }
}
// 802.15.4 2.4 GHz spreading table. The MSK-equivalent sign between
// consecutive chips alternates with I/Q parity. First sign depends on the
// preceding symbol and is omitted.
const fn patterns() -> [u32; 16] {
    let mut a = [0; 16];
    let mut k = 0;
    while k < 16 {
        let w =
            0xd9c3522eu32.rotate_right(4 * (k as u32 % 8)) ^ if k >= 8 { 0x55555555 } else { 0 };
        a[k] = (w ^ (w >> 1) ^ 0x55555555) & 0x7fffffff;
        k += 1;
    }
    a
}
const PAT: [u32; 16] = patterns();
fn dist(w: u32, i: usize) -> u32 {
    ((w & 0x7fffffff) ^ PAT[i]).count_ones()
}
fn symbol(bits: &[u8], idx: usize) -> Option<u32> {
    Some(
        bits.get(idx..idx + 63)?
            .iter()
            .step_by(2)
            .fold(0u32, |w, &b| (w << 1) | b as u32),
    )
}
struct Frame {
    address: Option<Address>,
    psdu_len: u8,
}

fn frame(bits: &[u8], start: usize, decode: impl Fn(u32) -> Option<usize>) -> Option<Frame> {
    let mut data = [0u8; 128];
    for n in 0..256 {
        let k = decode(symbol(bits, start + n * 64)?)?;
        data[n / 2] |= (k as u8) << (4 * (n % 2));
        if n == 1 && !(7..=127).contains(&data[0]) {
            return None;
        }
        if n % 2 == 1 && n / 2 == data[0] as usize {
            let packet = &data[1..=n / 2];
            if crc16(packet) != 0 {
                return None;
            }
            return Some(Frame {
                address: mac_address(packet),
                psdu_len: data[0],
            });
        }
    }
    None
}

// At a chip boundary opposite phase changes can cancel. Noise then
// determines their sign. Require exact agreement where adjacent signs
// agree, excluding the two edges that depend on neighbouring symbols.
const fn stable_chips(index: usize) -> u32 {
    let p = PAT[index];
    !(p ^ (p << 1)) & 0x7fff_fffe
}

fn boundary_match(word: u32, index: usize) -> bool {
    (word ^ PAT[index]) & stable_chips(index) == 0
}

fn zigbee<'a, const PAIRED: bool>(
    bits: impl Fn() -> &'a [u8],
    len: usize,
    words: &[u64],
    mut emit: impl FnMut(Hit, bool),
) {
    let mut ignore = 254;
    let compact;
    let (input, size, filter, step) = if PAIRED {
        compact = packed::compact_pairs(words);
        (compact.as_slice(), len / 2, Filter::CompactZigbee, 2)
    } else {
        (words, len, Filter::Zigbee, 1)
    };
    for (j, mask) in packed::masks(input, size, filter).into_iter().enumerate() {
        for pos in packed::indices(mask, j * 64, size) {
            // Frame decoding and offsets always use the original 250 ns ticks.
            let i = pos * step;
            if i < ignore {
                continue;
            }
            let chip = |back: usize| packed::fast_word(words, i - 64 * back).reverse_bits();
            let v = chip(0);
            let d = dist(v, 10);
            let normal = || {
                if (6..=25).contains(&d) {
                    return None;
                }
                let inv = if d > 15 { u32::MAX } else { 0 };
                if dist(chip(1) ^ inv, 7) > 6
                    || dist(chip(2) ^ inv, 0) > 7
                    || dist(chip(3) ^ inv, 0) > 7
                {
                    return None;
                }
                frame(bits(), i + 2, |w| {
                    let k = (0..16).min_by_key(|&i| dist(w ^ inv, i))?;
                    (dist(w ^ inv, k) <= 8).then_some(k)
                })
                .map(|frame| (frame, inv != 0))
            };
            // A boundary delimiter can also pass the normal prefilter.
            // Prefer a valid ordinary decode and never count both.
            let decoded = normal().or_else(|| {
                if !PAIRED {
                    return None;
                }
                // See docs/boundary-recovery.md for the paired comparison and retention criteria.
                // The delimiter fixes the polarity for the entire frame.
                let inv = [0, u32::MAX]
                    .into_iter()
                    .find(|&inv| boundary_match(v ^ inv, 10))?;
                if !boundary_match(chip(1) ^ inv, 7)
                    || !boundary_match(chip(2) ^ inv, 0)
                    || !boundary_match(chip(3) ^ inv, 0)
                {
                    return None;
                }
                frame(bits(), i + 2, |w| {
                    (0..16).find(|&k| boundary_match(w ^ inv, k))
                })
                .map(|frame| (frame, inv != 0))
            });
            if let Some((Frame { address, psdu_len }, inverted)) = decoded {
                if let Some(address) = address {
                    emit(
                        Hit {
                            offset: i,
                            address,
                            // Four preamble bytes, SFD, PHR, then the PSDU including FCS.
                            us: (6 + u64::from(psdu_len)) * 32,
                        },
                        inverted,
                    );
                } else if !PAIRED {
                    continue;
                }
                // Skip the entire checksum-valid payload on paired lanes,
                // even if its sender is unknown. The length byte begins at
                // i + 2 and each byte spans 128 ticks.
                ignore = if PAIRED {
                    i + 2 + (1 + usize::from(psdu_len)) * 128
                } else {
                    i + 128
                };
            }
        }
    }
}
// Only read source addressing fields from standard Zigbee PRO headers.
// The MAC sender is the radio we heard. A forwarded packet's NWK source
// can be a different device, so never use its extended origin for a relay.
fn zigbee_ieee(nwk: &[u8], sender: u16) -> Option<String> {
    let f = u16::from_le_bytes(nwk.get(..2)?.try_into().ok()?);
    if !matches!(f & 0x3f, 8 | 9) || f & 0xc000 != 0 || nwk.len() < 8 {
        return None;
    }
    let direct = nwk[4..6] == sender.to_le_bytes();
    let mut i = 8 + if f & 0x0800 != 0 { 8 } else { 0 };
    let ieee = |i: usize| -> Option<String> {
        let v = u64::from_le_bytes(nwk.get(i..i + 8)?.try_into().ok()?);
        (v != 0 && v != u64::MAX).then(|| format!("{v:016X}"))
    };
    let mut source = None;
    if f & 0x1000 != 0 {
        if direct {
            source = ieee(i)
        }
        i += 8;
    }
    if f & 0x100 != 0 {
        i += 1
    }
    if f & 0x400 != 0 {
        let n = *nwk.get(i)? as usize;
        if *nwk.get(i + 1)? as usize > n {
            return None;
        }
        i += 2 + n * 2;
    }
    // Hop-by-hop auxiliary header, explicit source and network key ID.
    if f & 0x200 != 0 && nwk.get(i)? & 0xf8 == 0x28 && nwk.len() >= i + 18 {
        let hop = ieee(i + 5)?;
        if source.is_some_and(|id| id != hop) {
            return None;
        }
        return Some(hop);
    }
    source
}

fn local_name(data: &[u8]) -> Option<String> {
    let mut rest = data;
    let mut short = None;
    while let Some((&size, after)) = rest.split_first() {
        if size == 0 {
            break;
        }
        let field = after.get(..size as usize)?;
        rest = &after[size as usize..];
        if matches!(field[0], 8 | 9) {
            let s = std::str::from_utf8(&field[1..])
                .ok()?
                .trim_matches('\0')
                .trim();
            if s.is_empty()
                || s.chars().any(|c| {
                    c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                })
            {
                continue;
            }
            if field[0] == 9 {
                return Some(s.to_owned());
            }
            short = Some(s.to_owned());
        }
    }
    short
}

// Inverted observations are a subset of the totals. Polarity alone cannot
// distinguish an on-channel frame from an off-channel image.
#[derive(Default, Debug, PartialEq)]
pub struct SurveyCounts {
    pub frames: u64,
    pub us: u64,
    pub inverted_frames: u64,
    pub inverted_us: u64,
}

// Input is one complete lane from read_pair, with each decision duplicated.
pub fn survey_counts(data: &[u8]) -> SurveyCounts {
    let expanded = std::cell::OnceCell::new();
    let bits = || expanded.get_or_init(|| unpack(data)).as_slice();
    let mut counts = SurveyCounts::default();
    zigbee::<true>(
        bits,
        data.len() * 8,
        &packed::words(data),
        |hit, inverted| {
            counts.frames += 1;
            counts.us += hit.us;
            if inverted {
                counts.inverted_frames += 1;
                counts.inverted_us += hit.us;
            }
        },
    );
    counts
}

// A complete frame can span two reads. Re-decode a bounded overlap and
// commit each delimiter only once, after enough lookahead for a max PSDU.
pub fn batch(
    mhz: u16,
    data: &[u8],
    previous: usize,
    finished: bool,
    bluetooth_only: bool,
    survey: &mut bluetooth::Survey,
) -> Vec<Hit> {
    // The longest LE Coded packet (S=8) spans about 8.5 kB at 4 Msps.
    const GUARD: usize = 9000;
    let lo = previous.saturating_sub(GUARD);
    let hi = if finished {
        data.len()
    } else {
        data.len().saturating_sub(GUARD)
    };
    let base = lo.saturating_sub(64);
    let expanded = std::cell::OnceCell::new();
    let bits = || expanded.get_or_init(|| unpack(&data[base..])).as_slice();
    let words = packed::words(&data[base..hi]);
    let mut out = Vec::new();
    if !bluetooth_only && (2405..=2480).contains(&mhz) && mhz.is_multiple_of(5) {
        zigbee::<false>(bits, (hi - base) * 8, &words, |hit, _| out.push(hit));
    }
    bluetooth::packed_scan(
        &words,
        mhz,
        bits,
        (lo - base) * 8..(hi - base) * 8,
        survey,
        &mut out,
    );
    out.into_iter()
        .filter_map(|mut hit| {
            hit.offset += base * 8;
            (lo * 8..hi * 8).contains(&hit.offset).then_some(hit)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn bytes(bits: &[u8]) -> Vec<u8> {
        bits.as_chunks::<8>()
            .0
            .iter()
            .map(|x| x.iter().fold(0, |w, &b| w * 2 + b))
            .collect()
    }
    #[test]
    fn header_addresses() {
        let mut data = vec![8, 0x12, 0, 0, 0x22, 0x11, 1, 2];
        data.extend(0x1122334455667788u64.to_le_bytes());
        data.extend([0x28, 1, 0, 0, 0]);
        data.extend(0x8877665544332211u64.to_le_bytes());
        data.extend([0; 5]);
        // Extended origin is different from this forwarding radio.
        assert_eq!(
            zigbee_ieee(&data, 0xabcd).as_deref(),
            Some("8877665544332211")
        );
        assert_eq!(zigbee_ieee(&data, 0x1122), None); // conflicting identity
        data[1] = 0x10;
        assert_eq!(zigbee_ieee(&data, 0xabcd), None);
        assert_eq!(
            zigbee_ieee(&data, 0x1122).as_deref(),
            Some("1122334455667788")
        );
        for i in 0..16 {
            assert!(zigbee_ieee(&data[..i], 0x1122).is_none())
        }
        assert_eq!(
            local_name(&[2, 1, 6, 2, 8, 65, 3, 9, 65, 66]).as_deref(),
            Some("AB")
        );
        assert_eq!(local_name(&[5, 9, 65]), None);
        assert_eq!(local_name(&[2, 9, 0xff]), None);
    }
    #[test]
    fn ble_channel_and_crc() {
        // Independently encoded LE 1M ADV_IND with AdvA 06:05:04:03:02:01.
        let mut stream = vec![0; 3];
        for byte in [
            0xd6, 0xbe, 0x89, 0x8e, 141, 212, 86, 163, 62, 163, 99, 182, 55, 196, 227,
        ] {
            for k in 0..8 {
                stream.extend([(byte >> k) & 1; 4]);
            }
        }
        stream.extend([0; 8]);
        let ok = scan(2402, &bytes(&stream));
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].us, 128);
        let packet = bytes(&stream);
        // A delimiter in either chunk, in the overlap or exactly on its edge.
        for pos in [100, 40983, 40984, 40985, 47439, 47440, 49981, 50000, 50100] {
            let mut data = vec![0; 100000];
            data[pos..pos + packet.len()].copy_from_slice(&packet);
            let mut survey = bluetooth::Survey::default();
            let mut hits = batch(2402, &data[..50000], 0, false, false, &mut survey);
            hits.extend(batch(2402, &data, 50000, true, false, &mut survey));
            assert_eq!(hits, scan(2402, &data));
            assert_eq!(hits.len(), 1);
        }
        assert_eq!(ok[0].address.0, "06:05:04:03:02:01");
        assert!(scan(2426, &bytes(&stream)).is_empty());
        for b in &mut stream[250..254] {
            *b ^= 1
        }
        assert!(scan(2402, &bytes(&stream)).is_empty());
    }
    #[test]
    fn thread_mac_headers_keep_the_sender_and_hop() {
        let decode = |fcf: u16, fields: &[u8]| {
            let mut frame = fcf.to_le_bytes().to_vec();
            frame.extend(fields);
            // Security control, counter, key index, opaque data and MIC.
            frame.extend([0x0d, 1, 0, 0, 0, 1, 0x42, 1, 2, 3, 4]);
            frame.extend(crc16(&frame).to_le_bytes());
            mac_address(&frame)
        };
        let fields = [17, 0xcd, 0xab, 7, 0, 0x34, 0x12];
        for fcf in [0x9869, 0xa869] {
            assert_eq!(
                decode(fcf, &fields),
                Some(("ABCD/1234".into(), None, Some(7)))
            );
        }
        assert_eq!(
            decode(0xa969, &fields[1..]),
            Some(("ABCD/1234".into(), None, Some(7)))
        );
        assert_eq!(
            decode(0x986b, &fields),
            Some(("ABCD/1234".into(), None, None))
        );
        assert_eq!(decode(0x9909, &fields), None); // no sequence suppression in 2006
        assert_eq!(decode(0xb869, &fields), None); // reserved version
        assert_eq!(decode(0xa049, &fields), None); // no PAN
        for fcf in [0xec09, 0xec49] {
            assert_eq!(decode(fcf, &[0; 20]), None); // no usable source PAN
        }
    }
    #[test]
    fn only_same_pan_unicast_data_identifies_a_peer() {
        let frame = |kind: u8, dest: u16, pan: u16| {
            let mut bytes = vec![kind, 0x88, 0x17, 0xcd, 0xab];
            bytes.extend(dest.to_le_bytes());
            bytes.extend(pan.to_le_bytes());
            bytes.extend([0x34, 0x12, 1, 2]);
            bytes.extend(crc16(&bytes).to_le_bytes());
            mac_address(&bytes).unwrap().2
        };
        assert_eq!(frame(1, 7, 0xabcd), Some(7));
        for dst in [0xffff, 0xfffe, 0x1234] {
            assert_eq!(frame(1, dst, 0xabcd), None);
        }
        assert_eq!(frame(1, 7, 0xbeef), None);
        assert_eq!(frame(3, 7, 0xabcd), None);
    }
    const ZIGBEE_FRAME: [u8; 19] = [
        0, 0, 0, 0, 0xa7, 13, 0x61, 0x88, 0x17, 0xcd, 0xab, 0, 0, 0x34, 0x12, 1, 2, 0x9c, 0x14,
    ];
    fn zigbee_air_data(data: &[u8]) -> Vec<u8> {
        let mut air = vec![0; 5];
        for &b in data {
            for s in [b & 15, b >> 4] {
                for k in (0..32).rev() {
                    air.extend([((PAT[usize::from(s)] >> k) & 1) as u8; 2])
                }
            }
        }
        air.extend([0; 8]);
        air
    }
    fn zigbee_air() -> Vec<u8> {
        zigbee_air_data(&ZIGBEE_FRAME)
    }
    #[test]
    fn zigbee_classic_and_le_share_a_single_2480_capture() {
        let mut air = zigbee_air();
        for bit in [0, 1, 0, 1]
            .into_iter()
            .chain((0..64).map(|k| ((0x4e7a2cce331a3ae2u64 >> k) & 1) as u8))
            .chain(
                [
                    0xd6, 0xbe, 0x89, 0x8e, 0x1c, 0x3b, 0x4b, 0x5d, 0x86, 0xf2, 0x99, 0x9c, 0xc6,
                    0xde, 0xcc, 0x4e, 0x2b, 0x55, 0x37, 0x37, 0x70,
                ]
                .into_iter()
                .flat_map(|b| (0..8).map(move |k| (b >> k) & 1)),
            )
        {
            air.extend([bit; 4]);
        }
        air.extend([0; 8]);
        let mut survey = bluetooth::Survey::default();
        let hits = batch(2480, &bytes(&air), 0, true, false, &mut survey);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].address.0, "ABCD/1234");
        assert_eq!(hits[1].address.0, "06:05:04:03:02:01");
        let counts = bluetooth::Links::default().finish(survey);
        assert_eq!((counts.classic, counts.requests), (1, 1));
    }

    fn check_paired_counts(bits: &[u8], expected: (u64, u64)) {
        // The fixture starts with five padding ticks. Removing one aligns
        // the duplicate samples exactly as in the paired reader.
        let mut data = bytes(&bits[1..]);
        assert!(data.iter().all(|b| (b ^ (b >> 1)) & 0x55 == 0));
        let (frames, us) = expected;
        assert_eq!(
            survey_counts(&data),
            SurveyCounts {
                frames,
                us,
                ..Default::default()
            }
        );
        data.iter_mut().for_each(|b| *b = !*b);
        assert_eq!(
            survey_counts(&data),
            SurveyCounts {
                frames,
                us,
                inverted_frames: frames,
                inverted_us: us
            }
        );
    }

    #[test]
    fn paired_boundary_symbols_require_stable_chips_and_valid_fcs() {
        for (i, a) in PAT.iter().enumerate() {
            for (j, b) in PAT[..i].iter().enumerate() {
                // No assignment of the uncertain signs can match two symbols.
                assert_ne!((a ^ b) & stable_chips(i) & stable_chips(j), 0);
            }
        }
        let air = zigbee_air();
        let boundary: Vec<_> = air.windows(3).map(|w| w[0] & w[2]).collect();
        assert!(scan(2425, &bytes(&boundary)).is_empty());
        check_paired_counts(&boundary, (1, 608));
        check_paired_counts(&boundary[..boundary.len() - 32], (0, 0));

        // Flip a stable chip in the final symbol (1), then replace it
        // with an intact but incorrect FCS symbol (0).
        let mut corrupt = boundary.clone();
        let last = air.len() - 8 - 64;
        let bit = last + 2 * stable_chips(1).leading_zeros() as usize;
        corrupt[bit] ^= 1;
        corrupt[bit + 1] ^= 1;
        check_paired_counts(&corrupt, (0, 0));
        corrupt[last..last + 64].copy_from_slice(&boundary[5..69]);
        check_paired_counts(&corrupt, (0, 0));
    }

    #[test]
    fn survey_skips_embedded_frames_but_counts_the_next_transmission() {
        let mut packet = ZIGBEE_FRAME[..15].to_vec();
        packet[5] = 30; // 9-byte MAC header, 19-byte payload, 2-byte FCS.
        packet.extend(ZIGBEE_FRAME);
        packet.extend(crc16(&packet[6..]).to_le_bytes());
        // An inverted outer frame followed by a shorter ordinary frame.
        // Only the first duration belongs in the inverted subtotal.
        let mut mixed = bytes(&zigbee_air_data(&packet)[1..]);
        mixed.iter_mut().for_each(|b| *b = !*b);
        mixed.extend(bytes(&zigbee_air()[1..]));
        assert_eq!(
            survey_counts(&mixed),
            SurveyCounts {
                frames: 2,
                us: 1760,
                inverted_frames: 1,
                inverted_us: 1152,
            }
        );
        for expected in [(1, 1152), (2, 1760)] {
            let air = zigbee_air_data(&packet);
            let boundary: Vec<_> = air.windows(3).map(|w| w[0] & w[2]).collect();
            check_paired_counts(&air, expected);
            check_paired_counts(&boundary, expected);
            packet.extend(ZIGBEE_FRAME);
        }
    }

    #[test]
    fn survey_skips_payload_even_when_outer_frame_has_no_pan() {
        // 2015 data frame with two extended addresses and no PAN ID.
        let mut packet = vec![0, 0, 0, 0, 0xa7, 40, 0x41, 0xec, 0x17];
        packet.extend(0x1122334455667788u64.to_le_bytes());
        packet.extend(0xfedcba9876543210u64.to_le_bytes());
        packet.extend(ZIGBEE_FRAME);
        packet.extend(crc16(&packet[6..]).to_le_bytes());
        for expected in [(0, 0), (1, 608)] {
            let air = zigbee_air_data(&packet);
            let boundary: Vec<_> = air.windows(3).map(|w| w[0] & w[2]).collect();
            check_paired_counts(&air, expected);
            check_paired_counts(&boundary, expected);
            packet.extend(ZIGBEE_FRAME);
        }
    }

    #[test]
    fn survey_totals_match_split_zigbee_reads() {
        let packet = bytes(&zigbee_air()[1..]);
        let mut data = vec![0; 50000];
        // Cross both the first batch's search boundary and the read boundary.
        for start in [500, 15900, 24900, 48000] {
            data[start..start + packet.len()].copy_from_slice(&packet);
        }
        data[49900..].copy_from_slice(&packet[..100]); // Incomplete final frame.
        let mut survey = bluetooth::Survey::default();
        let mut hits = batch(2425, &data[..25000], 0, false, false, &mut survey);
        hits.extend(batch(2425, &data, 25000, true, false, &mut survey));
        assert_eq!(hits.len(), 4);
        assert_eq!(
            survey_counts(&data),
            SurveyCounts {
                frames: hits.len() as u64,
                us: hits.iter().map(|hit| hit.us).sum(),
                ..Default::default()
            }
        );
    }

    #[test]
    fn dsss_source_and_fcs() {
        let mut air = zigbee_air();
        let good = scan(2425, &bytes(&air));
        assert_eq!(good.len(), 1);
        assert_eq!(good[0].address.0, "ABCD/1234");
        assert_eq!(good[0].address.2, Some(0));
        assert_eq!(good[0].us, 608);
        check_paired_counts(&air, (1, 608));
        assert!(scan(2425, &bytes(&air[..air.len() - 32])).is_empty());
        let start = air.len() - 8 - 64;
        air[start..start + 64].fill(0);
        assert!(scan(2425, &bytes(&air)).is_empty());
        check_paired_counts(&air, (0, 0));
        assert_eq!(crc16(b"123456789"), 0x2189);
    }
}
