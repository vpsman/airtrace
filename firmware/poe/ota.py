"""Upload a signed sdr_poe image and confirm only a responsive trial boot."""
import argparse
import hashlib
import http.client
import json
from pathlib import Path
import socket
import struct
import subprocess
import time
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
KEY = ROOT / "keys/update.pem"


class Target(NamedTuple):
    host: str
    http_port: int = 80
    rtl_port: int = 1234


def request(host, route, body=None):
    target = Target(host) if isinstance(host, str) else host
    conn = http.client.HTTPConnection(target.host, target.http_port, timeout=4 if body is None else 95)
    try:
        conn.request("GET" if body is None else "POST", route, body)
        response = conn.getresponse()
        data = response.read(1024)
        if response.status != 200:
            raise ValueError(f"{route} rejected ({response.status}) {data!r}")
        return data
    finally:
        conn.close()


def status(host):
    state = json.loads(request(host, "/status"))
    if state["board"] != "sdr_poe" or state["slot"] not in ("ota_0", "ota_1"):
        raise ValueError("Unexpected device or OTA layout")
    return state


def envelope(action, state, digest):
    nonce = bytes.fromhex(state["nonce"])
    if len(nonce) != 32 or len(digest) != 32 or action not in (b"U", b"C"):
        raise ValueError("Invalid update challenge")
    signature = subprocess.check_output(
        ["openssl", "dgst", "-sha256", "-sign", str(KEY)],
        input=b"SDR-POE1" + action + nonce + digest)
    if len(signature) != 384:
        raise ValueError("Expected a 3072-bit signing key")
    return digest + signature


def read_image(path):
    data = path.read_bytes()
    if (not 4096 <= len(data) <= 4 * 1024**2 or data[0] != 0xe9 or
            data[12:14] != b"\x09\0" or data[32:36] != b"\x32\x54\xcd\xab" or
            data[80:112].rstrip(b"\0") != b"sdr_poe"):
        raise ValueError("Expected the ESP32-S3 sdr_poe OTA app, never the merged image")
    der = subprocess.check_output(["openssl", "rsa", "-in", str(KEY), "-RSAPublicKey_out",
                                   "-outform", "DER"], stderr=subprocess.DEVNULL)
    if der not in data:
        raise ValueError("Image would change the management key")
    subprocess.run(["espsecure", "verify-signature", "--version", "2", "--keyfile",
                    str(KEY), str(path)], check=True)
    return data, data[176:208].hex()


