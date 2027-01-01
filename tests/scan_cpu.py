"""Compare release collectors on identical unpaced loopback input.

Run python3 tests/scan_cpu.py /path/to/old/airtrace after cargo build --release.
This measures process CPU seconds per wideband + I/Q cycle, including SQLite.
No hardware is needed. The result does not measure time between radio visits.
"""
import argparse
import json
from pathlib import Path
import random
import resource
import sqlite3
import statistics
import struct
import subprocess
import tempfile
import time

from integration import APP, ROOT, exact, listen


def phase(noise, mhz, fixed):
    raw = bytearray(noise[:260000 if fixed else 60000])

    def inject(start, packet, step):
        bits = ''.join(str((byte >> i) & 1) * step for byte in bytes.fromhex(packet)
                       for i in range(8))
        size = len(bits) // 8
        raw[start:start + size] = int(bits, 2).to_bytes(size, 'big')

    # Reuse synthetic LE and Classic vectors from the decoder tests.
    if mhz == 2402:
        inject(59985, 'd6be898e8dd456a33ea363b637c4e3', 4)
        inject(183020, 'd6be898e88f056a33ea363b6723918429d7b83a263d0667b'
                       'a75233d8a2980824033b038e5c0b4a6178e9af', 4)
    if mhz == 2428:
        inject(21900, '7b4125395233465a84', 4)
        inject(26000, '7b4125395233465a84', 2)
    if mhz == 2403:
        inject(21212, '2aaea331e3cca2e7543ff0ff387efcc0686b0457fbecf7b91ff7'
                      '0f2b7d20dab2b157019b8a5ec964b646d1d65f29', 4)
    if mhz == 2404:
        inject(22000, 'd6be898e47bebbc21e35495b80f09f938094655ea9', 2)
    if mhz in (2425, 2475, 2480):
        # 802.15.4 packet spanning a read boundary.
        chips = ''
        for byte in bytes.fromhex('00000000a70d618817cdab0000341201029c14'):
            for symbol in (byte & 15, byte >> 4):
                shift = 4 * (symbol % 8)
                w = ((0xd9c3522e >> shift) | (0xd9c3522e << (32 - shift))) & 0xffffffff
                if symbol >= 8:
                    w ^= 0x55555555
                signs = (w ^ (w >> 1) ^ 0x55555555) & 0x7fffffff
                chips += ''.join(str((signs >> i) & 1) * 2 for i in reversed(range(32)))
        size = len(chips) // 8
        raw[159950:159950 + size] = int(chips, 2).to_bytes(size, 'big')
    return raw


def measurements(db, fixed):
    # The collector records asynchronously. The last Wi-Fi row follows all
    # preceding windows on the single receiver's queue.
    for _ in range(1000):
        if db.execute('SELECT count(*) FROM wifi').fetchone()[0] == 8 * 13:
            break
        time.sleep(.002)
    else:
        raise RuntimeError('missing Wi-Fi windows')

    def rows(table):
        return [json.loads(row[0]) for row in db.execute(f'SELECT data FROM {table} ORDER BY rowid')]

    frames = [frame['rows'][0] for frame in rows('frames')]
    windows = rows('listens')
    assert len(frames) == 4 and all(len(row['bins']) == 1670 for row in frames)
    assert any(row.get('bursts') for row in frames)
    assert len(windows) == 8 * (len(fixed) + 4)
    assert sum(w['bluetooth']['requests'] for w in windows) == 8
    assert sum(w['bluetooth']['data'] for w in windows) >= 2
    # Compare payloads without wall-clock times, including those in hop maps.
    for w in windows:
        w.pop('at')
        w['counts'] = {k: v[0] for k, v in w['counts'].items()}
        w['hops'] = {k: sorted(v) for k, v in w.get('hops', {}).items()}
    totals = db.execute('SELECT band,ch,id,sum(frames),sum(us),sum(ms) FROM airtime '
                        'GROUP BY band,ch,id ORDER BY band,ch,id').fetchall()
    return ([(r['bins'], r.get('bursts')) for r in frames], windows,
            [(r['ch'], r['ms'], r['rows']) for r in rows('wifi')], totals)


