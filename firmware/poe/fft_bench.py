"""Receive-only AT-FFT02 bench client. Never contacts a device without --host."""
import argparse
import json
from pathlib import Path
import socket
import struct
import time

import numpy as np

CENTRES = tuple(range(2406, 2479, 9))
N = 1024
STEP = 40 / N  # MHz
SHOT_US = N / 40
HEADER = struct.Struct('<8sIII720I720B')
SIZE = HEADER.size + 10 * N
SCALE = 32768**2 * 0.375  # Q15, FFT divided by N, periodic Hann power


def read(stream, count):
    data = stream.read(count)
    if len(data) != count:
        raise ValueError('Truncated receiver response')
    return data


def response(stream, marker, length):
    if read(stream, 12)[:4] != b'RTL0':
        raise ValueError('Invalid greeting')
    for _ in range(33):
        head = read(stream, len(marker))
        if head == marker:
            return head + read(stream, length - len(marker))
        read(stream, 1440 - len(marker))  # complete queued I/Q blocks only
    raise ValueError('No acknowledgement at an I/Q boundary. Check bench firmware.')


def decode(data, mhz, shots):
    if len(data) != SIZE:
        raise ValueError('Wrong report length')
    magic, centre, elapsed, count, *meta = HEADER.unpack_from(data)
    starts = np.array(meta[:shots]) / 240
    if (magic != b'AT-FFT02' or centre != mhz or shots not in (240, 720) or count != shots
            or np.any(np.diff(starts) < SHOT_US - 1e-6) or starts[-1] + SHOT_US > elapsed):
        raise ValueError('Wrong tuning, incomplete transforms or invalid capture times')
    mean = np.frombuffer(data, '<f4', N, HEADER.size).astype(float)
    peak = np.frombuffer(data, '<u4', N, HEADER.size + 4*N)
    index = np.frombuffer(data, '<u2', N, HEADER.size + 8*N)
    if (not np.isfinite(mean).all() or np.any(mean < 0) or np.any(index >= count)
            or np.any(peak > 2**31) or np.any(mean > peak * 1.0001)):
        raise ValueError('Invalid FFT statistics')
    return dict(mhz=mhz, elapsed_us=elapsed, start_us=starts.tolist(), gain=meta[720:720+shots],
                mean=mean / SCALE, peak=peak / SCALE, index=index)


def rebin(reports, edge=9.5, dc=0.25):
    """Integrate linear power by fractional FFT cell overlap, never across a notch."""
    left = 2400 + np.arange(1670) * 0.05
    centres = np.array([r['mhz'] for r in reports])
    offset = left[:, None] + 0.025 - centres
    # Leave room for the entire output bin and half an input cell at both edges.
    valid = (abs(offset) >= dc + 0.025 + STEP/2) & (abs(offset) <= edge - 0.025 - STEP/2)
    if not valid.any(axis=1).all():
        raise ValueError(f'{sum(~valid.any(axis=1))} uncovered output bins')
    x = (left[:, None] - centres) / STEP
    first = np.floor(x + 0.5).astype(int)
    powers = np.zeros_like(x)
    mean = np.stack([r['mean'] for r in reports])
    for i in range(3):  # a 50 kHz interval intersects at most three 39.0625 kHz cells
        k = first + i
        overlap = np.maximum(0, np.minimum(x + 0.05/STEP, k + 0.5) - np.maximum(x, k - 0.5))
        powers += overlap * mean[np.arange(len(reports)), k % N]
    # Prefer the nearest unmasked centre. Keep other views for calibration.
    preferred = np.argmin(np.where(valid, abs(offset), np.inf), axis=1)
    return powers[np.arange(len(left)), preferred], np.where(valid, powers, np.nan)


def request(host, mhz, shots):
    with socket.create_connection((host, 1234), timeout=3) as sock:
        sock.sendall(struct.pack('>BHH', 0xe7, shots, mhz))
        with sock.makefile('rb') as stream:
            return decode(response(stream, b'AT-FFT02', SIZE), mhz, shots)


