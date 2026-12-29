"""Exercise rtl_tcp at every supported rate, checking HTTP and firmware telemetry."""
import argparse
import socket
import struct
import time
from ota import probe, status


def measure_pair(host, seconds):
    initial = status(host)
    if initial.get("phase_pairs") != 1 or initial.get("streaming") is not False:
        raise RuntimeError("Expected an idle receiver with phase_pairs = 1")
    with socket.create_connection((host, 1234), timeout=4) as sock, sock.makefile("rb") as stream:
        if not stream.read(12).startswith(b"RTL0"):
            raise ValueError("Missing receiver greeting")

        def tune(opcode, mhz):
            sock.sendall(struct.pack(">BI", opcode, mhz))
            marker = (b"AT-PAIR1" if opcode == 0xe9 else b"AT-PHS4!") + struct.pack(">I", mhz)
            for _ in range(33):
                if stream.read(12) == marker:
                    return
                if len(stream.read(1428)) != 1428:
                    raise ValueError("Receiver closed during retune")
            raise ValueError(f"Missing marker at {mhz} MHz")

        def single(mhz):
            tune(0xe1, mhz)
            if len(stream.read(14400)) != 14400:
                raise ValueError("Incomplete single-frequency stream")

        single(2402)
        start = time.monotonic()
        visits = peak = 0
        while time.monotonic() - start < seconds:
            tune(0xe9, 2406 + visits % 71)
            # Read the whole window, including the tail drained on reuse.
            data = stream.read(53 * 1440)
            if len(data) != 53 * 1440 or max(data[8::10] + data[9::10]) > 30:
                raise ValueError("Incomplete or invalid paired visit")
            visits += 1
            if visits % 10 == 1:
                live = status(host)
                peak = max(peak, live["peak_cycles"])
                if (live["streaming"] or live["bank_error"] or not 0 < live["peak_cycles"] < 184320 or
                        any(live[k] != initial[k] for k in ("nonce", "errors", "overflows"))):
                    raise RuntimeError("Unstable paired capture")
        elapsed = time.monotonic() - start
        single(2426)
    if not visits or elapsed / visits >= 0.240:
        raise RuntimeError("Paired visits took longer than two single windows")
    print(f"Single → {visits} paired visits → single passed, "
          f"{1000*elapsed/visits:.1f} ms/visit, peak {peak} cycles per bank")


def measure(host, seconds):
    for rate in (250000, 125000, 62500):
        initial = status(host)
        if initial.get("streaming") is not False:
            raise RuntimeError("Expected idle continuous firmware. Disconnect other SDR clients.")
        try:
            measured, live = probe(host, rate, seconds)
        except Exception:
            print("Status after failure", status(host))
            raise
        if any(live[k] != initial[k] for k in ("nonce", "errors", "overflows")):
            raise RuntimeError(f"Board restarted or reported a capture fault: {live}")
        print(f"{rate} S/s target, {measured:.0f} S/s received, "
              f"peak {live['peak_cycles']} cycles per bank, HTTP responsive")
        time.sleep(0.25)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--seconds", type=int, default=60, help="Measurement duration per rate")
    parser.add_argument("--phase-pairs", action="store_true",
                        help="Check paired throughput and retuning over one connection")
    args = parser.parse_args()
    if args.seconds < 2:
        parser.error("Use at least two seconds per rate")
    if args.phase_pairs:
        measure_pair(args.host, args.seconds)
    else:
        measure(args.host, args.seconds)
