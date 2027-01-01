"""Offline hardware substitute. Run after cargo build --release."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
import json
import math
import os
from pathlib import Path
import random
import socket
import sqlite3
import statistics
import struct
import subprocess
import tempfile
import threading
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'target/release/airtrace'


def listen():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen()
    return s


def exact(s, n):
    data = bytearray()
    while len(data) < n:
        chunk = s.recv(n - len(data))
        if not chunk:
            raise EOFError
        data += chunk
    return bytes(data)


def inject_ble(data, start):
    # One independently encoded BLE frame at 4 samples/bit.
    encoded = bytes.fromhex('d6be898e8dd456a33ea363b637c4e3')
    for i, b in enumerate(encoded):
        for j in range(8):
            data[start+i*4+j//2] |= (15 if b & (1 << j) else 0) << (4 if j%2 == 0 else 0)


def zigbee_symbols():
    # MAC sender ABCD/1234, 608 µs including the PHY header.
    for byte in bytes.fromhex('00000000a70d618817cdab0000341201029c14'):
        for symbol in (byte & 15, byte >> 4):
            shift = 4 * (symbol % 8)
            w = (0xd9c3522e >> shift) | (0xd9c3522e << (32 - shift))
            yield (w & 0xffffffff) ^ (0x55555555 if symbol >= 8 else 0)


def inject_zigbee(data, start):
    for w in zigbee_symbols():
        signs = (w ^ (w >> 1) ^ 0x55555555) & 0x7fffffff
        bits = ''.join(str((signs >> i) & 1) * 2 for i in reversed(range(32)))
        data[start:start+8] = int(bits, 2).to_bytes(8, 'big')
        start += 8


def radio(server, index, plans):
    rng = random.Random(index)
    noise = bytes(rng.randint(125, 130) for _ in range(4096))
    # 250 kS/s, +75 kHz, centre 2444.5 MHz.
    amp = [64, 22, 32][index]
    stall = index == 2
    tone = bytes(round(128 + amp * trig(t * 0.6 * math.pi))
                 for t in range(2048) for trig in (math.cos, math.sin))
    with server:
        while True:
            s, _ = server.accept()
            with s:
                s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                try:
                    if stall:
                        # No header, then a timeout and a six second local retry.
                        stall = False
                        time.sleep(3.5)
                        continue
                    s.sendall(b'RTL0' + bytes(8))
                    cmd = exact(s, 5)
                    if cmd[0] in (0xe3, 0xe4, 0xe6):
                        managed = cmd[0] == 0xe4
                        discover = cmd[0] == 0xe6
                        if discover:
                            assert cmd[1:4] == bytes(3)
                        if managed:
                            assert cmd[1:4] == bytes([0,1,1])
                            addresses = exact(s, 12)
                            assert addresses == bytes.fromhex('020000000002020000000001')
                        timing = bool(os.getenv("TEST_WIFI_AIRTIME"))
                        assert bool(cmd[-1] & 128) == timing
                        ch = cmd[-1] & 127
                        extra = struct.pack(">HI", 6, 2400) if timing else b""
                        assert index == 0 and ch in (1,6,11)
                        rows = []
                        if ch == 11:
                            for role in [1,2]:
                                metadata = b"Test" if role == 1 else bytes.fromhex("020000000001") if discover else b""
                                rows.append(struct.pack(">6sBBHHHH",bytes([2,0,0,0,0,role]),role,len(metadata) or int(managed),8,4 if role==1 else 0,2,390) + extra + metadata)
                            if discover:
                                rows.append(struct.pack(">6sBBHHHH",bytes([2,0,0,0,0,3]),2,6,8,0,2,320) + extra + bytes.fromhex("020000000099"))
                        s.sendall(bytes(1440) + (b"AT-WIFI5" if discover else b"AT-WIFI3" if managed else b"AT-WIFI2") + struct.pack(">HHHH",cmd[-1],400,len(rows),0) + b"".join(rows))
                        continue
                    if cmd[0] == 0xe1:
                        mhz = int.from_bytes(cmd[1:], 'big')
                        assert mhz in (2402, 2425, 2426, 2475, 2480)
                        plans[index].add(mhz)
                        # Simulate one queued rtl_tcp block before the marker.
                        s.sendall(bytes(1440) + b'AT-PHS4!' + cmd[1:] + bytes(10000))
                        size = 1500000 if mhz in (2425, 2475) else 250000
                        data = bytearray(size)
                        if mhz == 2402:
                            inject_ble(data, 0)
                        s.sendall(data)
                        continue
                    assert cmd == struct.pack('>BI', 2, 250000)
                    for step in range(418):
                        freq = 2400100000 + step * 200000
                        assert exact(s, 5) == struct.pack('>BI', 1, freq)
                        # Prior frequency data must be discarded.
                        block = bytes([255]) * 2000 + (tone if freq == 2444500000 else noise)
                        time.sleep(.006)
                        s.sendall(block[:101])
                        s.sendall(block[101:])
                except (EOFError, ConnectionError):
                    pass


def inactive_paired_survey():
    with tempfile.TemporaryDirectory() as directory, listen() as server:
        server.settimeout(5)
        config = Path(directory) / 'inactive.toml'
        base = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        for enabled in ('false', 'true'):
            with listen() as sock:
                port = sock.getsockname()[1]
            config.write_text(base.replace('8787', str(port)) + f"""
[[receiver]]
name = "Receiver A"
address = "127.0.0.1:{server.getsockname()[1]}"
phase_pairs = true
[talkers]
paired_survey = {enabled}
survey_receivers = ["Receiver A"]
""")
            p = subprocess.Popen([APP, config], cwd=directory, stderr=subprocess.PIPE, text=True)
            try:
                # The normal sweep starts even when every Zigbee channel is fixed.
                with server.accept()[0], urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as reply:
                    status = json.load(reply)
                assert status['paired_survey'] is None
                if enabled == 'true':
                    assert 'fixed' in status['paired_survey_error']
                else:
                    assert status['paired_survey_error'] is None
            finally:
                p.terminate()
                errors = p.communicate(timeout=5)[1]
            warnings = [line for line in errors.splitlines() if 'paired_survey' in line]
            if enabled == 'true':
                assert len(warnings) == 1 and warnings[0].startswith('WARNING [talkers] paired_survey')
                assert status['paired_survey_error'] in warnings[0], warnings
            else:
                assert not warnings, warnings
        print("PASS: status distinguishes a disabled paired survey from an unavailable one")


def phase_sweep(server, hops=range(418), block_size=18192):
    block = bytes([128]) * block_size
    with server.accept()[0] as s:
        s.settimeout(4)
        s.sendall(b'RTL0' + bytes(8))
        assert exact(s, 5) == struct.pack('>BI', 2, 250000)
        for i in hops:
            assert exact(s, 5) == struct.pack('>BI', 1, 2400100000 + 200000*i)
            s.sendall(block)


def phase_buffer(ms, paired, *, paced=False):
    # Include 20 ms of settling time and finish the last 1440-byte block.
    if paced:
        time.sleep((ms + 20) / 1000)
    size = (ms + 20) * (625 if paired else 500)
    return bytearray((size + 1439) // 1440 * 1440)


@contextmanager
def paired_collector(names, *, enabled=True, full_scan=False):
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        servers = [stack.enter_context(listen()) for _ in names]
        with listen() as sock:
            port = sock.getsockname()[1]
        config = Path(directory) / 'load.toml'
        base = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        plan = 'bluetooth_windows = 76' if full_scan else f'rounds = {ROUNDS_PER_SWEEP}'
        if not full_scan:
            # Minimize unrelated spectrum traffic for the rotation test.
            # Keep the CPU comparison on the original full I/Q sweep.
            base = base.replace('settle_ms = 20', 'settle_ms = 4').replace('dwell_ms = 16', 'dwell_ms = 4')
        config.write_text(base.replace('8787', str(port)) + ''.join(f"""
