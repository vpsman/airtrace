"""Replay complete 3-wideband / 1-IQ cycles from a read-only Airtrace database."""
import argparse
from bisect import bisect_left
import json
from pathlib import Path
import sqlite3
import statistics
import time

# The live two-round profile, in wire order. Each tuple is (frequency or channel, ms).
PLAN = [(f, 500) for f in (2402, 2425, 2426, 2475, 2480)] + [(c, 400) for c in range(1, 14)]
# At ~58 ms/hop, the third wide sweep costs ~29 hops and each pause ~4.
# Charge a pause to groups 1 and 3, and the wide sweep to group 2.
GROUPS = (110, 85, 109, 114)
# Shorter I/Q blocks on rounds 1, 4 and 7 leave room for a full FFT sweep.
# Keep all four 250 ms pauses for a conservative comparison.
HOPS = (32, 65, 65, 32, 65, 65, 32, 62)
BEFORE = (2402, *range(1, 8), 2425, 2426)
AFTER = (2480, 2475, *range(8, 14))


def balanced(rounds, packet_ms, wide, iq, reconnect_ms):
    """Replay one periodic cycle, including the last-to-first revisit."""
    # Attribute start-to-start time to the preceding window. Divide leftover
    # edge overhead among the eight final Wi-Fi windows. Changes in mode-switch
    # costs are unknown until the order is tried on hardware.
    costs = []
    for group in rounds[:8]:
        costs.append({a[1]: b[0] - a[0] for a, b in zip(group, group[1:])})
    tail = (packet_ms - sum(sum(c.values()) for c in costs)) / 8
    visits = {ch: [] for ch, _ in PLAN}
    t = 0
    start_iq = None
    for i, (cost, hops) in enumerate(zip(costs, HOPS)):
        cost[13] = tail
        for ch in BEFORE:
            visits[ch].append(t)
            t += cost[ch]
        if i in (0, 3, 6):
            t += wide[i // 3] + 250
        if i == 0:
            start_iq = t
        if i not in (0, 4):  # two stream starts already included in measured I/Q
            t += reconnect_ms
        t += iq * hops / 418
        if i == 7:
            span = t - start_iq
            t += 250
        for ch in AFTER:
            visits[ch].append(t)
            t += cost[ch]

    def gaps(times):
        return [b - a for a, b in zip(times, times[1:] + [t + times[0]])]

    ble = sorted(stamp for ch in (2402, 2426, 2480) for stamp in visits[ch])
    return {
        'balanced': [gap for times in visits.values() for gap in gaps(times)],
        'ble_any': gaps(ble), 'balanced_span': [span],
    }


def replay(frames, windows, reconnect_ms):
    """Start just after an I/Q publication and end at the next, with one lookahead round."""
    if [bool(f[1]) for f in frames] != [False, True, True, True, False]:
        return
    n = len(PLAN)
    if len(windows) != 9 * n or [(ch, ms) for _, ch, ms in windows] != PLAN * 9:
        return
    rounds = [windows[i:i + n] for i in range(0, len(windows), n)]
    if any(not (t <= group[0][0] < t + 500)
           for (t, _, _), group in zip(frames, rounds[::2])):
        return

    def duration(group):
        return group[-1][0] + group[-1][2] - group[0][0]

    # Wideband reports exclude the intermediate listening round. Estimate the
    # average cost of reconnects and decoding beyond the recorded window edges.
    overhead = statistics.mean(elapsed - wide - duration(group)
                               for (_, wide, elapsed), group in zip(frames[1:4], rounds[1:6:2]))
    # The I/Q elapsed time includes its midpoint packet round, not the final one.
    iq = frames[-1][2] - duration(rounds[7]) - overhead
    if iq <= 0:
        return
    wide = frames[3][1]
    intervals = [[b[0] - a[0] for a, b in zip(before, after)]
                 for before, after in zip(rounds, rounds[1:])]
    # Keep the first two wide sweeps unchanged. Reassign only spectrum work
    # between rounds 4..8. The 250 ms pauses stay after rounds 4 and 6.
    # Estimate the 4/5 tuning split and per-hop time from measured totals.
    old = [wide * 4 / 9, wide * 5 / 9, iq / 2, iq / 2]
    new = [iq * hops / 418 for hops in GROUPS]
    new[1] += wide + reconnect_ms
    new[3] += reconnect_ms
    shifts = [0] * 4 + [b - a for a, b in zip(old, new)]
    gaps = [b[0] - a[0] for a, b in zip(frames, frames[1:])]
    projected = [g + sum(shifts[i:i + 2]) for g, i in zip(gaps, range(0, 8, 2))]
    widths = [f[1] for f in frames[1:4]]
    packet_ms = sum(gaps) - iq - sum(widths) - 4 * 250
    # An interrupted sweep can restart without leaving a partial frame.
    # Retain its observed gaps but never treat retry time as packet work.
    residual = packet_ms - sum(duration(r) + overhead for r in rounds[:8])
    observed = [value for group in intervals for value in group]
    if abs(residual) >= 1000:
        return {'observed': observed}
    return {
        'observed': observed, 'routine': observed,
        'serial': [2 * statistics.mean(widths) + iq + packet_ms / 8],
        **balanced(rounds, packet_ms, widths, iq, reconnect_ms),
        'replay': [value + delta for group, delta in zip(intervals, shifts) for value in group],
        'frames': gaps, 'new_frames': projected, 'iq': [iq], 'wide': widths,
        'iq_span': [frames[-1][2]],
        'new_iq_span': [frames[-1][2] + wide + 250 + duration(rounds[5]) +
                        duration(rounds[6]) + 2 * (overhead + reconnect_ms)],
    }


def report(db, since, reconnect_ms):
    # Extract timing only. Never emit identifiers, RF payloads or network names.
    frames = {}
    for stamp, data in db.execute('SELECT t,data FROM frames WHERE t>=? ORDER BY t', (since,)):
        for rx, row in enumerate(json.loads(data)['rows']):
            if row:
                frames.setdefault(rx, []).append((stamp, row.get('wideband', {}).get('spectrum_ms'),
                                                  row['elapsed']))
    windows = {}
    for table, key in [('listens', 'mhz'), ('wifi', 'ch')]:
        for data, in db.execute(f'SELECT data FROM {table} WHERE t>=?', (since,)):
            w = json.loads(data)
            windows.setdefault(w.get('rx'), []).append((w['at'], w[key], w['ms']))
    for rx, rows in frames.items():
        packets = sorted(windows.get(rx, []))
        result = []
        for i in range(len(rows) - 4):
            if rows[i][1]:
                continue
            group = rows[i:i + 5]
            start = bisect_left(packets, (group[0][0],))
            end = bisect_left(packets, (group[-1][0],))
            visits = packets[start:end + len(PLAN)]
            cycle = replay(group, visits, reconnect_ms)
            if cycle:
                result.append(cycle)
        clean = sum('routine' in r for r in result)
        print(f'Receiver {rx}, {len(result)} complete cycles, {clean} within timing tolerance')
        for key in dict.fromkeys(k for r in result for k in r):
            values = [v / 1000 for r in result for v in r.get(key, [])]
            print(f'  {key:14s} mean {statistics.mean(values):6.3f} s   max {max(values):6.3f} s')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--minutes', type=int, default=15)
    parser.add_argument('--reconnect-ms', type=int, default=50,
                        help='assumed cost of each additional I/Q connection')
    args = parser.parse_args()
    if args.minutes <= 0 or args.reconnect_ms < 0:
        parser.error('Expected positive minutes and a non-negative connection cost')
    with sqlite3.connect(args.database.resolve().as_uri() + '?mode=ro', uri=True) as db:
        db.execute('BEGIN')
        report(db, int(time.time() * 1000) - args.minutes * 60000, args.reconnect_ms)
