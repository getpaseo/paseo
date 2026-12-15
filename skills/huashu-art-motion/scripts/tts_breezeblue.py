#!/usr/bin/env python3
"""Breezeblue TTS: one voiceover file plus word timestamps, for huashu projects.

python3 scripts/tts_breezeblue.py --text "要念的原文" --out 音频/口播.wav
python3 scripts/tts_breezeblue.py --text-file 台词.txt --out 音频/口播.wav --timestamps-out 音频/口播.timestamps.json

Inside Paseo, prefer the built-in `video_tts_breezeblue` and `video_tts_list_voices`
tools: they use the key configured in Settings -> Breezeblue TTS. For the normal
voice path use `capabilities.py say --mode breezeblue`, which adds this skill's
loudness, --fit and --match handling. This script is the direct route: audio
sidecar (duration, sample rate, sha256) plus an optional timestamps.json in the
shape talkcraft's captions and make_timing.py consume.

Text longer than --chunk-chars is split; pieces are joined with --pause-sec of
real silence through ffmpeg and word times shift by each piece's offset. The key
comes from --api-key, BREEZE_API_KEY, or <PASEO_HOME>/config.json
(`daemon.breezeblue`). Stdlib only, apart from the capabilities modules; ffmpeg
and ffprobe are required.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import capabilities as caps  # noqa: E402

# The synthesis engine is skills/video-talkcraft/scripts/tts_breezeblue.py. Import it
# by path so this file, which has the same module name, does not shadow it.
TALKCRAFT = Path(__file__).resolve().parents[2] / 'video-talkcraft' / 'scripts'


def load_engine():
    spec = importlib.util.spec_from_file_location('talkcraft_tts_breezeblue', TALKCRAFT / 'tts_breezeblue.py')
    if spec is None or not spec.origin or not Path(spec.origin).is_file():
        raise caps.ConfigError(f'Breezeblue engine not found at {TALKCRAFT / "tts_breezeblue.py"}')
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


engine = None

DEFAULT_FORMAT = 'wav'


def load_sentences(args):
    if args.text:
        return [line.strip() for line in args.text.strip().splitlines() if line.strip()]
    path = args.text_file or args.script
    if not path:
        raise caps.ConfigError('Provide --text, --text-file, or a script file')
    if path.suffix.lower() == '.json':
        data = json.loads(path.read_text(encoding='utf-8'))
        rows = data.get('sentences') if isinstance(data, dict) else data
        if not isinstance(rows, list) or not all(isinstance(row, str) for row in rows):
            raise caps.ConfigError('Script JSON must be {"sentences": [...]} or a list of strings')
        return [row.strip() for row in rows if row.strip()]
    return [line.strip() for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]


def main():
    global engine
    engine = load_engine()
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('script', nargs='?', type=Path, help='script.json or a text file')
    parser.add_argument('--text')
    parser.add_argument('--text-file', type=Path)
    parser.add_argument('--out', type=Path, help='output audio (.wav or .mp3)')
    parser.add_argument('--timestamps-out', type=Path, help='write talkcraft-shaped timestamps.json')
    parser.add_argument('--list-voices', action='store_true', help='print the voice catalog as JSON and exit')
    parser.add_argument('--api-key')
    parser.add_argument('--base-url')
    parser.add_argument('--voice-id')
    parser.add_argument('--model-id')
    parser.add_argument('--language-code')
    parser.add_argument('--instructions')
    parser.add_argument('--output-format', dest='format', choices=['wav', 'mp3'])
    parser.add_argument('--sample-rate', type=int, default=engine.DEFAULT_SAMPLE_RATE)
    parser.add_argument('--pause-sec', type=float, default=.25)
    parser.add_argument('--chunk-chars', type=int, default=engine.CHUNK_CHARS,
                        help=f'max characters per request; 0 = one request per sentence (default {engine.CHUNK_CHARS})')
    parser.add_argument('--timeout', type=float, default=120)
    parser.add_argument('--retries', type=int, default=3)
    args = parser.parse_args()

    args.api_key = args.api_key or caps.breeze_key()
    args.base_url = (args.base_url or caps.breeze_defaults().get('baseUrl')
                     or engine.DEFAULT_BASE_URL).rstrip('/')
    args.voice_id = (args.voice_id or caps.breeze_defaults().get('defaultVoiceId')
                     or engine.DEFAULT_VOICE)
    args.model_id = (args.model_id or caps.breeze_defaults().get('defaultModelId')
                     or engine.DEFAULT_MODEL)
    args.format = args.format or DEFAULT_FORMAT
    args.audio_out = args.out
    if not args.api_key:
        parser.error('No Breezeblue key: set BREEZE_API_KEY, pass --api-key, or configure '
                     'Breezeblue TTS in Paseo Settings')
    if args.list_voices:
        print(json.dumps(engine.list_voices(args.base_url, args.api_key), ensure_ascii=False, indent=1))
        return
    if not args.audio_out:
        parser.error('--out is required')
    if args.audio_out.suffix.lower() not in ('.wav', '.mp3'):
        parser.error('Output must end in .wav or .mp3')
    if args.chunk_chars < 0 or not math.isfinite(args.pause_sec) or args.pause_sec < 0:
        parser.error('--chunk-chars and --pause-sec must be zero or positive')
    if not caps.shutil.which('ffmpeg') or not caps.shutil.which('ffprobe'):
        parser.error('Install ffmpeg (with ffprobe) first')
    try:
        pcm, timestamps = engine.synthesize(args, load_sentences(args))
        engine.write_outputs(args, pcm, timestamps)
    except (caps.ConfigError, RuntimeError, ValueError, OSError) as error:
        print(f'[Breezeblue] Error: {error}', file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == '__main__':
    main()