[[receiver]]
name = "{name}"
address = "127.0.0.1:{server.getsockname()[1]}"
phase_batch = true
phase_pairs = true
""" for name, server in zip(names, servers)) + f"""
[talkers]
channels = [15, 25]
survey_receivers = {json.dumps(names)}
paired_survey = {json.dumps(enabled)}
zigbee_dwell_ms = 500
{plan}
""")

        def fetch(endpoint):
            with urlopen(f'http://127.0.0.1:{port}/api/{endpoint}', timeout=2) as reply:
                result = json.load(reply)
            if endpoint == 'status':
                assert result['paired_survey_error'] is None, result
            return result

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            yield servers, fetch, p.pid, Path(directory) / 'airtrace.sqlite3'
        finally:
            p.terminate()
            p.wait(5)


def require_paired_check(condition, reason):
    if not condition:
        print(f'Paired survey check failed — {reason}')
        raise AssertionError(reason)


def check_solo_order(serve, *, full_scan=False):
    # With no peers, overlap avoidance cannot change the visit order.
    def replay(enabled):
        with paired_collector(['A'], enabled=enabled, full_scan=full_scan) as (servers, *_):
            return serve(servers[0])

    require_paired_check(replay(False) == replay(True), f'visit order changed with full_scan={full_scan}')


# Channels 15 and 25 are fixed. BLE 39 covers channel 26.
SURVEY_MHZ = [f for f in range(2405, 2475, 5) if f != 2425]
FIXED_MHZ = (2402, 2425, 2426, 2475, 2480)
ROUNDS_PER_SWEEP = 4


def paired_opportunities(visits):
    # Lanes 8 MHz apart cannot both lie on the 5 MHz survey grid.
    pairs = [centre for op, centre in visits if op == 0xe9]
    lanes = Counter(str(f) for centre in pairs for f in (centre-4, centre+4) if f in SURVEY_MHZ)
    return lanes, len(pairs)


def paired_complete(stats, visits):
    for i, (lanes, pairs) in enumerate(visits):
        radio = stats[str(i)]
        actual = {mhz: c['windows'] for mhz, c in radio['by_listening_mhz'].items()}
        # Only skipped lanes may be absent. Never accept a window on an
        # unvisited channel, even when its receiver's total is correct.
        assert all(0 < n <= lanes[mhz] for mhz, n in actual.items()), (actual, lanes)
        offered = sum(lanes.values())
        if (sum(actual.values()) + radio['skipped'] != offered
                or radio['unmatched_pairs'] != pairs - offered):
            return False
    return True


def serve_dedicated(s, survey, *, populated=False, paced=False):
    s.settimeout(4)
    s.sendall(b'RTL0' + bytes(8))
    for mhz in (*FIXED_MHZ, survey):
        cmd = exact(s, 5)
        assert cmd == struct.pack('>BI', 0xe1, mhz)
        data = phase_buffer(500, False, paced=paced)
        if populated and mhz == 2402:
            inject_ble(data, 10000)  # After the 20 ms settling interval.
        if populated and mhz == survey:
            inject_zigbee(data, 159950)  # Span a read boundary.
        s.sendall(b'AT-PHS4!' + cmd[1:] + data)


def default_paired_survey():
    """Count actual paired visits over two survey rotations at every receiver offset."""

    def serve(server):
        server.settimeout(8)
        rounds = []
        for n, survey in enumerate(SURVEY_MHZ * 2):
            # Four packet rounds per sweep. Each hop has 4 ms of settling
            # and two 512-sample complex transforms for the 4 ms dwell.
            part = n % ROUNDS_PER_SWEEP
            hops = range(part * 418 // ROUNDS_PER_SWEEP, (part + 1) * 418 // ROUNDS_PER_SWEEP)
            phase_sweep(server, hops, 2000 + 2 * 1024)
            with server.accept()[0] as s:
                serve_dedicated(s, survey)
                rounds.append([])
                remaining = 4
                while remaining:
                    cmd = exact(s, 5)
                    op, centre = struct.unpack('>BI', cmd)
                    assert op in (0xe1, 0xe9)
                    paired = op == 0xe9
                    rounds[-1].append((op, centre))
                    remaining -= 2 if paired else 1
                    assert remaining >= 0
                    s.sendall((b'AT-PAIR1' if paired else b'AT-PHS4!') + cmd[1:]
                              + phase_buffer(100, paired))
        return rounds

    check_solo_order(serve)
    names = list('ABCDEFGH')

    def replay(servers):
        with ThreadPoolExecutor(len(names)) as pool:
            # Overlap avoidance can reorder visits within one round only.
            return [[sorted(visits) for visits in rounds] for rounds in pool.map(serve, servers)]

    with paired_collector(names, enabled=False) as (servers, *_):
        baseline = replay(servers)
    with paired_collector(names) as (servers, fetch, *_):
        commands = replay(servers)
        require_paired_check(commands == baseline, 'default rotation visit commands changed')
        visits = [paired_opportunities(cmd for row in rounds for cmd in row) for rounds in commands]
        print('Default rotation (eligible lanes, pairs) by receiver:',
              [(sum(ch.values()), pairs) for ch, pairs in visits])
        assert all(ch for ch, _ in visits), visits
        for _ in range(100):
            stats = fetch('status')['paired_survey']
            if paired_complete(stats, visits):
                break
            time.sleep(.02)
        else:
            raise AssertionError(stats)
        # A full shared queue can skip every eligible lane of one receiver.
        assert any(r['by_listening_mhz'] for r in stats.values()), stats
        print('Default rotation skipped lanes:', sum(r['skipped'] for r in stats.values()))
        print('PASS: default Bluetooth visits match survey counters at all eight offsets')


def paired_worker_seconds(pid):
    """Linux schedstat reports CPU nanoseconds without time waiting on the queue."""
    for task in Path(f'/proc/{pid}/task').glob('*'):
        try:
            if (task / 'comm').read_text().strip() == 'paired-survey':
                ns = int((task / 'schedstat').read_text().split()[0])
                return ns / 1e9 if ns else None
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            # Transient threads may exit, and some systems restrict procfs.
            continue
    return None


def serve_full_scan(server, count, frames, *, paced=False):
    server.settimeout(8)
    phase_sweep(server)
    extra = []
    with server.accept()[0] as s:
        serve_dedicated(s, SURVEY_MHZ[0], populated=True, paced=paced)
        # A batch connection ends at the round boundary. A final single
        # visit may leave unread block padding and cause a TCP reset.
        covered = {*FIXED_MHZ, SURVEY_MHZ[0]}
        while True:
            try:
                opcode = s.recv(1)
            except ConnectionResetError:
                assert extra and extra[-1][0] == 0xe1
                break
            if not opcode:
                break
            cmd = opcode + exact(s, 4)
            op, mhz = struct.unpack('>BI', cmd)
            assert op in (0xe1, 0xe9)
            extra.append((op, mhz))
            assert len(extra) <= 76, 'Exceeded configured Bluetooth window count'
            paired = op == 0xe9
            covered.update((mhz-4, mhz+4) if paired else (mhz,))
            data = phase_buffer(100, paired, paced=paced)
            if paired:
                # Inject only on the rotating channel. A strong synthetic
                # signal can also be decoded on the opposite lane.
                for offset, frame in frames.items():
                    if mhz + offset in SURVEY_MHZ:
                        payload = frame * count
                        data[12500:12500+len(payload)] = payload
            s.sendall((b'AT-PAIR1' if paired else b'AT-PHS4!') + cmd[1:] + data)
    band = set(range(2402, 2481))
    assert covered == band, covered ^ band
    return extra


def child_cpu_seconds():
    # Linux CI needs finer resolution than the clock ticks from os.times().
    import resource
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def paired_survey_load(enabled, frames, *, measure=False, paced=False):
    """Replay one full round on four radios, optionally delaying packet responses."""
    names = ['A', 'B', 'C', 'D']
    lane_cpu = worst_skip_fraction = None
    before = child_cpu_seconds() if measure else None
    with paired_collector(names, enabled=enabled, full_scan=True) as (servers, fetch, pid, path):
        with ThreadPoolExecutor(len(names)) as pool:
            # Each receiver runs one full round with peer overlap avoidance.
            jobs = [pool.submit(serve_full_scan, server, i, frames, paced=paced)
                    for i, server in enumerate(servers, 1)]
            commands = [sorted(job.result()) for job in jobs]
        # Both lanes share one 100 ms dwell. Each fixed centre and the
        # rotating survey centre get their own 500 ms dwell.
        dedicated_ms = (len(FIXED_MHZ) + 1) * 500
        expected = {str(i): dedicated_ms + 100 * len(row) for i, row in enumerate(commands)}
        visits = [paired_opportunities(row) for row in commands]
        # The first full round leaves twelve rotating centres per receiver
        # after the dedicated survey visit at 2405 MHz.
        assert all(sum(ch.values()) == 12 for ch, _ in visits), visits
        for _ in range(100):
            report = fetch('talkers?minutes=5')
            stats = fetch('status')['paired_survey']
            if report['sampled'] == expected and (not enabled or paired_complete(stats, visits)):
                break
            time.sleep(.02)
        else:
            raise AssertionError((expected, report['sampled'], visits, stats))
        assert [r['phase_pairs'] for r in report['radios']] == [pairs for _, pairs in visits]
        assert not any(r['pair_fallbacks'] for r in report['radios'])
        if enabled:
            assert [stats[str(i)]['name'] for i in range(len(names))] == names
            skipped = sum(r['skipped'] for r in stats.values())
            processed = sum(sum(ch.values()) for ch, _ in visits) - skipped
            if paced:
                require_paired_check(skipped == 0, f'paced replay skipped {skipped} of {processed + skipped} lanes')
            # The unpaced burst can fill the queue. Require at least its
            # initial four slots and account for every other eligible lane.
            require_paired_check(processed >= 4, f'only {processed} lanes processed, expected at least 4')
            for i in range(len(names)):
                r = stats[str(i)]
                assert 'schedule_warning' not in r
                for c in r['by_listening_mhz'].values():
                    assert c == dict(windows=1, frames=i+1, us=608*(i+1),
                                     inverted_frames=0, inverted_us=0), stats
            if measure:
                worker_cpu = paired_worker_seconds(pid)
                require_paired_check(worker_cpu is not None, 'missing Linux schedstat worker CPU sample')
                lane_cpu = worker_cpu / processed
                worst_skip_fraction = max(stats[str(i)]['skipped'] / sum(ch.values())
                                          for i, (ch, _) in enumerate(visits))
            label = 'Paced replay' if paced else 'Paired survey'
            print(f'{label} processed {processed} lanes and skipped {skipped}')
        else:
            assert stats is None
        # All listen windows are committed together with their airtime.
        # Combine hour buckets so straddling an hour cannot change the result.
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
            airtime = db.execute("""
                SELECT band, ch, role, id, meta, sum(ms), sum(frames), sum(us)
                FROM airtime GROUP BY band, ch, role, id, meta
                ORDER BY band, ch, role, id, meta
            """).fetchall()
        # The same sender also appears on supplemental lanes. Only the four
        # dedicated observations on channel 11 may enter SQLite or Talkers.
        zigbee = [(ch, sender, ms, n, us) for band, ch, _, sender, _, ms, n, us in airtime
                  if band == 'zigbee' and (sender or ch == 11)]
        assert zigbee == [(11, '', 500 * len(names), 0, 0),
                          (11, 'ABCD/1234', 0, len(names), 608 * len(names))], zigbee
        assert any(row[0] == 'ble' and row[3] and row[6] > 0 for row in airtime), airtime
    cpu = child_cpu_seconds() - before if measure else None
    senders = sorted(report['senders'], key=lambda row: row['id'])
    assert [row['id'] for row in senders] == ['06:05:04:03:02:01', 'ABCD/1234'], senders
    for row in senders:
        assert row['count'] == row['windows'] == len(names), row
        row.pop('last')  # Wall-clock timestamps differ between processes.
    assert senders[1]['channel'] == 11 and senders[1]['ms'] == 500 * len(names)
    return (commands, report['bluetooth'], report['coverage'], senders, airtime), cpu, lane_cpu, worst_skip_fraction


def compare_paired_surveys():
    with tempfile.TemporaryDirectory() as directory:
        build_phase_pair(directory)
        frames = {offset: paired_survey_samples(directory, offset, 1) for offset in (-4, 4)}
    check_solo_order(lambda server: serve_full_scan(server, 1, frames), full_scan=True)
    budget = os.getenv('TEST_MAX_PAIRED_US')
    if budget is None:
        # Run the complete parity check once on any host. Repeated timing
        # checks need a budget calibrated for the Linux runner.
        baseline, *_ = paired_survey_load(False, frames)
        enabled, *_ = paired_survey_load(True, frames)
        require_paired_check(enabled == baseline, 'ordinary recordings or visit commands changed')
    else:
        baseline = check_paired_cpu(frames, int(budget))
    # Keep the dwell-paced check separate from the burst CPU measurements.
    paced, *_ = paired_survey_load(True, frames, paced=True)
    require_paired_check(paced == baseline, 'paced replay changed ordinary recordings or visit commands')
    print('PASS: four receivers preserve visits, Bluetooth records, coverage, senders and SQLite airtime')


def check_paired_cpu(frames, max_us):
    # Alternate order to reduce warm-up bias. Only flag large regressions on
    # shared runners, where a single round is too noisy to measure small costs.
    times = {False: [], True: []}
    lane_times = []
    skip_fractions = []
    skip_limit = 0.25
    baseline = None
    for trial in range(5):
        for enabled in ((False, True) if trial % 2 == 0 else (True, False)):
            result, cpu, lane_cpu, worst_skip = paired_survey_load(enabled, frames, measure=True)
            if baseline is None:
                baseline = result
            require_paired_check(result == baseline, 'ordinary recordings or visit commands changed')
            times[enabled].append(cpu)
            if enabled:
                lane_times.append(lane_cpu)
                skip_fractions.append(worst_skip)
        print(f'Paired survey trial {trial + 1}: collector CPU seconds off {times[False][-1]:.3f}, '
              f'on {times[True][-1]:.3f}, worker CPU {lane_times[-1] * 1e6:.1f} us per processed lane, '
              f'worst receiver skip rate {skip_fractions[-1]:.1%}')
        if trial + 1 not in (3, 5):
            continue
        off, on = (statistics.median(times[mode]) for mode in (False, True))
        worker_us = statistics.median(lane_times) * 1e6
        # Allow an isolated overload. In most runs each receiver must
        # process more than three quarters of its eligible lanes.
        median_skip = statistics.median(skip_fractions)
        failures = []
        if median_skip >= skip_limit:
            failures.append(f'worst receiver skip rate must be below {skip_limit:.0%}')
        if on > 1.15 * off:
            failures.append('collector CPU increase exceeded 15%')
        if worker_us > max_us:
            failures.append(f'worker CPU exceeded {max_us} us per processed lane')
        if not failures:
            break
        if trial + 1 == 3:
            # Keep the first three pairs. Extra samples can resolve a noisy
            # median but never discard a mismatch or a missing CI reading.
            print(f'Extending CPU comparison to five pairs: {median_skip=}, {off=}, {on=}, {worker_us=}, {max_us=}')
    print(f'Four receivers, median collector CPU seconds, off {off:.3f}, on {on:.3f}, '
          f'median worst receiver skip rate {median_skip:.1%}')
    print(f'Linux schedstat worker samples: {len(lane_times)}/{len(times[True])}')
    lanes = sum(sum(paired_opportunities(row)[0].values()) for row in baseline[0])
    print(f'Median paired worker CPU per processed lane {worker_us:.1f} us (limit {max_us} us), '
          f'projected cost for {lanes} lanes {lanes * worker_us / 1000:.2f} ms')
    if failures:
        for reason in failures:
            print(f'Paired survey check failed — {reason}')
        raise AssertionError((failures, times, lane_times, skip_fractions))

    return baseline


def paired_survey_samples(directory, offset_mhz, alignment, noise=0, polarity=1):
    # Half-sine O-QPSK as continuous phase, 8 samples per chip at 16 MHz.
    # Inverted Q reverses the carrier offset for the known MAC/FCS vector.
    data = bytearray(144 * 256 * 4)
    rng = random.Random(8 * offset_mhz + alignment)
    n, phase, previous = 2048 + alignment, 0, 0
    for w in zigbee_symbols():
        for k in range(32):
            chip = (w >> (31-k)) & 1
            direction = 1 - 2 * (chip ^ previous ^ (k & 1))
            previous = chip
            for _ in range(8):
                phase += polarity * direction * math.tau / 32
                a = phase - math.tau * n * offset_mhz / 16
                i, q = 80*math.cos(a), 80*math.sin(a)
                if noise:
                    i += rng.gauss(0, noise)
                    q += rng.gauss(0, noise)
                struct.pack_into('=I', data, 4*n, (round(i) & 1023) | ((round(q) & 1023) << 10))
                n += 1
    return subprocess.check_output([Path(directory) / 'phase_pair'], input=data)


def build_phase_pair(directory):
    binary = Path(directory) / 'phase_pair'
    subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-fsanitize=undefined',
                    '-fno-sanitize-recover=all', '-I', ROOT / 'firmware/main/poe',
                    ROOT / 'firmware/tests/phase_pair.c', '-o', binary], check=True)
    return binary


def paired_samples(directory):
    # Feed the real firmware filter two overlapping carriers, LE channel 0
    # and Classic GIAC, centred 4 MHz either side of 2408 MHz. Inverted Q.
    binary = build_phase_pair(directory)
    le = [(b >> k) & 1 for b in bytes.fromhex('aad6be898e47bebbc21e35495b80f09f938094655ea9')
          for k in range(8)]
    br = [0, 1, 0, 1] + [(0x4e7a2cce331a3ae2 >> k) & 1 for k in range(64)]
    phase = [0, 0]
    data = bytearray(144 * 256 * 4)
    for n in range(3200):
        i = q = 0
        for lane, (bits, start, deviation) in enumerate(((le, 64, 250000), (br, 512, 160000))):
            j = (n - start) // 16
            if 0 <= j < len(bits):
                phase[lane] -= math.tau * deviation * (2 * bits[j] - 1) / 16000000
                a = phase[lane] + (1 - 2 * lane) * math.tau * n / 4
                i += 60 * math.cos(a)
                q += 60 * math.sin(a)
        struct.pack_into('=I', data, 4*n, (round(i) & 1023) | ((round(q) & 1023) << 10))
    return subprocess.check_output([binary], input=data)


def check_paired_senders(report):
    assert report['bluetooth']['2404']['advertising'] == 1
    assert report['bluetooth']['2412']['classic'] == 1
    assert report['radios'][0]['passive_fhs'] == 1
    ble, = (row for row in report['senders'] if row['meta'] == 'AB')
    assert ble['id'] == '06:05:04:03:02:01' and ble['count'] == 1
    classic, = (row for row in report['senders'] if row.get('band') == 'classic')
    assert classic['id'] == '02:12:34:56:78:9A' and classic['count'] == 1


def survey_replay(directory, noise):
    def samples(offset, signs=(1,)):
        return b''.join(paired_survey_samples(directory, offset, n, noise, sign)
                        for sign in signs for n in range(8))

    # Fixtures are keyed by pair centre. Expected (frames, inverted) counts
    # are keyed by listening MHz. Reverse modulation on both on-channel lanes.
    fixtures = {2411: samples(4, (1, -1)), 2414: samples(-4, (1, -1))}
    expected = {2415: (16, 8), 2410: (16, 8)}
    if not noise:
        # Fixed 2425 MHz, 5 MHz from either lane. Fixed 2475 MHz, 10 MHz
        # above 2465. Only five of the eight alignments decode at 10 MHz.
        fixtures.update({2424: samples(1), 2426: samples(-1), 2469: samples(6)})
        expected.update({2420: (8, 8), 2430: (8, 8), 2465: (5, 0)})
        # At 16 Msamples/s, offsets of ±11 MHz from the pair centre (15
        # from the lane) alias to ∓5 MHz. There is no analog front end here.
        fixtures[2439] = samples(11)
        fixtures[2456] = samples(-11)
        assert fixtures[2439] == samples(-5) and fixtures[2456] == samples(5)
        expected.update({2435: (8, 8), 2460: (8, 8)})
    return fixtures, expected


def phase_sessions(fallback, failed_singles=0, across_pairs=False, fixed_failure=None, survey=False, noise=0):
    with tempfile.TemporaryDirectory() as directory, listen() as server:
        with listen() as sock:
            port = sock.getsockname()[1]
        server.settimeout(5)
        fixture = paired_samples(directory) if not fallback else b''
        survey_fixtures = {}
        if survey and not fallback:
            survey_fixtures, expected = survey_replay(directory, noise)
        if not fallback:
            # One damaged GIAC recovered by the board across a block boundary.
            program = Path(directory) / 'classic'
            subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror',
                            '-I', ROOT / 'firmware/main/poe', ROOT / 'firmware/tests/classic.c',
                            '-o', program], check=True)
            remote = subprocess.check_output([program, '--fixture'])
            assert len(remote) == 76320
        config = Path(directory) / 'phase.toml'
        txt = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        windows = 4 if fallback and failed_singles < 2 else 76
        if survey and fallback:
            windows = 9  # End with the 2407/2415 pair, eligible on channel 13.
        failed_pair = 2411 if survey else 2407
        config.write_text(txt.replace('8787', str(port)) + f"""
