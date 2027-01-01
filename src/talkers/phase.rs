//! One session per uninterrupted group of phase visits. The receiver
//! finishes an old 1440-byte block before acknowledging a change of tuning.
use super::*;
const BLOCK: usize = 1440;
const RECORD: usize = 10;
const PAIR_BYTES_MS: usize = 625;
pub(super) const EXTRA_MS: u64 = 100;
const SETTLE_MS: usize = 20;

fn bytes_per_ms(paired: bool) -> usize {
    if paired {
        PAIR_BYTES_MS
    } else {
        500
    }
}

#[derive(Default)]
pub(super) struct Session {
    connection: Option<(TcpStream, usize)>,
    pub reused: u64,
    pub retries: u64,
}

impl Session {
    pub fn capture<T>(
        &mut self,
        receiver: &Receiver,
        centre: u16,
        paired: bool,
        ms: u64,
        mut read: impl FnMut(&mut TcpStream, bool) -> Result<T>,
    ) -> Result<T> {
        let mut previous = self.connection.take();
        loop {
            let reused = previous.is_some();
            let (mut stream, tail) = match previous.take() {
                Some(socket) => socket,
                None => {
                    let timeout = Duration::from_secs(2);
                    let s = TcpStream::connect_timeout(&receiver.address, timeout)?;
                    s.set_read_timeout(Some(timeout))?;
                    s.set_write_timeout(Some(timeout))?;
                    s.set_nodelay(true)?;
                    (s, 0)
                }
            };
            let result = tune(&mut stream, centre, paired, reused, tail)
                .and_then(|()| read(&mut stream, reused));
            match result {
                Err(_) if reused => {
                    // No observations from this attempt have been published.
                    self.retries += 1;
                    continue;
                }
                Err(e) => return Err(e),
                Ok(value) => {
                    self.reused += u64::from(reused);
                    if receiver.phase_batch {
                        let bytes = (SETTLE_MS + ms as usize) * bytes_per_ms(paired);
                        // read_pair consumes the entire last block, including
                        // optional passive discovery records in its padding.
                        let tail = if paired {
                            0
                        } else {
                            (BLOCK - bytes % BLOCK) % BLOCK
                        };
                        self.connection = Some((stream, tail));
                    }
                    return Ok(value);
                }
            }
        }
    }
}

fn tune(s: &mut TcpStream, centre: u16, paired: bool, reused: bool, tail: usize) -> Result<()> {
    let w = u32::from(centre).to_be_bytes();
    let (cmd, marker) = if paired {
        (0xe9, b"AT-PAIR1")
    } else {
        (0xe1, b"AT-PHS4!")
    };
    s.write_all(&[cmd, w[0], w[1], w[2], w[3]])?;
    let mut block = [0; BLOCK];
    if reused {
        s.read_exact(&mut block[..tail])?;
    } else {
        s.read_exact(&mut block[..12])?;
        ensure!(&block[..4] == b"RTL0", "Invalid receiver header");
    }
    for n in 0..=32 {
        s.read_exact(&mut block[..12])?;
        if block.starts_with(marker) && block[8..12] == w {
            break;
        }
        ensure!(n < 32, "No phase acknowledgement · check firmware");
        s.read_exact(&mut block[12..])?;
    }
    s.read_exact(&mut vec![0; SETTLE_MS * bytes_per_ms(paired)])?;
    Ok(())
}

// Each paired bit spans 500 ns. Hold it for two ticks of the decoders'
// 250 ns clock to keep packet offsets, lengths and mirror timing identical.
fn expand(byte: u8) -> [u8; 2] {
    let mut value = 0u16;
    for i in (0..8).rev() {
        value = (value << 2) | (3 * u16::from((byte >> i) & 1));
    }
    value.to_be_bytes()
}

type Discoveries = [Vec<(usize, [u8; 6])>; 2];
pub(super) struct Pair {
    pub raw: [Vec<u8>; 2],
    pub power: Vec<[u8; 2]>,
    pub discovery: Option<Discoveries>,
}

pub(super) fn read_pair(s: &mut impl Read) -> Result<Pair> {
    let mut data = vec![0; EXTRA_MS as usize * PAIR_BYTES_MS];
    s.read_exact(&mut data)?;
    let mut raw = std::array::from_fn(|_| Vec::with_capacity(EXTRA_MS as usize * 500));
    let mut power = Vec::with_capacity(data.len() / RECORD);
    for row in data.as_chunks::<RECORD>().0 {
        ensure!(row[8] <= 30 && row[9] <= 30, "Invalid paired power");
        power.push([row[8], row[9]]);
        for group in row[..8].as_chunks::<2>().0 {
            raw[0].extend_from_slice(&expand(group[0]));
            raw[1].extend_from_slice(&expand(group[1]));
        }
    }
    let mut tail = [0; 1320];
    s.read_exact(&mut tail)?;
    let discovery = if &tail[..8] == b"AT-FHS01" {
        let mut lanes = [Vec::new(), Vec::new()];
        ensure!(tail[10] <= 64, "Invalid passive discovery count");
        for row in tail[20..].as_chunks::<20>().0.iter().take(tail[10].into()) {
            let end = u32::from_be_bytes([0, row[1], row[2], row[3]]) as usize;
            let mac: [u8; 6] = row[10..16].try_into().unwrap();
            ensure!(
                row[0] < 2
                    && (134..=199403).contains(&end)
                    && mac != [0; 6]
                    && mac != [255; 6]
                    && !(mac[3..5] == [0x9e, 0x8b] && mac[5] < 64),
                "Invalid passive discovery row"
            );
            lanes[row[0] as usize].push((2 * end, mac));
        }
        Some(lanes)
    } else {
        None
    };
    Ok(Pair {
        raw,
        power,
        discovery,
    })
}

