"""Offline tests of the measured-cycle timing model."""
import unittest

import scan_replay as model


class Replay(unittest.TestCase):
    def setUp(self):
        # No network or decoding overhead, 200 ms per FFT tuning, 60 ms per I/Q hop.
        self.windows = []
        self.frames = [(0, None, 0)]
        t = 0
        for i, scan in enumerate([800, 1000] * 3 + [12540, 12540, 0]):
            for channel, ms in model.PLAN:
                self.windows.append((t, channel, ms))
                t += ms
            t += scan
            if i % 2 == 0:
                t += 250
            else:
                wide = 1800 if i < 6 else None
                self.frames.append((t, wide, 7700 + (wide or 25080)))

    def test_conservation_and_freshness(self):
        r = model.replay(self.frames, self.windows, 50)
        self.assertEqual(r['iq'], [25080])
        self.assertEqual(len(r['observed']), 8 * 18)
        self.assertEqual(max(r['observed']), 7700 + 250 + 12540)
        self.assertEqual(sum(model.GROUPS), 418)
        self.assertEqual(sum(r['replay']) - sum(r['observed']), 18 * 100)
        self.assertEqual(sum(r['new_frames']) - sum(r['frames']), 100)
        self.assertEqual(r['new_iq_span'], [32780 + 1800 + 250 + 2 * 7700 + 100])
        self.assertLess(max(r['replay']), max(r['observed']))
        self.assertLess(max(r['new_frames']), max(r['frames']))

    def test_balanced_rounds_keep_work_and_include_wraparound(self):
        r = model.replay(self.frames, self.windows, 50)
        self.assertCountEqual(model.BEFORE + model.AFTER, [ch for ch, _ in model.PLAN])
        self.assertEqual(sum(model.HOPS), 418)
        self.assertEqual(len(r['balanced']), 8 * 18)
        self.assertEqual(len(r['ble_any']), 8 * 3)
        self.assertEqual(sum(r['balanced']) - sum(r['observed']), 18 * 6 * 50)
        self.assertEqual(sum(r['ble_any']), self.frames[-1][0] + 6 * 50)
        self.assertEqual(r['serial'], [7700 + 2 * 1800 + 25080])
        self.assertLess(max(r['balanced']), max(r['replay']))
        self.assertGreater(r['balanced_span'], r['new_iq_span'])

    def test_interruption_stays_visible_and_out_of_projections(self):
        t, wide, elapsed = self.frames[-1]
        self.frames[-1] = (t + 6000, wide, elapsed)
        windows = [(at + 6000 if at >= t else at, ch, ms) for at, ch, ms in self.windows]
        r = model.replay(self.frames, windows, 50)
        self.assertEqual(set(r), {'observed'})
        self.assertGreater(max(r['observed']), 26000)

    def test_reject_partial_cycles_or_changed_schedule(self):
        self.assertIsNone(model.replay(self.frames, self.windows[:-1], 50))
        self.assertIsNone(model.replay(self.frames[1:], self.windows, 50))
        self.windows[20] = self.windows[20][0], 2426, 3000
        self.assertIsNone(model.replay(self.frames, self.windows, 50))


if __name__ == '__main__':
    unittest.main()
