"""Host tests for the opt-in wideband experiment, without a board."""
import io
import struct
import unittest
from unittest.mock import patch

import numpy as np
import fft_bench as fft


def packet(mhz, shots=720):
    starts = [i * 24000 for i in range(shots)]
    header = fft.HEADER.pack(b'AT-FFT02', mhz, starts[-1]//240 + 1000, shots,
                             *starts, *([0]*(720-shots)), *([1]*720))
    return header + np.ones(fft.N, '<f4').tobytes() + np.full(fft.N, 2, '<u4').tobytes() + bytes(2048)


class Bench(unittest.TestCase):
    def test_format(self):
        for shots in (240, 720):
            data = packet(2415, shots)
            self.assertEqual(len(data), 13860)
            stream = io.BytesIO(b'RTL0' + bytes(8+1440) + data)
            frame = fft.response(stream, b'AT-FFT02', fft.SIZE)
            report = fft.decode(frame, 2415, shots)
            self.assertEqual(len(report['start_us']), shots)
            self.assertEqual(report['peak'][0], 2 / fft.SCALE)
            for bad in [frame[:-1], frame[:24] + bytes(4) + frame[28:], frame[:-2] + b'\\xff\\xff']:
                with self.assertRaises(ValueError):
                    fft.decode(bad, 2415, shots)
            with self.assertRaises(ValueError):
                fft.decode(frame, 2406, shots)

    def test_stitching(self):
        # Deliberately corrupt DC and the outer half of every spectrum.
        offsets = np.fft.fftfreq(fft.N) * 40
        flat = np.where((abs(offsets) < 0.25) | (abs(offsets) > 9.5), 1e6, 1.0)
        reports = [dict(mhz=c, mean=flat) for c in fft.CENTRES]
        bins, _ = fft.rebin(reports)
        self.assertEqual(len(bins), 1670)
        np.testing.assert_allclose(bins, 0.05/fft.STEP)
        with self.assertRaisesRegex(ValueError, 'uncovered'):
            fft.rebin(reports, edge=8)

    def test_tones(self):
        # Float reference, independent of the S3 implementation. Include band
        # edges, centre notches and points where the selected tuning changes.
        tones = [2400.075, 2406, 2410.5, 2425, 2475, 2478, 2483.425]
        reports = []
        for m in fft.CENTRES:
            t = np.arange(fft.N)/40
            iq = sum(np.exp(2j*np.pi*(f-m)*t) for f in tones if abs(f-m) < 18)
            power = abs(np.fft.fft(iq*np.hanning(fft.N+1)[:-1])/fft.N)**2 / 0.375
            reports.append(dict(mhz=m, mean=power))
        bins, _ = fft.rebin(reports)
        freq = 2400.025 + np.arange(1670)*0.05
        for f in tones:
            near = abs(freq-f) < 0.2
            self.assertLess(abs(freq[near][bins[near].argmax()] - f), 0.051)
            self.assertLess(abs(10*np.log10(bins[near].sum())), 1)

    def test_cycle(self):
        with (patch.object(fft.socket, 'create_connection') as connect,
              patch.object(fft.time, 'sleep')):
            def serve(address, timeout):
                class Endpoint(io.BytesIO):
                    def sendall(self, buf):
                        mode, shots, ch = struct.unpack('>BHH', buf)
                        if mode == 0xe7:
                            body = packet(ch, shots)
                        elif mode == 0xe1:
                            body = b'AT-PHS4!' + buf[1:] + bytes(260000)
                        else:
                            assert mode == 0xe2
                            body = b'AT-WIFI1' + struct.pack('>HHHH', ch, 400, 1, 0) + bytes(16)
                        self.write(b'RTL0' + bytes(8) + body)
                        self.seek(0)

                    def makefile(self, mode):
                        return self
                return Endpoint()
            connect.side_effect = serve
            result = fft.run('bench', True, False, 720)
            self.assertEqual(connect.call_count, 9 + 2*(5+13))
            self.assertAlmostEqual(result['max_gap_us'], 74.4)
            self.assertAlmostEqual(result['in_train_miss_128us'], 0)
            self.assertEqual(result['overlap_bins'], 1434)
            self.assertEqual(len(result['power']), 1670)
            self.assertEqual(len(result['listening_s']), 2)


if __name__ == '__main__':
    unittest.main()
