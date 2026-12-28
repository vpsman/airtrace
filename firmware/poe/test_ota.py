"""Host checks against the built artifacts and the OTA client's fail-closed paths."""
import hashlib
import io
import socket
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

import ota


BUILD = ota.ROOT / "build-poe"
APP = BUILD / "sdr_poe.bin"
MERGED = BUILD / "first-flash.bin"
OLD = {"slot": "ota_0", "pending": False, "elf": "ab" * 32, "nonce": "01" * 32}
NEW = dict(OLD, slot="ota_1", pending=True, elf="cd" * 32, nonce="02" * 32)


class UpdateTests(unittest.TestCase):
    def test_forwarded_ports(self):
        target = ota.Target("127.0.0.1", 18080, 11234)
        with patch.object(ota.http.client, "HTTPConnection") as http:
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"board":"sdr_poe","slot":"ota_0"}'
            self.assertEqual(ota.status(target)["slot"], "ota_0")
            http.assert_called_once_with("127.0.0.1", 18080, timeout=4)
        with patch.object(socket, "create_connection") as connect:
            connect.return_value.__enter__.return_value.recv.return_value = (
                b"RTL0" + bytes(8) + bytes(range(256)) * 32)
            ota.probe(target)
            connect.assert_called_once_with(("127.0.0.1", 11234), timeout=4)

    def test_automatic_wifi_report(self):
        header = b"RTL0" + bytes(8) + b"AT-WIFI5" + struct.pack(">HHHH", 6, 400, 2, 0)
        client = struct.pack(">6sBBHHHH", bytes.fromhex("020000000001"), 2, 6, 3, 0, 0, 100)
        ap = bytes.fromhex("020000000002")
        beacon = struct.pack(">6sBBHHHH", ap, 1, 4, 0, 1, 0, 200) + b"Test"
        with patch.object(socket, "create_connection") as conn:
            sock = conn.return_value.__enter__.return_value
            sock.makefile.return_value = io.BytesIO(header + client + ap + beacon)
            self.assertEqual(ota.wifi_probe("unit", 6, 5), 4)
            sock.sendall.assert_called_once_with(bytes([0xe6, 0, 0, 0, 6]))
            sock.makefile.return_value = io.BytesIO(header + client + ap[:5])
            with self.assertRaises(ValueError):
                ota.wifi_probe("unit", 6, 5)

    def test_wifi_timing_probe(self):
        header = b"RTL0" + bytes(8) + b"AT-WIFI5" + struct.pack(">HHHH", 0x86, 400, 1, 0)
        client = struct.pack(">6sBBHHHH", bytes.fromhex("020000000001"), 2, 6, 3, 0, 0, 100)
        ap = bytes.fromhex("020000000002")
        with patch.object(socket, "create_connection") as conn:
            sock = conn.return_value.__enter__.return_value
            def probe(tail):
                sock.makefile.return_value = io.BytesIO(header + client + tail)
                return ota.wifi_probe("unit", 6, 6)
            self.assertEqual(probe(struct.pack(">HI", 2, 712) + ap), 2)
            sock.sendall.assert_called_once_with(bytes([0xe6, 0, 0, 0, 0x86]))
            self.assertEqual(probe(bytes(6) + ap), 0)
            for tail in [bytes(5), struct.pack(">HI", 4, 500) + ap, struct.pack(">HI", 0, 5) + ap]:
                with self.assertRaises(ValueError):
                    probe(tail)

    def test_merged_layout(self):
        image, elf = ota.read_image(APP)
        self.assertEqual(elf, hashlib.sha256((BUILD / "sdr_poe.elf").read_bytes()).hexdigest())
        merged = MERGED.read_bytes()
        self.assertEqual(merged[0x10000:], image)
        self.assertEqual(merged[0x9000:0x10000], b"\xff" * 0x7000)
        self.assertEqual(merged[0x8000:0x8c00], (BUILD / "partition_table/partition-table.bin").read_bytes())
        with self.assertRaises(ValueError):
            ota.read_image(MERGED)

    def test_bad_signature(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "corrupt.bin"
            data = bytearray(APP.read_bytes())
            data[0x4000] ^= 1
            bad.write_bytes(data)
            with self.assertRaises(subprocess.CalledProcessError):
                ota.read_image(bad)

    def test_challenge_binding(self):
        digest = hashlib.sha256(APP.read_bytes()).digest()
        body = ota.envelope(b"U", OLD, digest)
        self.assertEqual(len(body), 416)
        self.assertEqual(body[:32], digest)
        with tempfile.TemporaryDirectory() as tmp:
            public = Path(tmp) / "public.pem"
            sig = Path(tmp) / "sig"
            sig.write_bytes(body[32:])
            subprocess.run(["openssl", "pkey", "-in", ota.KEY, "-pubout", "-out", public], check=True)
            for action, state, expected in [(b"U", OLD, True), (b"C", OLD, False), (b"U", NEW, False)]:
                result = subprocess.run(["openssl", "dgst", "-sha256", "-verify", public,
                                         "-signature", sig], capture_output=True,
                                        input=b"SDR-POE1" + action + bytes.fromhex(state["nonce"]) + digest)
                self.assertEqual(result.returncode == 0, expected)

    def test_wrong_boot_never_confirmed(self):
        for state in [OLD, dict(NEW, elf=OLD["elf"]), dict(NEW, pending=False), dict(NEW, slot="ota_0")]:
            with patch.object(ota, "status", return_value=state), patch.object(ota, "request") as post:
                with self.assertRaises(ValueError):
                    ota.check_trial("unit", OLD, NEW["elf"])
                post.assert_not_called()

    def test_failed_radio_never_confirmed(self):
        for data in [b"", b"RTL0" + bytes(8200), b"RTL0" + b"\x01\x02\x03" * 1024]:
            rx, tx = socket.socketpair()
            tx.sendall(data)
            tx.shutdown(socket.SHUT_WR)
            with tx, patch.object(ota, "status", return_value=NEW), patch.object(ota, "request") as post, \
                    patch.object(socket, "create_connection", return_value=rx):
                with self.assertRaises((OSError, ValueError)):
                    ota.check_trial("unit", OLD, NEW["elf"])
                post.assert_not_called()

    def test_continuous_rate_and_faults(self):
        live = dict(NEW, bank_error=0, streaming=True, overflows=0, errors=0)
        # 20 reads per two simulated seconds at 250k complex int8 samples/s.
        for length, change in [(50000, {}), (40000, {}), (50000, {"bank_error": 2}),
                               (50000, {"overflows": 1}), (50000, {"streaming": False})]:
            now = [0.0]

            def receive(n):
                if n == 8204:
                    return b"RTL0" + bytes(8) + bytes(range(256)) * 32
                now[0] += 0.1
                return bytes(length)

            with patch.object(socket, "create_connection") as conn, \
                    patch.object(ota.time, "monotonic", side_effect=lambda: now[0]), \
                    patch.object(ota, "status", side_effect=[live, dict(live, **change)]), \
                    patch.object(ota, "request") as post:
                conn.return_value.__enter__.return_value.recv.side_effect = receive
                if length == 50000 and not change:
                    self.assertEqual(ota.check_trial("unit", OLD, NEW["elf"], False), live)
                else:
                    with self.assertRaises(ValueError):
                        ota.check_trial("unit", OLD, NEW["elf"])
                post.assert_not_called()

    def test_healthy_trial(self):
        for confirm in (True, False):
            rx, tx = socket.socketpair()
            with tx, patch.object(ota, "status", side_effect=[NEW, dict(NEW, pending=False)]), \
                    patch.object(ota, "request", return_value=b"confirmed") as post, \
                    patch.object(socket, "create_connection", return_value=rx):
                tx.sendall(b"RTL0" + bytes(8) + bytes(range(256)) * 32)
                state = ota.check_trial("unit", OLD, NEW["elf"], confirm)
                self.assertEqual(state["pending"], not confirm)
                self.assertEqual(post.call_count, int(confirm))


if __name__ == "__main__":
    unittest.main()