def listen(host):
    for mhz in (2402, 2425, 2426, 2475, 2480):
        with socket.create_connection((host, 1234), timeout=3) as sock:
            sock.sendall(struct.pack('>BI', 0xe1, mhz))
            with sock.makefile('rb') as stream:
                marker = b'AT-PHS4!' + struct.pack('>I', mhz)
                response(stream, marker, len(marker))
                read(stream, 10000 + 500 * 500)  # settling, then 500 ms
    for channel in range(1, 14):
        with socket.create_connection((host, 1234), timeout=3) as sock, sock.makefile('rb') as stream:
            sock.sendall(struct.pack('>BI', 0xe2, channel))
            header = response(stream, b'AT-WIFI1', 16)
            ch, ms, count, _ = struct.unpack('>HHHH', header[8:])
            if ch != channel or ms != 400 or count > 80:
                raise ValueError('Invalid Wi-Fi report')
            read(stream, 16*count)


def narrow(host, hops):
    # Same tune order, settling discard and rounded sample count as radio::sweep.
    rows = []
    with socket.create_connection((host, 1234), timeout=3) as sock, sock.makefile('rb') as stream:
        if read(stream, 12)[:4] != b'RTL0':
            raise ValueError('Invalid greeting')
        sock.sendall(struct.pack('>BI', 2, 250000))
        for hop in hops:
            sock.sendall(struct.pack('>BI', 1, 2400100000 + hop * 200000))
            read(stream, 10000)
            rows.append(read(stream, 8192))
    # Keep only energy, never persist raw samples.
    data = np.frombuffer(b''.join(rows), 'u1').reshape(len(rows), 8, 512, 2).astype(float) - 128
    iq = (data[..., 0] + 1j * data[..., 1]) / 128
    bins = np.fft.fft(iq * np.hanning(513)[:-1], axis=-1) / 512
    power = np.mean(abs(bins)**2, axis=1) / 0.375
    k = np.fft.fftfreq(512) * 512
    good = (abs(k) >= 3) & (abs(k) <= 204)
    return np.stack([power[:, good & ((k+204.8)//102.4 == i)].mean(axis=1)*102.4
                     for i in range(4)], axis=1).ravel()


def run(host, cycle, baseline, shots):
    parts, listen_s, sweep_s = [], [], []
    begin = time.monotonic()
    for half in range(2):
        start = time.monotonic()
        if baseline:
            parts.append(narrow(host, range(209*half, 209*(half+1))))
        else:
            parts.extend(request(host, m, shots) for m in (CENTRES[:5] if half == 0 else CENTRES[5:]))
        sweep_s.append(time.monotonic() - start)
        if cycle:
            start = time.monotonic()
            listen(host)
            listen_s.append(time.monotonic() - start)
    if cycle:
        time.sleep(0.25)
    total = time.monotonic() - begin
    result = dict(mode='narrow' if baseline else 'wide', spectrum_s=sum(sweep_s),
                  halves_s=sweep_s, listening_s=listen_s, cycle_s=total if cycle else None)
    if baseline:
        bins = np.concatenate(parts)[:1670]
    else:
        bins, views = rebin(parts)
        starts = np.array([r['start_us'] for r in parts])
        gaps = np.diff(starts) - SHOT_US
        span = starts[:, -1] - starts[:, 0] + SHOT_US
        # A pulse entirely within a gap cannot be detected. Condition on the
        # pulse lying inside this tuning's snapshot train, excluding retunes.
        missed = np.maximum(gaps - 128, 0).sum(axis=1) / (span - 128)
        multi = np.isfinite(views).sum(axis=1) > 1
        result.update(analysed_ms=len(parts)*shots*SHOT_US/1000,
                      shots=shots, median_gap_us=float(np.median(gaps)),
                      max_gap_us=float(gaps.max()), in_train_miss_128us=float(missed.mean()),
                      overlap_bins=int(multi.sum()))
        result['reports'] = [{k: v.tolist() if isinstance(v, np.ndarray) else v
                              for k, v in r.items()} for r in parts]
    result['power'] = bins.tolist()
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', required=True, help='idle wideband receiver')
    parser.add_argument('--shots', type=int, choices=(240, 720), default=720)
    parser.add_argument('--cycle', action='store_true', help='include both packet rounds and 250 ms pause')
    parser.add_argument('--narrow', action='store_true', help='measure the original I/Q path instead')
    parser.add_argument('--output', type=Path, required=True, help='new JSON file for linear power and timing')
    args = parser.parse_args()
    if args.output.exists():
        parser.error('choose a new output file')
    result = run(args.host, args.cycle, args.narrow, args.shots)
    with args.output.open('x') as out:
        json.dump(result, out, allow_nan=False)
    print({k: v for k, v in result.items() if k not in ('reports', 'power')})