// Scanning each chain in ascending order gives the most disjoint
// 8 MHz pairs. Leave primary, fixed and survey dwells untouched.
pub(super) fn pairs(mut frequencies: Vec<u16>) -> Vec<(u16, bool)> {
    let order = frequencies.clone();
    frequencies.sort_unstable();
    let mut visits = Vec::new();
    while !frequencies.is_empty() {
        let low = frequencies.remove(0);
        let paired = if let Ok(n) = frequencies.binary_search(&(low + 8)) {
            frequencies.remove(n);
            true
        } else {
            false
        };
        visits.push((low, paired));
    }
    // Sorting is only for the matching step. Restore the receiver's offset
    // even when both receivers cover the entire band every round.
    visits.sort_by_key(|(low, _)| order.iter().position(|f| f == low));
    visits
}

// In a full scan, a spare Classic-only lane can revisit a neighbour.
// LE-capable singles keep their full sample rate.
pub(super) fn pair_low(mhz: u16, two: bool, full: bool) -> Option<u16> {
    if two {
        Some(mhz)
    } else if full && mhz % 2 == 1 {
        Some(if mhz >= 2410 { mhz - 8 } else { mhz })
    } else {
        None
    }
}

// Receivers drift relative to one another. If a peer is on our next
// frequency, bring another pending visit forward, never drop a visit.
pub(super) fn avoid_overlap(visits: &mut [(u16, bool)], busy: &[u16], full: bool) {
    if let Some(i) = visits
        .iter()
        .position(|&(mhz, two)| match pair_low(mhz, two, full) {
            Some(low) => !busy.contains(&low) && !busy.contains(&(low + 8)),
            None => !busy.contains(&mhz),
        })
    {
        visits.swap(0, i);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_lanes_duplicate_every_decision_for_the_compact_filter() {
        let mut buf = vec![0u8; 62500 + 1320];
        for (byte, row) in (0..=u8::MAX).zip(buf.as_chunks_mut::<RECORD>().0) {
            row[..8].copy_from_slice(&[byte, !byte].repeat(4));
        }
        let [low, high] = read_pair(&mut &buf[..]).unwrap().raw;
        for byte in 0..=u8::MAX {
            let start = usize::from(byte) * 8;
            for (lane, expected) in [(&low, byte), (&high, !byte)] {
                let ticks = u64::from_be_bytes(lane[start..start + 8].try_into().unwrap());
                for i in 0..32 {
                    assert_eq!(
                        (ticks >> (2 * i)) & 3,
                        3 * u64::from((expected >> (i % 8)) & 1)
                    );
                }
            }
        }
    }

    #[test]
    fn legacy_and_remote_pair_tails() {
        let mut buf = vec![0u8; 62500 + 1320];
        assert!(read_pair(&mut &buf[..]).unwrap().discovery.is_none());
        buf[62500..62508].copy_from_slice(b"AT-FHS01");
        buf[62510] = 1;
        buf[62520..62524].copy_from_slice(&[1, 0, 0, 134]);
        buf[62530..62536].copy_from_slice(&[2, 3, 4, 5, 6, 7]);
        let d = read_pair(&mut &buf[..]).unwrap().discovery.unwrap();
        assert_eq!(d[1], [(268, [2, 3, 4, 5, 6, 7])]);
        buf[62520] = 2;
        assert!(read_pair(&mut &buf[..]).is_err());
        assert!(read_pair(&mut &buf[..63000]).is_err());
    }

    #[test]
    fn overlap_uses_both_lanes_and_preserves_the_remaining_work() {
        let mut visits = [(2403, true), (2404, true), (2467, false)];
        avoid_overlap(&mut visits, &[2411, 2404], false);
        assert_eq!(visits, [(2467, false), (2404, true), (2403, true)]);
        avoid_overlap(&mut visits, &[2467, 2404, 2403], true);
        assert_eq!(visits[0], (2467, false));
        avoid_overlap(&mut visits, &[2459], true);
        assert_eq!(visits[0], (2404, true));
    }
}