def replay(binary, channels, iq, noise):
    fixed = {2402, 2426, 2480} | {2405 + 5 * (ch - 11) for ch in channels}
    with tempfile.TemporaryDirectory() as directory, listen() as server:
        with listen() as http:
            port = http.getsockname()[1]
        server.settimeout(10)
        config = Path(directory) / 'test.toml'
        prefix = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        config.write_text(prefix.replace('8787', str(port)) + f"""
[[receiver]]
name = "Synthetic"
address = "127.0.0.1:{server.getsockname()[1]}"
whole_sweeps = true
wideband_sweeps = 1
[talkers]
channels = {channels}
zigbee_dwell_ms = 500
rounds = 2
[wifi]
channels = {list(range(1, 14))}
rounds = 2
""")
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        process = subprocess.Popen([binary, config], cwd=directory, stdout=subprocess.DEVNULL)
        rounds = sweeps = fft = 0
        tuned, wifi = set(), []
        try:
            while rounds < 8:
                with server.accept()[0] as s:
                    s.settimeout(3)
                    s.sendall(b'RTL0' + bytes(8))
                    cmd, arg = struct.unpack('>BI', exact(s, 5))
                    if cmd == 2:
                        assert arg == 250000
                        for i, data in enumerate(iq):
                            assert exact(s, 5) == struct.pack('>BI', 1, 2400100000 + i * 200000)
                            s.sendall(data)
                        sweeps += 1
                    elif cmd == 0xe7:
                        shots, centre = divmod(arg, 65536)
                        assert shots == 720 and centre == 2406 + 9 * (fft % 9)
                        header = struct.pack('<8sIII720I', b'AT-FFT02', centre, 100000, 720,
                                             *(x * 24000 for x in range(720)))
                        s.sendall(header + bytes(720) + struct.pack('<f', 1000) * 1024 +
                                  struct.pack('<I', 1000) * 1024 + bytes(2048))
                        fft += 1
                    elif cmd == 0xe1:
                        tuned.add(arg)
                        s.sendall(b'AT-PHS4!' + struct.pack('>I', arg) + phase(noise, arg, arg in fixed))
                    elif cmd == 0xe2:
                        wifi.append(arg)
                        rows = b''.join(struct.pack('>6sBBHHHH', bytes([2, 0, 0, 0, arg, role]),
                                                    role, 0, 8, 4 if role == 1 else 0, 2, 390)
                                        for role in (1, 2))
                        s.sendall(b'AT-WIFI1' + struct.pack('>HHHH', arg, 400, 2, 0) + rows)
                        if arg == 13:
                            assert wifi == list(range(1, 14))
                            assert fixed <= tuned and len(tuned - fixed) == 4
                            rounds += 1
                            tuned.clear()
                            wifi.clear()
                    else:
                        raise AssertionError((cmd, arg))
            assert (sweeps, fft) == (2, 18)
            # Hold the next request open while reading the last complete cycle.
            with server.accept()[0], sqlite3.connect(Path(directory) / 'airtrace.sqlite3') as db:
                result = measurements(db, fixed)
                process.terminate()
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(5)
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        cpu = (after.ru_utime - before.ru_utime) + (after.ru_stime - before.ru_stime)
        return result, cpu / 2


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('baseline', type=Path)
    args = parser.parse_args()
    noise = random.Random(42).randbytes(260000)
    rng = random.Random(75)
    iq = []
    for i in range(418):
        buf = bytearray(120 + (x % 16) for x in rng.randbytes(18192))
        if i % 7 == 0:
            buf[12000:12500] = noise[12000:12500]
        iq.append(buf)
    for channels in (list(range(11, 27)), [15, 25, 26]):
        times = [[], []]
        reference = None
        for trial in range(3):
            for n in ((0, 1) if trial % 2 == 0 else (1, 0)):
                result, seconds = replay((args.baseline.resolve(), APP)[n], channels, iq, noise)
                if reference is None:
                    reference = result
                assert reference == result, 'collector measurements differ'
                times[n].append(seconds)
        old, new = map(statistics.median, times)
        print(f'{len(channels)} channels, median CPU seconds per cycle '
              f'{old:.3f} → {new:.3f} ({old / new:.2f}×), measurements match', flush=True)