[[receiver]]
name = "Receiver A"
address = "127.0.0.1:{server.getsockname()[1]}"
phase_batch = true
phase_pairs = true
[talkers]
channels = [15,25]
{'paired_survey = true' if survey else ''}
{'survey_receivers = ["Receiver A"]' if survey else ''}
zigbee_dwell_ms = 500
bluetooth_windows = {windows}
""")

        def connect():
            s, _ = server.accept()
            s.settimeout(4)
            s.sendall(b'RTL0' + bytes(8))
            return s

        seen = set()

        def talkers(minutes):
            with urlopen(f'http://127.0.0.1:{port}/api/talkers?minutes={minutes}', timeout=2) as reply:
                return json.load(reply)

        def visit(s, expected=None, ms=100):
            cmd = exact(s, 5)
            opcode, mhz = struct.unpack('>BI', cmd)
            assert opcode in (0xe1, 0xe9)
            if expected:
                assert (opcode, mhz) == (0xe1, expected)
            paired = opcode == 0xe9
            for f in ([mhz-4, mhz+4] if paired else [mhz]):
                # The spare lane at 2467 revisits the Classic-only 2459.
                assert f not in seen or (not fallback and paired and f == 2459)
                seen.add(f)
            data = phase_buffer(ms, paired)
            if paired and mhz == 2407 and not fallback:
                data[:] = remote
            if paired and mhz == 2408:
                data[12500:12500+len(fixture)] = fixture
            if paired and mhz in survey_fixtures:
                survey_fixture = survey_fixtures[mhz]
                data[12500:12500+len(survey_fixture)] = survey_fixture
            # One queued block after the old partial block, fragmented marker.
            s.sendall(bytes(1440) + (b'AT-PAIR1' if paired else b'AT-PHS4!'))
            s.sendall(cmd[1:] + data)

        fixed = (2402, 2425, 2426, 2475, 2480)

        def extras(s):
            for _ in range(38):
                visit(s)

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            phase_sweep(server)
            with connect() as s:
                for f in fixed:
                    if f == fixed_failure:
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, f)
                        break
                    visit(s, f, 500)
                if survey:
                    visit(s, 2405, 500)
                if survey and not fallback:
                    while not expected.keys() <= seen:
                        visit(s)
                    keys = set(map(str, expected))
                    for _ in range(100):
                        with urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as reply:
                            status = json.load(reply)
                            assert status['paired_survey_error'] is None
                            stats = status['paired_survey']['0']
                        report = talkers(5)
                        if (stats['by_listening_mhz'].keys() >= keys
                                and report['bluetooth'].keys() >= keys):
                            break
                        time.sleep(.02)
                    assert stats['name'] == 'Receiver A'
                    assert stats['unmatched_pairs'] > 0 and stats['skipped'] == 0
                    for mhz, (frames, inverted) in expected.items():
                        sample = stats['by_listening_mhz'][str(mhz)]
                        assert sample == dict(windows=1, frames=frames, us=608*frames,
                                              inverted_frames=inverted, inverted_us=608*inverted), (mhz, sample)
                        assert report['bluetooth'][str(mhz)]['ms'] == 100
                        assert str(mhz) not in report['coverage']
                    assert report['coverage']['2405'] == 500
                    check_paired_senders(report)
                    assert not any(row['id'] == 'ABCD/1234' for row in report['senders'])
                    path = Path(directory) / 'airtrace.sqlite3'
                    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
                        # Only dedicated visits, including channel 26 shared with BLE 39.
                        rows = db.execute("""
                            SELECT ch, sum(ms), sum(frames), sum(us) FROM airtime
                            WHERE band='zigbee' GROUP BY ch ORDER BY ch
                        """).fetchall()
                        assert rows == [(ch, 500, 0, 0) for ch in (11, 15, 25, 26)], rows
                    print(f"PASS: paired survey counts stay separate from dedicated coverage and airtime (noise SD {noise})")
                    return
                if fallback:
                    if survey:
                        # Three unmatched pairs and one single precede channel 13.
                        for _ in range(4):
                            visit(s)
                    # Incomplete reused pair, then unsupported on a fresh connection.
                    assert exact(s, 5) == struct.pack('>BI', 0xe9, failed_pair)
                    s.sendall(b'AT-PAIR1' + struct.pack('>I', failed_pair) + bytes(20000))
                elif not fixed_failure:
                    extras(s)
                    assert seen == set(range(2402, 2481))
            if fixed_failure:
                # Fail the fresh retry too. Remaining fixed visits and all 74
                # extra centres must still run, even after an early fault.
                with connect() as s:
                    assert exact(s, 5) == struct.pack('>BI', 0xe1, fixed_failure)
                    before = talkers(1440)
                    assert before['radios'][0]['tuning'] == fixed_failure
                with connect() as s:
                    for f in fixed[fixed.index(fixed_failure)+1:]:
                        visit(s, f, 500)
                    extras(s)
                assert seen == set(range(2402, 2481)) - {fixed_failure}
            if fallback:
                with connect() as s:
                    assert exact(s, 5) == struct.pack('>BI', 0xe9, failed_pair)
                    s.sendall(bytes(32*1440 + 12))
                if across_pairs:
                    with connect() as s:
                        visit(s, 2403)
                        # The first attempt on the reused connection is retried.
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, 2411)
                failures = (2411, 2404) if across_pairs else (2403, 2411)
                for f in failures[:failed_singles]:
                    with connect() as s:
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, f)
                if failed_singles == 2:
                    # The cutoff bounds downtime. A full plan must then resume
                    # beyond the failed pair instead of retrying it forever.
                    phase_sweep(server)
                    seen.clear()
                    with connect() as s:
                        for f in (2402, 2425, 2426, 2475, 2480):
                            visit(s, f, 500)
                        if not across_pairs:
                            visit(s, 2404)
                        visit(s, 2412)
                    print(f"PASS: next full round resumes after failures at {failures}")
                    return
                singles = (2407, 2415) if survey else (2403, 2411, 2404, 2412)
                with connect() as s:
                    for f in singles[failed_singles:]:
                        visit(s, f)
            expected_error = f'{fixed_failure} MHz' if fixed_failure else '2403 MHz' if failed_singles else ''
            for _ in range(100):
                report = talkers(5)
                error = report['radios'][0]['error'] or ''
                if len(report['bluetooth']) == len(seen) and expected_error in error:
                    break
                time.sleep(.02)
            assert set(map(int, report['bluetooth'])) == seen
            if survey and fallback:
                with urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as reply:
                    status = json.load(reply)
                    assert status['paired_survey_error'] is None
                    stats = status['paired_survey']['0']
                assert stats['by_listening_mhz'] == {} and stats['skipped'] == 0, stats
                radio = report['radios'][0]
                assert stats['unmatched_pairs'] == radio['phase_pairs'] == 3
                assert radio['pair_fallbacks'] == radio['phase_retries'] == 1
                assert report['sampled'] == {'0': 3600}
                assert report['bluetooth']['2415']['ms'] == 100 and '2415' not in report['coverage']
                print('PASS: failed eligible pair, retry and single fallbacks leave survey counters unchanged')
                return
            assert report['sampled'] == {'0': 2900 - 100 * failed_singles if fallback else 6300 - 500 * bool(fixed_failure)}
            assert report['ble_ms'] == (1700 if fallback else 5200 - 500 * (fixed_failure == 2480))
            r = report['radios'][0]
            assert r['phase_reused'] == (7 - failed_singles if fallback else 42 - 2 * bool(fixed_failure))
            assert expected_error in error, r
            assert r['phase_pairs'] == (0 if fallback else 37)
            assert r['pair_fallbacks'] == int(fallback)
            assert r['phase_retries'] == int(fallback or bool(fixed_failure))
            if fixed_failure:
                # Only the 24-hour phase summary is cached, never radio state.
                day = talkers(1440)
                assert day['bluetooth'] == before['bluetooth'] != report['bluetooth']
                assert day['radios'][0]['phase_pairs'] == 37
                assert day['radios'][0]['error'] == r['error']
            if not fallback:
                check_paired_senders(report)
                assert report['bluetooth']['2459']['ms'] == 200
            if fixed_failure == 2425:
                # Two consecutive faults stop just the fixed group. Its next
                # round must start with the first untried centre.
                phase_sweep(server)
                seen.clear()
                with connect() as s:
                    visit(s, 2402, 500)
                    assert exact(s, 5) == struct.pack('>BI', 0xe1, 2425)
                for f in (2425, 2426):
                    with connect() as s:
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, f)
                with connect() as s:
                    extras(s)
                phase_sweep(server)
                with connect() as s:
                    visit(s, 2475, 500)
                    visit(s, 2480, 500)
            print(f"PASS: phase connection reuse, paired capture, fallback={fallback}, failed_singles={failed_singles}, fixed_failure={fixed_failure}")
        finally:
            p.terminate()
            p.wait(5)


def interleaved_sweep(all_channels):
    with tempfile.TemporaryDirectory() as directory, listen() as a, listen() as b:
        with listen() as sock:
            port = sock.getsockname()[1]
        url = f'http://127.0.0.1:{port}/api/'
        config = Path(directory) / 'test.toml'
        txt = (ROOT / "airtrace.example.toml").read_text().replace('8787', str(port))
        for i, server in enumerate((a, b)):
            server.settimeout(5)
            txt = txt.replace(f'127.0.0.1:{1234+i}', f'127.0.0.1:{server.getsockname()[1]}')
        for field in ("[talkers]", "[wifi]", "channels =", "rounds =", "zigbee_dwell_ms =", "networks ="):
            txt = txt.replace("# " + field, field)
        if all_channels:
            txt = txt.replace("channels = [15, 25]", "").replace("zigbee_dwell_ms = 500", "")
            txt = txt.replace("# bluetooth_windows = 76", "bluetooth_windows = 76")
        channels = list(range(11, 27)) if all_channels else [15, 25]
        frequencies = {2402, 2426, 2480} | {2405 + 5 * (ch - 11) for ch in channels}
        config.write_text(txt)

        def connect(server):
            s, _ = server.accept()
            s.settimeout(3)
            s.sendall(b'RTL0' + bytes(8))
            return s

        def spectrum(server, start, end):
            with connect(server) as s:
                assert exact(s, 5) == struct.pack('>BI', 2, 250000)
                for step in range(start, end):
                    assert exact(s, 5) == struct.pack('>BI', 1, 2400100000 + step * 200000)
                    s.sendall(bytes([128]) * (10000 + 8192))
                assert not s.recv(1)

        def fetch(endpoint):
            with urlopen(url + endpoint, timeout=2) as response:
                return json.load(response)

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            for server in (a, b):
                spectrum(server, 0, 209)
            # Both locations visit the same frequencies, including BLE 39
            # exactly once whether or not Zigbee 26 is enabled.
            assert fetch('status')['zigbee_channels'] == channels
            for mhz in sorted(frequencies):
                for server in (a, b):
                    with connect(server) as s:
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, mhz)
                        s.sendall(b'AT-PHS4!' + struct.pack('>I', mhz) + bytes(10000 + 250000))
            # Exercise both the staggered default and a complete rotation.
            visits = 79 - len(frequencies) if all_channels else 4
            sampled = set(frequencies)
            for index, server in enumerate((a, b)):
                rotation = [2402 + (j + 37 * index) % 79 for j in range(79)]
                extras = [f for f in rotation if f not in frequencies][:visits]
                sampled.update(extras)
                for mhz in extras:
                    with connect(server) as s:
                        assert exact(s, 5) == struct.pack('>BI', 0xe1, mhz)
                        data = bytearray(50000)
                        if mhz == 2403:
                            # Classic inquiry response on a non-LE frequency.
                            fhs = bytes.fromhex('2aaea331e3cca2e7543ff0ff387efcc0686b0457fbecf7b91ff70f2b7d20dab2b157019b8a5ec964b646d1d65f29')
                            for j in range(366):
                                bit = fhs[j // 8] & (1 << (j % 8))
                                data[j // 2] |= (15 if bit else 0) << (4 if j % 2 == 0 else 0)
                            # Unrelated partial capture with a repeated Classic header.
                            # It must count as candidate link activity only.
                            code = bytes.fromhex('d546d51903235104abff011cc701fc87')
                            for j in range(126):
                                bit = code[j // 8] & (1 << (j % 8))
                                data[500 + j // 2] |= (15 if bit else 0) << (4 if j % 2 == 0 else 0)
                        if mhz == 2404:
                            # LE 2M secondary advertising, channel 0, local name AB.
                            for j, byte in enumerate(bytes.fromhex('d6be898e47bebbc21e35495b80f09f938094655ea9')):
                                for k in range(8):
                                    data[j*2 + k//4] |= (3 if byte & (1 << k) else 0) << (6 - 2*(k%4))
                        s.sendall(b'AT-PHS4!' + struct.pack('>I', mhz) + bytes(10000) + data)
            for ch in range(1, 14):
                for server in (a, b):
                    with connect(server) as s:
                        assert exact(s, 5) == struct.pack('>BI', 0xe2, ch)
                        if ch == 1 and server is a:
                            with urlopen(url + 'live', timeout=2) as stream:
                                live = next(json.loads(line[5:]) for line in stream if line.startswith(b'data:'))
                            assert all(not r['scanning'] for r in live['radios'])
                            assert live['radios'][0]['tuning'] == 2412
                            assert [len(row) for row in live['bins']] == [836, 836]
                            classic = [r for r in live['senders'] if r.get('band') == 'classic']
                            assert len(classic) == 1 and classic[0]['id'] == '02:12:34:56:78:9A'
                            assert classic[0]['mhz'] == 2403
                            assert fetch('frames') == []
                        s.sendall(b'AT-WIFI1' + struct.pack('>HHHH', ch, 400, 0, 0))
            for server in (a, b):
                spectrum(server, 209, 418)
            # Both fixed and extra groups stop after two failed singles and
            # give the Wi-Fi listener its turn.
            for f in (2402, 2405, 2403, 2404) if all_channels else (2402, 2425, 2407, 2408):
                with connect(a) as s:
                    assert exact(s, 5) == struct.pack('>BI', 0xe1, f)
            with connect(a) as s:
                assert exact(s, 5) == struct.pack('>BI', 0xe2, 1)
                for _ in range(50):
                    frames = fetch('frames')
                    if len(frames) == 2:
                        break
                    time.sleep(.01)
                assert len(frames) == 2
                for i in (0, 1):
                    assert [len(f['rows'][i]['bins']) for f in frames if f['rows'][i]] == [1670]
                report = fetch('talkers?minutes=5')
                assert report['sampled'] == {rx: 500 * len(frequencies) + 100 * visits for rx in ('0', '1')}
                copies = 2 if all_channels else 1
                assert report['bluetooth']['2403']['classic'] == 2 * copies
                assert report['classic_links'][str(0x11448c)][0] == copies
                assert list(report['classic_known']) == ['02:12:34:56:78:9A']
                assert report['bluetooth']['2403']['ms'] == 100 * copies
                assert set(map(int, report['bluetooth'])) == sampled
                if all_channels:
                    assert len(sampled) == 79
                    assert sum(f % 2 == 0 for f in sampled) == 40
                assert set(map(int, report['coverage'])) == frequencies
                assert report['bluetooth']['2404']['advertising'] == copies
                assert len(report['senders']) == 2
                ble = next(r for r in report['senders'] if r['meta'] == 'AB')
                assert ble['ms'] == report['ble_ms']
                classic = next(r for r in report['senders'] if r.get('band') == 'classic')
                assert classic['id'] == '02:12:34:56:78:9A' and classic['count'] == copies
                assert classic['ms'] == sum(r['ms'] for r in report['bluetooth'].values())
                history = fetch('airtime?days=1')
                sender = next(r for r in history['senders'] if r['band'] == 'classic')
                assert sender['us'] == 366 * copies and sender['id'] == classic['id']
                assert report['channels'] == channels
                assert report['coverage']['2480'] == 1000
                assert report['channel26_ms'] == (1000 if all_channels else 0)
                assert report['wifi']['coverage'] == {str(ch): 800 for ch in range(1, 14)}
                assert report['radios'][0]['error'] and not report['radios'][1]['error']
            print(f"PASS: {len(channels)} Zigbee channels at both locations, partial progress and listener fault")
        finally:
            p.terminate()
            p.wait(5)


def hybrid_sweeps(whole=False, survey=False):
    with tempfile.TemporaryDirectory() as directory, listen() as server:
        with listen() as sock:
            port = sock.getsockname()[1]
        server.settimeout(5)
        config = Path(directory) / 'test.toml'
        txt = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        options = """
