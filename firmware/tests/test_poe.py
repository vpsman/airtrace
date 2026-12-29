import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class KeySetup(unittest.TestCase):
    def test_interrupted_setup_and_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            (tmp / 'poe').mkdir()
            script = shutil.copy(ROOT / 'poe/init-key.sh', tmp / 'poe')
            key = tmp / 'keys/update.pem'
            public = tmp / 'keys/update.der'
            def run(*args, env=None):
                return subprocess.run(['bash', script, *args], env=env,
                                      capture_output=True, timeout=30).returncode

            # Fail after emitting partial output. A retry must start cleanly.
            stub = tmp / 'openssl'
            stub.write_text('#!/bin/sh\necho partial\nexit 1\n')
            stub.chmod(0o700)
            self.assertNotEqual(run(env=dict(os.environ, PATH=f'{tmp}:{os.environ["PATH"]}')), 0)
            self.assertEqual(list(key.parent.iterdir()), [])
            self.assertNotEqual(run('--existing'), 0)
            self.assertFalse(key.exists())
            key.touch()  # Empty placeholder left by an older interrupted setup.
            self.assertEqual(run(), 0)
            original = key.read_bytes(), public.read_bytes()
            self.assertTrue(all(original))
            self.assertEqual(key.stat().st_mode & 0o077, 0)
            self.assertEqual(run('--existing'), 0)
            self.assertEqual(run(), 0)
            self.assertEqual((key.read_bytes(), public.read_bytes()), original)
            key.write_bytes(b'invalid')
            self.assertNotEqual(run(), 0)
            self.assertEqual(key.read_bytes(), b'invalid')
            self.assertEqual(public.read_bytes(), original[1])
            key.unlink()
            self.assertNotEqual(run(), 0)
            self.assertFalse(key.exists())


class PoeCapture(unittest.TestCase):
    def test_banks_and_queue(self):
        src = (ROOT / 'main/common/ring_capture.c').read_text()
        constants = src[src.index('#define RING_MASK'):src.index('#define DUMP_CTRL_REG')]
        constants = constants[:constants.rindex('#if')]
        helpers = src[src.index('RING_SWITCH static void fill_sentinels'):src.index('/* ---- USB Serial')]
        helpers = helpers.replace('__asm__ volatile("fence rw,rw" ::: "memory");', '')
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            (tmp / 'sentinels.h').write_text('#define CONFIG_IDF_TARGET_ESP32S3 1\n' + constants +
                                             '#undef CONFIG_IDF_TARGET_ESP32S3\n' + helpers)
            binary = tmp / 'rotation'
            subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-fsanitize=undefined',
                            '-fno-sanitize-recover=all', '-I', tmp, '-I', ROOT / 'main/poe',
                            ROOT / 'tests/poe_rotation.c', '-o', binary], check=True)
            subprocess.run([binary], check=True, timeout=10)

    def test_fft_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / 'fft'
            subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-pthread',
                            '-fsanitize=undefined', '-fno-sanitize-recover=all',
                            '-I', ROOT / 'main/poe', ROOT / 'tests/fft_worker.c',
                            '-o', binary], check=True)
            subprocess.run([binary], check=True, timeout=10)

    def test_wifi_report(self):
        src = (ROOT / 'main/poe/wifi_counts.c').read_text()
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            (tmp / 'report.h').write_text(src[src.index('static portMUX_TYPE'):])
            binary = tmp / 'wifi'
            subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-fsanitize=undefined',
                            '-fno-sanitize-recover=all', '-I', tmp, '-I', ROOT / 'main/poe',
                            ROOT / 'tests/wifi_report.c', '-o', binary], check=True)
            subprocess.run([binary], check=True, timeout=10)

    def test_passive_classic(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / 'classic'
            subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-fsanitize=undefined',
                            '-fno-sanitize-recover=all', '-I', ROOT / 'main/poe',
                            ROOT / 'tests/classic.c', '-o', binary], check=True)
            subprocess.run([binary], check=True, timeout=10)

    def test_transport(self):
        src = (ROOT / 'main/poe/network.c').read_text()
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            (tmp / 'transport.h').write_text(src[src.index('typedef struct {'):src.index('void poe_main')])
            binary = tmp / 'transport'
            for flags in ([], ['-DAIRTRACE_WIDEBAND']):
                subprocess.run(['cc', '-std=c11', '-O2', '-Wall', '-Werror', '-fsanitize=undefined',
                                '-fno-sanitize-recover=all', *flags, '-I', tmp, '-I', ROOT / 'main/poe',
                                ROOT / 'tests/poe_transport.c', '-o', binary], check=True)
                subprocess.run([binary], check=True, timeout=10)
