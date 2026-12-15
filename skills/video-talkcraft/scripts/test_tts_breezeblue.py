#!/usr/bin/env python3
"""Tests for the Breezeblue TTS integration (transcript + word timestamps).

run: python3 -m unittest scripts/test_tts_breezeblue.py
HTTP and ffmpeg are stubbed, so no key, network or ffmpeg install is needed.
"""

import base64
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import tts_breezeblue as tts
from make_timing import make_timing_data, normalized_text

SCRIPT = ['这是第一句，我们测试配音和字级时间戳。', 'This is sentence two, with words.']
SR = 24000


def alignment(text, start=0.0, per_char=0.1):
    chars = list(text)
    starts = [round(start + i * per_char, 3) for i in range(len(chars))]
    ends = [round(start + (i + 1) * per_char, 3) for i in range(len(chars))]
    return {'audio_base64': '', 'characters': chars, 'character_start_times_seconds': starts,
            'character_end_times_seconds': ends}


def fake_http(requests):
    """Return a request_json stub that answers with JSON audio + alignment per request."""

    def request_json(method, url, api_key, payload=None, timeout=60):
        requests.append(payload)
        text = payload['text']
        pcm = b'\x01\x00' * int(len(normalized_text(text)) * 0.1 * SR)
        body = {'audio_base64': base64.b64encode(pcm).decode(), 'alignment': alignment(text)}
        return 200, {'Content-Type': 'application/json'}, json.dumps(body).encode()

    return request_json