whole_sweeps = true
wifi_batch = true
[talkers]
bluetooth_windows = 0
channels = [15, 25, 26]
zigbee_dwell_ms = 500
rounds = 2
""" if whole else ""
        if survey:
            options += 'survey_receivers = ["B"]\n'
        config.write_text(txt.replace('8787', str(port)) + f"""
[[receiver]]
name = "B"
address = "127.0.0.1:{server.getsockname()[1]}"
wideband_sweeps = 1
{options}
[wifi]
rounds = 2
channels = {list(range(1,14)) if whole else [1]}
""")

        def connect(expected):
            s, _ = server.accept()
            s.settimeout(3)
            s.sendall(b'RTL0' + bytes(8))
            assert exact(s, 5) == expected
            return s

        def wifi(wideband):
            with connect(struct.pack('>BI', 0xe2, 1)) as s:
                with urlopen(f'http://127.0.0.1:{port}/api/live', timeout=2) as stream:
                    live = next(json.loads(line[5:]) for line in stream if line.startswith(b'data:'))
                assert live['radios'][0]['wideband'] is wideband
                assert not live['radios'][0]['scanning']
                assert 0 < len(live['bins'][0]) <= 1670
                s.sendall(b'AT-WIFI1' + struct.pack('>HHHH', 1, 400, 0, 0))

        extra = iter([2405, 2410, 2415, 2420, 2430, 2435, 2440, 2445])

        def packets(disconnect=None):
            for n in range(2):
                outage = survey and disconnect == 0 and n == 0
                last_group = (2480, next(extra)) if survey else (2480,)
                for freqs, channels in [((2402, 2425), range(1, 5)), ((2426, 2475), range(5, 9)),
                                        (last_group, range(9, 14))]:
                    for mhz in freqs:
                        with connect(struct.pack('>BI', 0xe1, mhz)) as s:
                            if outage and channels.start == 1:
                                continue
                            if survey and mhz == 2480 and last_group[1] in (2440, 2445):
                                # A repeated fixed-channel fault must not starve the survey.
                                continue
                            s.sendall(b'AT-PHS4!' + struct.pack('>I', mhz) + bytes(260000))
                    with connect(struct.pack('>BI', 0xe8, len(channels))) as s:
                        if outage and channels.start == 1:
                            with urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as reply:
                                assert not json.load(reply)['health'][0]['connected']
                        for j, ch in enumerate(channels):
                            if j == disconnect:
                                break
                            if j:
                                s.sendall(b'RTL0' + bytes(8))
                            assert exact(s, 5) == struct.pack('>BI', 0xe2, ch)
                            s.sendall(b'AT-WIFI1' + struct.pack('>HHHH', ch, 400, 0, 0))
                    if disconnect is not None:
                        for ch in channels[disconnect:]:
                            with connect(struct.pack('>BI', 0xe2, ch)) as s:
                                s.sendall(b'AT-WIFI1' + struct.pack('>HHHH', ch, 400, 0, 0))
                        disconnect = None

        def iq(fail=False):
            for start in ([0] if whole else [0, 209]):
                with connect(struct.pack('>BI', 2, 250000)) as s:
                    for i in range(start, 418 if whole else start+209):
                        assert exact(s, 5) == struct.pack('>BI', 1, 2400100000 + i*200000)
                        if fail and i == 27:
                            break
                        s.sendall(bytes([128]) * 18192)
                if whole:
                    packets()
                else:
                    wifi(False)

        def wideband():
            for i, centre in enumerate(range(2406, 2479, 9)):
                with connect(struct.pack('>BHH', 0xe7, 720, centre)) as s:
                    header = struct.pack('<8sIII720I', b'AT-FFT02', centre, 100000, 720,
                                         *(x*24000 for x in range(720)))
                    power = [1000] * 1024
                    if not whole and i == 0:
                        power[32] = 1000000  # A persistent peak visible only in wideband.
                    s.sendall(bytes(1440) + header + bytes(720) +
                              struct.pack('<1024f1024I', *power, *power) + bytes(2048))
                if not whole and i in (3, 8):
                    wifi(True)

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            if not whole:
                wideband()
                iq()
            wideband()
            if whole:
                packets(disconnect=1)
            iq()
            # A short report must not be saved. The next connection starts I/Q.
            with connect(struct.pack('>BHH', 0xe7, 720, 2406)) as s:
                s.sendall(b'AT-FFT02' + bytes(10))
            if whole:
                packets(disconnect=0)
                with urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as reply:
                    health = json.load(reply)['health'][0]
                assert health['connected'] and health['error'] and health['progress'] == 0
            iq(fail=whole)
            with connect(struct.pack('>BHH', 0xe7, 720, 2406)):
                with urlopen(f'http://127.0.0.1:{port}/api/frames', timeout=2) as reply:
                    frames = json.load(reply)
                if not whole:
                    assert frames[0]['events'] and not frames[2]['events']
                    frames = frames[2:]
                rows = [f['rows'][0] for f in frames]
                assert len(rows) == (2 if whole else 3)
                if whole:
                    assert rows[0]['bins'] == [-55]*1670
                assert rows[0]['wideband']['median_gap_us'] == 74.4
                assert 'bursts' not in rows[0]
                assert all('wideband' not in r and r['bursts'] == [] for r in rows[1:])
                if survey:
                    with urlopen(f'http://127.0.0.1:{port}/api/talkers?minutes=5', timeout=2) as reply:
                        report = json.load(reply)
                    assert report['channels'] == list(range(11, 27))
                    assert report['coverage']['2405'] == report['coverage']['2445'] == 500
                    assert report['coverage']['2425'] == 3500 and report['channel26_ms'] == 3000
                    assert '2480 MHz' in report['radios'][0]['error']
                    print('PASS: rotating Zigbee survey across whole sweeps and failures')
            print('PASS: whole sweeps, shared BLE/Zigbee, Wi-Fi batching, fallback and I/Q fault'
                  if whole else 'PASS: wideband, scheduled I/Q, invalid report fallback and recovery')
        finally:
            p.terminate()
            p.wait(5)


def managed_requests(legacy_timing=False):
    with tempfile.TemporaryDirectory() as directory, listen() as server, listen() as sock:
        port = sock.getsockname()[1]
        sock.close()
        server.settimeout(4)
        config = Path(directory) / 'stop.toml'
        txt = (ROOT / 'airtrace.example.toml').read_text().split('[[receiver]]')[0]
        config.write_text(txt.replace('8787', str(port)) + f"""
