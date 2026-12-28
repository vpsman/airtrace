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
fn scan(mhz: u16, data: &[u8]) -> Vec<Hit> {
    let bits: Vec<u8> = data
        .iter()
        .flat_map(|b| (0..8).rev().map(move |i| (b >> i) & 1))
        .collect();
    let mut out = Vec::new();
    if (2405..=2480).contains(&mhz) && mhz.is_multiple_of(5) {
        zigbee(&bits, &mut out)
    }
    if let Some(channel) = match mhz {
        2402 => Some(37),
        2426 => Some(38),
        2480 => Some(39),
        _ => None,
    } {
        bluetooth(&bits, channel, &mut out);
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
fn mac(d: &[u8]) -> Option<Address> {
    if d.len() < 7 || crc16(d) != 0 {
        return None;
    }
    let f = u16::from_le_bytes([d[0], d[1]]);
    // Legacy frame versions with an explicit PAN and sender. Ignore ACKs,
    // sequence-suppressed frames and newer PAN compression conventions.
    if f & 0x3100 != 0 || !matches!(f & 7, 0 | 1 | 3) {
        return None;
    }
    let mut i = 3;
    let dest = (f >> 10) & 3;
    i += match dest {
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
        word(3)?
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
            let peer = if f & 7 == 1 && dest == 2 && pan != 0xffff && word(3)? == pan {
                let dst = word(5)?;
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
fn frame(bits: &[u8], start: usize, inv: u32) -> Option<(Address, u64)> {
    let mut data = [0u8; 128];
    for n in 0..256 {
        let w = symbol(bits, start + n * 64)? ^ inv;
        let k = (0..16).min_by_key(|&i| dist(w, i))?;
        if dist(w, k) > 8 {
            return None;
        }
        data[n / 2] |= (k as u8) << (4 * (n % 2));
        if n == 1 && !(7..=127).contains(&data[0]) {
            return None;
        }
        if n % 2 == 1 && n / 2 == data[0] as usize {
            // 250 kb/s. Four preamble octets, SFD and PHR precede the PSDU (with FCS).
            return Some((mac(&data[1..=n / 2])?, (6 + u64::from(data[0])) * 32));
        }
    }
    None
}
fn zigbee(bits: &[u8], out: &mut Vec<Hit>) {
    let mut w = [0u32; 2];
    let mut ignore = 0;
    for (i, &b) in bits.iter().enumerate() {
        let v = (w[i % 2] << 1) | b as u32;
        w[i % 2] = v;
        if i < 254 || i < ignore {
            continue;
        }
        let d = dist(v, 10);
        if (6..=25).contains(&d) {
            continue;
        }
        let inv = if d > 15 { u32::MAX } else { 0 };
        if dist(symbol(bits, i - 126).unwrap() ^ inv, 7) > 6
            || dist(symbol(bits, i - 190).unwrap() ^ inv, 0) > 7
            || dist(symbol(bits, i - 254).unwrap() ^ inv, 0) > 7
        {
            continue;
        }
        if let Some((address, us)) = frame(bits, i + 2, inv) {
            out.push(Hit {
                offset: i,
                address,
                us,
            });
            ignore = i + 128
        }
    }
}
// BLE advertising channels use the fixed access address, whitening LFSR
// and CRCInit 0x555555 (register expressed in reflected bit order).
fn crc24(data: &[u8]) -> u32 {
    let mut reg = 0xaaaaaau32;
    for &b in data {
        reg ^= b as u32;
        for _ in 0..8 {
            reg = (reg >> 1) ^ if reg & 1 > 0 { 0xda6000 } else { 0 }
        }
    }
    reg
}
fn advert(bits: &[u8], channel: u8, inv: u8) -> Option<(Address, u64)> {
    let mut state = channel | 64;
    let mut p = [0u8; 42];
    for i in 0..42 {
        for j in 0..8 {
            let bit = *bits.get((8 * i + j) * 4)? ^ (state & 1) ^ inv;
            state = (state >> 1) ^ if state & 1 > 0 { 0x44 } else { 0 };
            p[i] |= bit << j;
        }
        if i == 1 && (!matches!(p[0] & 15, 0 | 1 | 2 | 4 | 6) || !(6..=37).contains(&p[1])) {
            return None;
        }
        if i == p[1] as usize + 4 {
            if crc24(&p[..=i]) != 0 {
                return None;
            }
            let name = if p[0] & 15 == 1 {
                None
            } else {
                local_name(&p[8..i - 2])
            };
            return Some((
                (
                    p[2..8]
                        .iter()
                        .rev()
                        .map(|b| format!("{b:02X}"))
                        .collect::<Vec<_>>()
                        .join(":"),
                    name,
                    None,
                ),
                // LE 1M. Preamble, access address, two-byte header, payload and CRC.
                (10 + u64::from(p[1])) * 8,
            ));
        }
    }
    None
}
fn bluetooth(bits: &[u8], ch: u8, out: &mut Vec<Hit>) {
    let mut w = [0u32; 4];
    let mut ignore = 0;
    for (i, &b) in bits.iter().enumerate() {
        let v = (w[i % 4] >> 1) | ((b as u32) << 31);
        w[i % 4] = v;
        if i < 124 || i < ignore {
            continue;
        }
        let d = (v ^ 0x8e89bed6).count_ones();
        if (3..=29).contains(&d) {
            continue;
        }
        if let Some((address, us)) = bits
            .get(i + 4..)
            .and_then(|s| advert(s, ch, u8::from(d > 16)))
        {
            out.push(Hit {
                offset: i,
                address,
                us,
            });
            ignore = i + 128;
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

// A complete frame can span two reads. Re-decode a bounded overlap and
// commit each delimiter only once, after enough lookahead for a max PSDU.
pub fn batch(mhz: u16, data: &[u8], previous: usize, finished: bool) -> Vec<Hit> {
    const GUARD: usize = 2560;
    let lo = previous.saturating_sub(GUARD);
    let hi = if finished {
        data.len()
    } else {
        data.len().saturating_sub(GUARD)
    };
    let base = lo.saturating_sub(64);
    scan(mhz, &data[base..])
        .into_iter()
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
        for pos in [100, 47439, 47440, 49981, 50000, 50100] {
            let mut data = vec![0; 100000];
            data[pos..pos + packet.len()].copy_from_slice(&packet);
            let mut hits = batch(2402, &data[..50000], 0, false);
            hits.extend(batch(2402, &data, 50000, true));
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
    fn only_same_pan_unicast_data_identifies_a_peer() {
        let frame = |kind: u8, dest: u16, pan: u16| {
            let mut bytes = vec![kind, 0x88, 0x17, 0xcd, 0xab];
            bytes.extend(dest.to_le_bytes());
            bytes.extend(pan.to_le_bytes());
            bytes.extend([0x34, 0x12, 1, 2]);
            bytes.extend(crc16(&bytes).to_le_bytes());
            mac(&bytes).unwrap().2
        };
        assert_eq!(frame(1, 7, 0xabcd), Some(7));
        for dst in [0xffff, 0xfffe, 0x1234] {
            assert_eq!(frame(1, dst, 0xabcd), None);
        }
        assert_eq!(frame(1, 7, 0xbeef), None);
        assert_eq!(frame(3, 7, 0xabcd), None);
    }
    #[test]
    fn dsss_source_and_fcs() {
        let mut air = vec![0; 5];
        for b in [
            0, 0, 0, 0, 0xa7, 13, 0x61, 0x88, 0x17, 0xcd, 0xab, 0, 0, 0x34, 0x12, 1, 2, 0x9c, 0x14,
        ] {
            for s in [b & 15, b >> 4] {
                for k in (0..32).rev() {
                    air.extend([((PAT[s] >> k) & 1) as u8; 2])
                }
            }
        }
        air.extend([0; 8]);
        let good = scan(2425, &bytes(&air));
        assert_eq!(good.len(), 1);
        assert_eq!(good[0].address.0, "ABCD/1234");
        assert_eq!(good[0].address.2, Some(0));
        assert_eq!(good[0].us, 608);
        assert!(scan(2425, &bytes(&air[..air.len() - 32])).is_empty());
        let start = air.len() - 8 - 64;
        air[start..start + 64].fill(0);
        assert!(scan(2425, &bytes(&air)).is_empty());
        assert_eq!(crc16(b"123456789"), 0x2189);
    }
}