class BreezeblueTTS(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.script = self.root / 'script.json'
        self.script.write_text(json.dumps({'sentences': SCRIPT}), encoding='utf-8')
        self.audio = self.root / 'audio' / 'full.wav'
        self.stamps = self.root / 'audio' / 'timestamps.json'
        self.timing = self.root / 'remotion' / 'src' / 'timing.json'

    def tearDown(self):
        self._tmp.cleanup()

    def run_with(self, *extra, config=None):
        requests = []
        argv = ['tts_breezeblue.py', str(self.script), str(self.audio), str(self.stamps),
                '--api-key', 'test-key', *extra]
        # Round-trip through real ffmpeg is replaced by identity: the fake HTTP layer
        # already returns raw s16le PCM, and the encoder stub copies it back out.
        with patch.object(sys, 'argv', argv), patch.object(tts, 'request_json', fake_http(requests)), \
                patch.object(tts, 'load_env'), patch.object(tts, 'breezeblue_config', return_value=config or {}), \
                patch.object(tts.shutil, 'which', return_value='/usr/bin/ffmpeg'), \
                patch.object(tts, 'run_ffmpeg', self.fake_encode), \
                patch.object(tts, 'decode_audio', lambda raw, fmt, sr: raw), \
                patch.object(tts, 'ffprobe_duration', lambda path: len(path.read_bytes()) / 2 / SR):
            tts.main()
        return requests

    def fake_encode(self, arguments, input_data=None):
        if input_data is None:
            raise AssertionError('encoder stub expects piped PCM')
        Path(arguments[-1]).write_bytes(input_data)
        return b''

    def test_timestamps_contract_and_timing_schema(self):
        self.run_with('--timing-out', str(self.timing))
        data = json.loads(self.stamps.read_text(encoding='utf-8'))
        self.assertEqual(data['sr'], SR)
        self.assertEqual(data['provider'], 'breezeblue')
        self.assertEqual([s['i'] for s in data['sentences']], [0, 1])
        self.assertEqual([s['text'] for s in data['sentences']], SCRIPT)
        for sentence in data['sentences']:
            self.assertTrue(sentence['ok'])
            self.assertEqual(sentence['match'], 1.0)
            self.assertEqual(normalized_text(''.join(w['text'] for w in sentence['words'])),
                             normalized_text(sentence['text']))
            self.assertEqual(sentence['start'], sentence['words'][0]['start'])
        # 0.25s of real silence separates requests, plus the trailing period, which
        # carries no spoken character and so has zero duration.
        first = data['sentences'][0]
        second = data['sentences'][1]
        self.assertAlmostEqual(second['start'] - first['end'], 0.25, delta=0.11)
        self.assertAlmostEqual(data['total'], second['end'], places=2)
        # English words merge into word spans; CJK stays character-level.
        self.assertEqual([w['text'] for w in second['words']], ['This is sentence two, with words.'])
        self.assertEqual(second['words'][0]['text'], 'This is sentence two, with words.')
        # timing.json uses make_timing.py's exact schema.
        timing = json.loads(self.timing.read_text(encoding='utf-8'))
        self.assertEqual(timing, make_timing_data(data))
        self.assertEqual([s['id'] for s in timing['scenes']], ['s1', 's2'])
        sidecar = json.loads((self.audio.with_name('full.wav.json')).read_text(encoding='utf-8'))
        self.assertEqual(sidecar['provider'], 'breezeblue')
        self.assertAlmostEqual(sidecar['duration'], data['total'], places=2)
        self.assertEqual(len(sidecar['sha256']), 64)

    def test_sentence_mode_requests_and_pauses(self):
        requests = self.run_with('--chunk-chars', '0', '--pause-sec', '0')
        self.assertEqual([r['text'] for r in requests], SCRIPT)
        data = json.loads(self.stamps.read_text(encoding='utf-8'))
        self.assertAlmostEqual(data['sentences'][1]['start'], data['sentences'][0]['end'], places=3)

    def test_chunking_respects_limit(self):
        long_script = self.root / 'long.json'
        sentence = '第一句话很普通。' * 100 + 'And a long English tail that goes on and on. ' * 20
        long_script.write_text(json.dumps({'sentences': [sentence]}), encoding='utf-8')
        self.script = long_script
        requests = self.run_with('--chunk-chars', '900', '--pause-sec', '0')
        # One oversized sentence keeps all chunks in a single request.
        self.assertEqual(len(requests), 1)
        self.assertGreater(len(requests[0]['text']), 900)
        self.assertTrue(all(len(chunk) <= 900 for chunk in tts.chunk_text(sentence, 900)))
        self.assertEqual(requests[0]['model'], tts.DEFAULT_MODEL)
        self.assertEqual(requests[0]['output_format'], 'wav')
        data = json.loads(self.stamps.read_text(encoding='utf-8'))
        self.assertEqual(len(data['sentences']), 1)
        self.assertTrue(data['sentences'][0]['ok'])

    def test_header_alignment_and_even_fallback(self):
        text = SCRIPT[0]

        def raw_request_json(method, url, api_key, payload=None, timeout=60):
            pcm = b'\x01\x00' * (SR // 10)
            headers = {'Content-Type': 'audio/wav'}
            if payload['text'] == text:
                headers['X-Timestamps'] = json.dumps(alignment(text))
            return 200, headers, pcm

        with patch.object(sys, 'argv', ['x', str(self.script), str(self.audio), str(self.stamps),
                                        '--api-key', 'k', '--chunk-chars', '0']), \
                patch.object(tts, 'request_json', raw_request_json), \
                patch.object(tts, 'load_env'), patch.object(tts, 'breezeblue_config', return_value={}), \
                patch.object(tts.shutil, 'which', return_value='/usr/bin/ffmpeg'), \
                patch.object(tts, 'run_ffmpeg', self.fake_encode), \
                patch.object(tts, 'decode_audio', lambda raw, fmt, sr: raw), \
                patch.object(tts, 'ffprobe_duration', lambda path: len(path.read_bytes()) / 2 / SR), \
                patch.object(tts, 'log'):
            tts.main()
        data = json.loads(self.stamps.read_text(encoding='utf-8'))
        self.assertTrue(data['sentences'][0]['ok'])
        # Second request has no alignment header -> even spread, flagged ok=false.
        self.assertFalse(data['sentences'][1]['ok'])
        self.assertGreater(len(data['sentences'][1]['words']), 0)

    def test_build_words_rejects_mismatch(self):
        rows = tts.alignment_rows(alignment('再见'))
        self.assertIsNone(tts.build_words('你好', rows, 1.0))

    def test_config_resolution(self):
        home = self.root / 'home'
        home.mkdir()
        (home / 'config.json').write_text(json.dumps({'daemon': {'breezeblue': {
            'apiKey': 'from-config', 'defaultVoiceId': 'voice-1',
            'defaultModelId': 'breeze-tts-2-multilingual', 'baseUrl': 'https://example.test/'}}}),
            encoding='utf-8')
        with patch.dict(tts.os.environ, {'PASEO_HOME': str(home)}, clear=False):
            tts.os.environ.pop('BREEZE_API_KEY', None)
            config = tts.breezeblue_config()
            self.assertEqual(config['apiKey'], 'from-config')
            self.assertTrue((home / 'config.json').is_file())



class RealFfmpeg(unittest.TestCase):
    """End-to-end across a chunk seam when a real ffmpeg/ffprobe is installed."""

    @unittest.skipUnless(tts.shutil.which('ffmpeg') and tts.shutil.which('ffprobe'),
                         'ffmpeg and ffprobe are not installed')
    def test_assembles_openable_audio(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav = root / 'tone.wav'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5',
                            '-ar', str(SR), '-ac', '1', '-y', str(wav)], check=True)
            tone = wav.read_bytes()
            sentence = '第一句话很普通。' * 100 + 'And a long English tail that goes on and on. ' * 20

            def request_json(method, url, api_key, payload=None, timeout=60):
                body = {'audio_base64': base64.b64encode(tone).decode(),
                        'alignment': alignment(payload['text'], per_char=0.005)}
                return 200, {'Content-Type': 'application/json'}, json.dumps(body).encode()

            (root / 'script.json').write_text(json.dumps({'sentences': [sentence]}), encoding='utf-8')
            out = root / 'audio' / 'full.mp3'
            argv = ['x', str(root / 'script.json'), str(out), str(root / 'audio' / 'timestamps.json'),
                    '--api-key', 'k', '--chunk-chars', '900', '--pause-sec', '0', '--sample-rate', str(SR)]
            with patch.object(sys, 'argv', argv), patch.object(tts, 'request_json', request_json), \
                    patch.object(tts, 'load_env'), patch.object(tts, 'breezeblue_config', return_value={}), \
                    patch.object(tts, 'log'):
                tts.main()
            data = json.loads((root / 'audio' / 'timestamps.json').read_text(encoding='utf-8'))
            self.assertEqual(len(data['sentences']), 1)
            self.assertTrue(data['sentences'][0]['ok'])
            self.assertAlmostEqual(data['total'], 1.0, delta=0.1)
            self.assertAlmostEqual(tts.ffprobe_duration(out), data['total'], places=2)


if __name__ == '__main__':
    unittest.main()
