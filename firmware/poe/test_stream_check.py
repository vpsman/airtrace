import io
import struct
import unittest
from unittest.mock import patch

import stream_check


class PairedStream(unittest.TestCase):
    def test_same_socket_and_bank_health(self):
        def marker(pair, mhz):
            return bytes(1440) + (b"AT-PAIR1" if pair else b"AT-PHS4!") + struct.pack(">I", mhz)

        initial = dict(phase_pairs=1, streaming=False, nonce="boot", errors=0, overflows=0)
        data = (b"RTL0" + bytes(8) + marker(False, 2402) + bytes(14400)
                + b''.join(marker(True, mhz) + bytes(53 * 1440) for mhz in range(2406, 2416))
                + marker(False, 2426) + bytes(14400))
        for peak in (165000, 184320):
            live = dict(initial, streaming=False, bank_error=0, peak_cycles=peak)
            with patch.object(stream_check, "status", side_effect=[initial, live]), \
                    patch.object(stream_check.socket, "create_connection") as conn, \
                    patch.object(stream_check.time, "monotonic",
                                 side_effect=[0] + [0]*10 + [2, 2]):
                sock = conn.return_value.__enter__.return_value
                sock.makefile.return_value = io.BytesIO(data)
                if peak == 184320:
                    with self.assertRaises(RuntimeError):
                        stream_check.measure_pair("unit", 2)
                else:
                    stream_check.measure_pair("unit", 2)
                    self.assertEqual(sock.sendall.call_count, 12)
                    self.assertEqual(sock.sendall.call_args_list[1].args[0],
                                     struct.pack(">BI", 0xe9, 2406))
