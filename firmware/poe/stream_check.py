"""Exercise rtl_tcp at every supported rate, checking HTTP and firmware telemetry."""
import argparse
import time
from ota import probe, status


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
    args = parser.parse_args()
    if args.seconds < 2:
        parser.error("Use at least two seconds per rate")
    measure(args.host, args.seconds)