[[receiver]]
name = "B"
address = "127.0.0.1:{server.getsockname()[1]}"
wideband_sweeps = 1
whole_sweeps = true
wifi_batch = true
wifi_airtime = {str(legacy_timing).lower()}
[wifi]
channels = {[6] if legacy_timing else [1, 2, 3, 4, 5, 6]}
broadcast_names = true
roaming = true
""")

        def tracking(action):
            body = dict(action=action, session="1" * 32)
            if action == "start":
                body.update(clients=["02:00:00:00:00:02"], aps=["02:00:00:00:00:01"])
            req = Request(f'http://127.0.0.1:{port}/api/wifi/roaming', json.dumps(body).encode(),
                          headers={"Content-Type":"application/json","X-Airtrace-Roaming":"2"})
            with urlopen(req, timeout=2) as reply:
                return json.load(reply)["active"]

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            with server.accept()[0] as s:
                s.settimeout(3)
                assert exact(s, 5)[0] == 0xe7
                assert tracking("start")
            if legacy_timing:
                # v5 rejects the timing bit before consuming the managed
                # addresses. Closing with unread bytes normally resets TCP.
                with server.accept()[0] as s:
                    s.settimeout(2)
                    s.sendall(b'RTL0' + bytes(8))
                    assert exact(s, 5) == bytes.fromhex("e400010186")
                for _ in range(40):
                    with urlopen(f'http://127.0.0.1:{port}/api/talkers?minutes=5', timeout=2) as reply:
                        error = json.load(reply)['radios'][0]['wifi_error']
                    if error:
                        break
                    time.sleep(.05)
                assert error and 'firmware v6' in error, error
                print("PASS: legacy receiver rejects a managed timing request with a firmware hint")
                return
            with server.accept()[0] as s:
                s.settimeout(3)
                assert exact(s, 10) == bytes.fromhex("e800000002 e400010101")
                assert exact(s, 12) == bytes.fromhex("020000000002 020000000001")
                assert not tracking("stop")
            def reply(s, ch):
                assert exact(s, 5) == struct.pack('>BI', 0xe3, ch)
                s.sendall(b'RTL0' + bytes(8) + b'AT-WIFI2' + struct.pack('>HHHH', ch, 400, 0, 0))

            # Only the first channel of each group succeeds after the bad FFT.
            # After the failed I/Q attempt, all six windows succeed.
            for partial in (True, False):
                for ch in (1, 3, 5):
                    with server.accept()[0] as s:
                        s.settimeout(2)
                        if not (partial and ch == 1):
                            assert exact(s, 5) == bytes.fromhex("e800000002")
                        reply(s, ch)
                        if not partial:
                            reply(s, ch + 1)
                    if partial:
                        with server.accept()[0] as s:
                            s.settimeout(2)
                            assert exact(s, 5) == struct.pack('>BI', 0xe3, ch + 1)
                with server.accept()[0] as s:
                    s.settimeout(2)
                    if partial:
                        s.sendall(b'RTL0' + bytes(8))
                    assert exact(s, 5)[0] == (2 if partial else 0xe7)
                    with urlopen(f'http://127.0.0.1:{port}/api/status', timeout=2) as response:
                        health = json.load(response)['health'][0]
                    assert health['connected'] and health['error'] and health['last'] is None
            print('PASS: batch retry respects Stop tracking and partial packet success keeps receiver online')
        finally:
            p.terminate()
            p.wait(5)


def run():
    with tempfile.TemporaryDirectory() as directory:
        with listen() as sock:
            port = sock.getsockname()[1]
        url = f'http://127.0.0.1:{port}/api/'
        config = Path(directory) / 'test.toml'
        receivers = [listen(), listen(), listen()]
        plans = [set() for _ in receivers]
        txt = (ROOT / "airtrace.example.toml").read_text().replace('8787', str(port))
        if os.getenv("TEST_WIFI_AIRTIME"):
            txt = txt.replace('name = "Receiver A"', 'name = "Receiver A"\nwifi_airtime = true')
        txt = txt.replace('# description = "Living room"', 'description = "Living room"')
        txt = 'allowed_hosts = ["airtrace.example.invalid"]\n' + txt
        txt += '\n[[receiver]]\nname="Receiver C"\naddress="127.0.0.1:1236"\n'
        for i, s in enumerate(receivers):
            address = '127.0.0.1:' + str(s.getsockname()[1])
            txt = txt.replace(f'127.0.0.1:{1234+i}', address)
            threading.Thread(target=radio, args=(s, i, plans), daemon=True).start()
        txt = txt.replace('settle_ms = 20', 'settle_ms = 4').replace('dwell_ms = 16', 'dwell_ms = 8')
        if os.getenv('TEST_MQTT'):
            txt += '\n[mqtt]\nhost="127.0.0.1"\nport=18884\nid="test_airtrace"\nzigbee2mqtt="z2m"\nespresense="esp"\n'
        txt += '\n[talkers]\nbluetooth_windows=0\nchannels=[15,25]\n'
        txt += '\n[wifi]\nbroadcast_names=true\nroaming=true\nchannels=[1,6,11]\nreceivers=["Receiver A"]\n'
        discovery = bool(os.getenv("TEST_DISCOVERY"))
        if discovery:
            txt += 'discover_receivers=["Receiver A"]\n'
        config.write_text(txt)

        def fetch(api):
            with urlopen(url + api, timeout=4) as r:
                return json.load(r)

        def track(session="1", action="status", version="2", discover=None, client="02:00:00:00:00:02", ap="02:00:00:00:00:01", days=7):
            body = dict(session=session * 32, action=action)
            if action == "clients":
                body.update(ap=ap, days=days)
            if action in ("start", "set"):
                body.update(clients=[client] if client else [], aps=["02:00:00:00:00:01"] if client else [])
            if discover is not None:
                body["discover"]=discover
            if version=="1":
                del body["action"]
            request = Request(url + "wifi/roaming", json.dumps(body).encode(),
                              headers={"Content-Type":"application/json","X-Airtrace-Roaming":version})
            with urlopen(request, timeout=4) as r:
                return json.load(r)

        p = subprocess.Popen([APP, config], cwd=directory)
        try:
            for _ in range(180):
                time.sleep(.1)
                assert p.poll() is None
                try:
                    if len(fetch('frames')) >= 4 and fetch('status')['health'][2]['error']:
                        break
                except OSError:
                    pass
            try:
                track(action="set",version="1")
                raise AssertionError("Old lease converted to permanent tracking")
            except HTTPError as e:
                assert e.code in (400,422)
            with urlopen(Request(url + "status", headers={"Host": "airtrace.example.invalid:443"}), timeout=4) as response:
                assert response.status == 200
            for path in ("status", "live", "wifi/roaming"):
                request = Request(url + path, headers={"Host": "unlisted.example.invalid"},
                                  data=b"{}" if path == "wifi/roaming" else None)
                try:
                    with urlopen(request, timeout=4):
                        raise AssertionError("Unexpected Host accepted")
                except HTTPError as error:
                    assert error.code == 400
            assert not track()["active"]
            started = track(action="start")
            assert not started["discover"] and started["windows"] == 0
            if discovery:
                assert track(action="discovery", discover=True)["discover"]
                alternate = "02:00:00:00:00:04"
                changed = track(action="set", client=alternate)
                assert changed["discover"] and changed["clients"] == [alternate]
                assert track(action="set")["discover"]
            try:
                track(action="set", discover=True)
                raise AssertionError("Inventory update accepted discovery preference")
            except HTTPError as e:
                assert e.code in (400, 422)
            try:
                track("2")
                raise AssertionError("Concurrent registration accepted")
            except HTTPError as e:
                assert e.code == 409
            stalled = fetch('frames')
            assert fetch('status')['health'][2]['error']
            assert not any(f['rows'][2] for f in stalled)
            assert all(sum(f['rows'][i] is not None for f in stalled) >= 2 for i in (0,1))
            assert all(len(plans[i]) == 5 for i in (0,1))
            with urlopen(url+'live', timeout=4) as stream:
                assert stream.headers.get_content_type() == "text/event-stream"
                snapshots = []
                partial = False
                for line in stream:
                    if line.startswith(b"data:"):
                        s = json.loads(line[5:])
                        snapshots.append(s)
                        partial |= s["radios"][0]["scanning"] and 0 < len(s["bins"][0]) < 1670
                    # All four initial updates can fall between sweeps while
                    # the receiver is decoding packets. Allow up to four seconds.
                    if (len(snapshots) >= 4 and partial) or len(snapshots) >= 16:
                        break
                assert len({s["now"] for s in snapshots}) == len(snapshots) >= 4
                assert partial
                assert {h["wifi"] for h in snapshots[-1]["senders"] if "wifi" in h} == {"ap","client"}
                assert any(h["id"]=="06:05:04:03:02:01" for h in snapshots[-1]["senders"])
            with urlopen(url+'live?interval_ms=1000', timeout=4) as stream:
                times = (json.loads(line[5:])["now"] for line in stream if line.startswith(b"data:"))
                first = next(times)
                assert 750 < next(times) - first < 2000
            frames = fetch('frames')
            assert len(frames) >= 2
            assert all(sum(row is not None for row in f['rows']) == 1 for f in frames)
            assert all(a['t'] < b['t'] for a,b in zip(frames,frames[1:]))
            a, b = [next(f['rows'][i] for f in frames if f['rows'][i]) for i in (0,1)]
            assert len(a['bins']) == 1670
            assert a['bins'].index(max(a['bins'])) == 891
            assert abs(max(a['bins']) + 6) <= 1
            assert abs(max(b['bins']) + 15) <= 1
            assert any(e['peak'] == 891 for e in fetch('events'))
            for i in (0,1):
                mine = [f for f in frames if f['rows'][i]]
                assert mine[0]['events'] and not any(f['events'] for f in mine[1:])
            assert fetch(f'frames?before={frames[0]["t"]}') == frames[:1]
            assert fetch(f'frames?after={frames[0]["t"]}')[0] == frames[1]
            demo = fetch('status?demo=true')
            live = fetch('status')['receivers']
            assert live[0]['name'] == 'Receiver A' and live[0]['description'] == 'Living room'
            assert 'description' not in live[1]
            assert all('description' not in r for r in demo['receivers'])
            assert [r['name'] for r in demo['receivers']] == ['Demo A', 'Demo B']
            assert len(demo['health']) == 2 and all(not h['error'] for h in demo['health'])
            assert not demo['roaming'] and demo['mqtt'] == 'Disabled' and demo['days'] == 1
            assert not {r['address'] for r in demo['receivers']} & {r['address'] for r in fetch('status')['receivers']}
            simulated = fetch('frames?demo=true')
            assert len(simulated) == 120 and all(len(f['rows']) == 2 for f in simulated)
            assert fetch('frames')[0] == frames[0]
            report = fetch(f'activity?before={frames[0]["t"]}')
            assert report['times'] == [frames[0]['t']]
            assert sum(r['timed'] for r in report['coverage']) == 1
            assert any(s['kind'] == 'unknown' and s['peak'] == 891 for s in report['signals'])
            assert {s['kind'] for s in fetch('activity?demo=true')['signals']} == {'unknown', 'zigbee', 'ble'}
            assert len(fetch('devices?demo=true')['audio']['channels']) == 16
            assert fetch('devices')['audio'] is None
            radio_counts = fetch('talkers?minutes=5')
            assert not any(r['error'] for r in radio_counts['radios'])
            assert all(radio_counts['sampled'][str(i)] >= 7500 for i in (0,1))
            for _ in range(160):
                if fetch('talkers?minutes=5')['sampled'].get('2',0) >= 7500:
                    break
                time.sleep(.1)
            assert len(plans[2]) == 5 and any(f['rows'][2] for f in fetch('frames'))
            wifi = {r["wifi"]:r for r in radio_counts["senders"] if "wifi" in r}
            assert set(radio_counts["wifi"]["coverage"]) == {"1","6","11"}
            assert wifi["ap"]["ssid"]=="Test" and wifi["client"]["ssid"] is None
            assert wifi["ap"]["count"] == wifi["ap"]["windows"]*12
            assert wifi["client"]["retries"] == wifi["client"]["windows"]*2
            assert wifi["ap"]["ms"] == radio_counts["wifi"]["coverage"]["11"]
            assert radio_counts['coverage']['2475'] >= 3000
            assert radio_counts['senders'][0]['id'] == '06:05:04:03:02:01'
            assert radio_counts['senders'][0]['count'] >= 1
            assert len(fetch('talkers?minutes=60&demo=true')['senders']) == 5
            assert 'zigbee2mqtt_channel' in fetch('status')
            history = fetch('airtime?days=7')
            again = fetch('airtime?days=7')
            if history['now'] // 60000 == again['now'] // 60000:
                assert again == history
            # Switch modes on a warm cache, then populate it masked first.
            for days in (7, 1):
                masked = fetch(f'airtime?days={days}&mask_ssids=true')
                assert all('ssid' not in row for row in masked['senders'])
                assert [row['wifi'] for row in masked['senders'] if row.get('ssid_masked')] == ['ap']
                for sender in (row for row in masked['senders'] if row.get('wifi')):
                    request = Request(url + f'airtime?days={days}&mask_ssids=true',
                                      headers={"X-Airtrace-Reveal-AP": sender['id']})
                    with urlopen(request, timeout=4) as reply:
                        assert json.load(reply) == ('Test' if sender['wifi'] == 'ap' else None)
                assert all('ssid' not in row for row in fetch(f'airtime?days={days}&mask_ssids=true')['senders'])
                normal = fetch(f'airtime?days={days}')
                assert all('ssid_masked' not in row for row in normal['senders'])
                assert [row['ssid'] for row in normal['senders'] if 'ssid' in row] == ['Test']
            assert normal['size'] == 24
            adv = next(r for r in history['senders'] if r['band'] == 'ble')
            assert adv['us'] == adv['count'] * 128 > 0
            assert sum(pair[1] for pair in adv['series'].values()) == adv['us']
            stations = [r for r in history['senders'] if r['band'] == 'wifi']
            assert {r['wifi'] for r in stations} == {'client', 'ap'}
            assert {r['wifi']:r.get('ssid') for r in stations} == {'ap':'Test', 'client':None}
            if os.getenv("TEST_WIFI_AIRTIME"):
                for row in stations:
                    assert row['us'] == row['timed'] * 400 > 0
                    assert row['timed'] < row['count']
                    assert row['timed_ms'] == row['ms']
                    assert row['timed_channel'] == 11
            else:
                assert all(r['us'] is None and not r['timed'] for r in stations)
            assert '02:00:00:00:00:99' not in json.dumps(history)
            for days in [0, 15]:
                try:
                    fetch(f'airtime?days={days}')
                    raise AssertionError('Invalid history period accepted')
                except HTTPError as e:
                    assert e.code == 400
            matched = track()
            assert matched["names"]["0"][1] == "Test"
            assert matched["last"]["0"][1] == 0
            assert matched["discover"] == discovery
            try:
                track(session="2", action="clients")
                raise AssertionError("Another browser could read AP history")
            except HTTPError as e:
                assert e.code == 409
            for days in [0, 15]:
                try:
                    track(action="clients", days=days)
                    raise AssertionError("Invalid client period accepted")
                except HTTPError as e:
                    assert e.code == 400
            uplinks = track(action="clients")["clients"]
            assert list(uplinks) == ["02:00:00:00:00:02"], uplinks
            upload = next(iter(uplinks.values()))
            assert upload["count"] > 0 and upload["count"] % 8 == 0
            assert upload["timed"] == (upload["count"] * 6 // 8 if os.getenv("TEST_WIFI_AIRTIME") else 0)
            assert upload["us"] == upload["timed"] * 400
            assert sum(pair[0] for pair in upload["series"].values()) == upload["count"]
            assert sum(pair[1] for pair in upload["series"].values()) == upload["us"]
            def visitors():
                return track(action="clients",ap="02:00:00:00:00:99")["clients"]
            assert list(visitors()) == (["02:00:00:00:00:03"] if discovery else [])
            if discovery:
                assert matched["guests"]["02:00:00:00:00:03"]["ap"] == "02:00:00:00:00:99"
                assert "02:00:00:00:00:99" not in json.dumps([snapshots, radio_counts, matched["aps"]])
                assert "guests" not in radio_counts
            else:
                assert not matched["guests"]
            assert "ap_slot" not in json.dumps(radio_counts) + json.dumps(snapshots)
            if not os.getenv('TEST_MQTT'):
                # Close every API client and restart. The next cycle must be managed
                # even before the first status request reaches the new process.
                p.terminate()
                p.wait(5)
                if discovery:
                    # Suspend without deleting the record. Both settings must
                    # change together, as in the recovery steps in the guide.
                    suspended = txt.replace("\nroaming=true\n", "\nroaming=false\n")
                    config.write_text(suspended.replace('discover_receivers=["Receiver A"]', 'discover_receivers=[]'))
                    p = subprocess.Popen([APP, config], cwd=directory)
                    for _ in range(50):
                        assert p.poll() is None
                        try:
                            track()
                            raise AssertionError("Suspended tracking still accessible")
                        except HTTPError as e:
                            assert e.code == 404
                            break
                        except OSError:
                            time.sleep(.1)
                    else:
                        raise AssertionError("Suspended server did not start")
                    p.terminate()
                    p.wait(5)
                    config.write_text(txt)
                p = subprocess.Popen([APP, config], cwd=directory)
                time.sleep(8)
                after = track()
                assert after["active"] and after["discover"] == discovery
                assert track(action="clients")["clients"]["02:00:00:00:00:02"]["count"] >= upload["count"]
                assert after["windows"] > matched["windows"]
                assert after["last"]["0"][0] > matched["last"]["0"][0]
                assert after["last"]["0"][1] == 0 and after["names"]["0"][1]=="Test"
            if discovery:
                disabled=track(action="discovery",discover=False)
                assert not disabled["guests"] and not disabled["discover"]
                assert not visitors()
                assert track(action="clients")["clients"]
                assert not track(action="set")["discover"]
                assert disabled["last"]["0"][1]==0
                assert disabled["windows"] >= matched["windows"]
                assert disabled["clients"] == matched["clients"] and disabled["aps"] == matched["aps"]
            assert not track(action="stop")["active"]
            for stale_action in ("set", "discovery", "clients"):
                try:
                    track(action=stale_action, discover=False if stale_action == "discovery" else None)
                    raise AssertionError("Stale change restarted stopped tracking")
                except HTTPError as e:
                    assert e.code == 409
                assert not track()["active"]
            if discovery:
                assert fetch("status")["can_discover"]
                assert track(action="start", client=None)["aps"] == []
                assert track(action="discovery", discover=True)["discover"]
                for _ in range(120):
                    empty = track()
                    if empty["guests"]:
                        break
                    time.sleep(.1)
                assert not empty["clients"] and not empty["aps"] and not empty["last"]
                assert empty["guests"]["02:00:00:00:00:02"]["ap"] == "02:00:00:00:00:01"
                assert not track(action="stop")["active"]
            fresh=track("2","start")
            assert fresh["last"] == {} and not fresh["discover"]
            try:
                track("1", "stop")
                raise AssertionError("A stale stop ended a newer session")
            except HTTPError as e:
                assert e.code == 409
            assert track("2")["active"]
            assert not track("2", "stop")["active"]
            if not os.getenv('TEST_MQTT'):
                p.terminate()
                p.wait(5)
                p = subprocess.Popen([APP, config], cwd=directory)
                time.sleep(1)
                assert not track()["active"]
                print("PASS: unattended collection through restart, owner isolation and persistent stop")
            if os.getenv('TEST_MQTT'):
                time.sleep(3)
                assert fetch('status')['mqtt'] == 'Connected'
                if os.getenv('TEST_INVENTORY'):
                    assert fetch('status')['zigbee2mqtt_channel'] == 16
                    devices = fetch('devices')['devices']
                    assert devices[0]['name'] == 'desk lamp' and devices[0]['channel'] == 16
                    assert devices[1]['name'] == 'watch' and devices[1]['rssi'] == -56
                    assert not fetch('devices?demo=true')['devices']
            print("PASS: three independent receivers, stalled peer and recovery, 418 hops, tone frequency and level, event detection, playback, isolated demo")
        finally:
            p.terminate()
            p.wait(5)


if __name__ == '__main__':
    inactive_paired_survey()
    default_paired_survey()
    compare_paired_surveys()
    phase_sessions(False)
    phase_sessions(False, survey=True)
    phase_sessions(False, survey=True, noise=8)
    phase_sessions(False, fixed_failure=2480)
    phase_sessions(False, fixed_failure=2425)
    phase_sessions(True)
    phase_sessions(True, survey=True)
    phase_sessions(True, failed_singles=1)
    phase_sessions(True, failed_singles=2)
    phase_sessions(True, failed_singles=2, across_pairs=True)
    managed_requests()
    managed_requests(legacy_timing=True)
    hybrid_sweeps()
    hybrid_sweeps(True)
    hybrid_sweeps(True, survey=True)
    interleaved_sweep(all_channels=False)
    interleaved_sweep(all_channels=True)
    run()