def probe(host, rate=250000, seconds=0):
    target = Target(host) if isinstance(host, str) else host
    with socket.create_connection((target.host, target.rtl_port), timeout=4) as sock:
        sock.sendall(struct.pack(">BIBI", 1, 2412000000, 2, rate))
        buf = bytearray()
        deadline = time.monotonic() + 5
        while len(buf) < 8204 and time.monotonic() < deadline:
            chunk = sock.recv(8204 - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
        if len(buf) != 8204 or buf[:4] != b"RTL0" or len(set(buf[12:])) < 3:
            raise ValueError("Missing or flat rtl_tcp samples")
        if not seconds:
            return
        start = time.monotonic()
        total = 0
        while time.monotonic() - start < seconds:
            data = sock.recv(65536)
            if not data:
                raise ValueError("Stream closed during measurement")
            total += len(data)
        measured = total / (2 * (time.monotonic() - start))
        # Query while streaming to verify HTTP can run concurrently with RF.
        live = status(host)
        if not live["streaming"] or live["bank_error"]:
            raise ValueError(f"Capture failed during measurement: {live}")
        if abs(measured - rate) > rate * 0.05:
            raise ValueError(f"Expected {rate} S/s, measured {measured:.0f} S/s")
        return measured, live


def phase_probe(host, mhz=2426, seconds=3):
    target = Target(host) if isinstance(host, str) else host
    marker = b"AT-PHS4!" + struct.pack(">I", mhz)
    with socket.create_connection((target.host, target.rtl_port), timeout=4) as sock:
        sock.sendall(struct.pack(">BI", 0xe1, mhz))
        buf = bytearray()
        while marker not in buf:
            block = sock.recv(8192)
            if not block or len(buf) > 65536:
                raise ValueError("No phase stream acknowledgement")
            buf.extend(block)
        if not buf.startswith(b"RTL0"):
            raise ValueError("Invalid header")
        total = 0
        start = time.monotonic()
        while time.monotonic() - start < seconds:
            block = sock.recv(32768)
            if not block:
                raise ValueError("Phase stream closed")
            total += len(block)
        rate = 8 * total / (time.monotonic() - start)
        live = status(host)
        if (abs(rate - 4000000) > 200000 or not live["streaming"] or
                live["bank_error"] or len(set(block)) < 3):
            raise ValueError("Phase stream failed its live check")
        print(f"Phase probe {rate:.0f} decisions/s, peak {live['peak_cycles']} cycles", flush=True)


def wifi_probe(host, channel, version=1):
    target = Target(host) if isinstance(host, str) else host
    with socket.create_connection((target.host, target.rtl_port), timeout=4) as sock:
        if version in (5, 6):
            sock.sendall(struct.pack(">BI", 0xe6, channel | (0x80 if version == 6 else 0)))
        elif version in (3, 4):
            # Fictional inventory. The check must not expose any real links.
            sock.sendall(struct.pack(">BHBB", 0xe5 if version == 4 else 0xe4, 1, 1, channel) +
                         bytes.fromhex("020000000001020000000002"))
        else:
            sock.sendall(struct.pack(">BI", 0xe3 if version == 2 else 0xe2, channel))
        with sock.makefile("rb") as stream:
            if stream.read(12)[:4] != b"RTL0":
                raise ValueError("Missing Wi-Fi greeting")
            for _ in range(33):
                marker = stream.read(8)
                if marker == f"AT-WIFI{min(version, 5)}".encode():
                    break
                if len(stream.read(1432)) != 1432:
                    raise ValueError("Missing Wi-Fi counters")
            else:
                raise ValueError("Unsupported Wi-Fi firmware")
            header = stream.read(8)
            if len(header) != 8:
                raise ValueError("Short Wi-Fi report")
            ch, ms, n, dropped = struct.unpack(">HHHH", header)
            if ch != (channel | (0x80 if version == 6 else 0)) or ms != 400 or n > 80:
                raise ValueError("Invalid Wi-Fi report")
            total = named = timed = 0
            for _ in range(n):
                row = stream.read(16)
                if len(row) != 16 or row[6] not in (1, 2):
                    raise ValueError("Invalid Wi-Fi row")
                data, beacons, retries, last = struct.unpack(">HHHH", row[8:])
                if not data + beacons or retries > data + beacons or last >= ms:
                    raise ValueError("Invalid Wi-Fi counts")
                if version == 6:
                    timing = stream.read(6)
                    if len(timing) != 6:
                        raise ValueError("Short Wi-Fi timing")
                    frames, us = struct.unpack(">HI", timing)
                    if frames > data + beacons or not frames <= us <= min(500000, frames * 33000):
                        raise ValueError("Invalid Wi-Fi timing")
                    timed += frames
                if version >= 5 and row[6] == 2 and row[7]:
                    if row[7] != 6 or len(stream.read(6)) != 6:
                        raise ValueError("Invalid Wi-Fi link metadata")
                elif row[7]:
                    if version < 2 or row[6] != 1 or not beacons:
                        raise ValueError("Unexpected network metadata")
                    if row[7] != 255:
                        if row[7] > 32 or len(stream.read(row[7])) != row[7]:
                            raise ValueError("Invalid advertised name")
                        named += 1
                total += data + beacons
            suffix = f", {timed} timed" if version == 6 else ""
            print(f"Wi-Fi channel {channel}: {total} frames in {ms} ms, {dropped} dropped, {named} named{suffix}", flush=True)
            return timed if version == 6 else total


def check_trial(host, old, elf, confirm=True):
    state = status(host)
    if state["slot"] == old["slot"] or state["elf"] != elf or not state["pending"]:
        raise ValueError("Expected image is not running in the alternate trial slot")
    if "bank_error" in state:
        _, live = probe(host, seconds=2)
        if (live["elf"] != elf or live["nonce"] != state["nonce"] or
                live["overflows"] or live["errors"] or not live["pending"]):
            raise ValueError("Trial changed or reported capture faults")
    else:
        probe(host)  # compatibility with the earlier batch image
    if state.get("phase_msps") == 4:
        phase_probe(host)
        _, live = probe(host, seconds=2)
        if live["errors"] or live["overflows"] or live["nonce"] != state["nonce"]:
            raise ValueError("Unstable phase trial")
    version = state.get("wifi_counts")
    if version is not None:
        if version not in (1, 2, 3, 4, 5, 6):
            raise ValueError("Unsupported Wi-Fi counter version")
        if version >= 6:
            wifi_probe(host, 1, 5)
        if version >= 5:
            wifi_probe(host, 1, 4)
        if version >= 4:
            wifi_probe(host, 1, 3)
        if version >= 3:
            wifi_probe(host, 1, 2)
        if version >= 2:
            wifi_probe(host, 1)  # Verify compatibility with older Airtrace.
        if not sum(wifi_probe(host, ch, version) for ch in range(1, 14)):
            raise ValueError("No timed Wi-Fi frames during trial" if version == 6 else "No Wi-Fi frames during trial")
        _, live = probe(host, seconds=2)
        if live["errors"] or live["overflows"] or live["nonce"] != state["nonce"]:
            raise ValueError("Unstable return from Wi-Fi")
    if not confirm:
        return state
    body = envelope(b"C", state, bytes.fromhex(elf))
    if request(host, "/confirm", body) != b"confirmed":
        raise ValueError("No confirmation acknowledgement")
    final = status(host)
    if final["slot"] != state["slot"] or final["elf"] != elf or final["pending"]:
        raise ValueError("Could not verify confirmation")
    return final


def update(host, path, rollback_test):
    image, elf = read_image(path)
    old = status(host)
    if old["pending"]:
        raise ValueError("Previous update still on trial")
    body = envelope(b"U", old, hashlib.sha256(image).digest()) + image
    if request(host, "/update", body) != b"rebooting":
        raise ValueError("Upload was not acknowledged")
    print("Waiting for trial boot and rtl_tcp samples", flush=True)
    deadline = time.monotonic() + 85
    while True:
        time.sleep(2)
        try:
            result = check_trial(host, old, elf, not rollback_test)
            break
        except (OSError, http.client.HTTPException, ValueError) as error:
            if time.monotonic() >= deadline:
                raise RuntimeError("Trial unverified. Check /status after the rollback deadline.") from error
    if not rollback_test:
        return result
    print("Withholding confirmation to exercise rollback", flush=True)
    deadline = time.monotonic() + 165
    while time.monotonic() < deadline:
        time.sleep(3)
        try:
            state = status(host)
            if state["slot"] == old["slot"] and state["elf"] == old["elf"] and not state["pending"]:
                probe(host)
                return state
        except (OSError, http.client.HTTPException, ValueError):
            continue
    raise RuntimeError("Rollback not observed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Board's DHCP IPv4 address")
    parser.add_argument("image", nargs="?", type=Path, help="Signed app. Omit to check status only.")
    parser.add_argument("--rollback-test", action="store_true", help="Let trial expire and verify recovery")
    parser.add_argument("--http-port", type=int, default=80, help="HTTP port or local SSH forward")
    parser.add_argument("--rtl-port", type=int, default=1234, help="rtl_tcp port or local SSH forward")
    args = parser.parse_args()
    target = Target(args.host, args.http_port, args.rtl_port)
    print(json.dumps(update(target, args.image, args.rollback_test) if args.image else status(target),
                     indent=2))
