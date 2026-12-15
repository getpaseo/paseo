#!/usr/bin/env python3
"""Breezeblue TTS voiceover + aligned word timestamps.

python3 scripts/tts_breezeblue.py script.json audio/full.wav audio/timestamps.json \
    --timing-out remotion/src/timing.json

Inside Paseo, prefer the built-in `video_tts_breezeblue` tool: it uses the key
configured in Settings -> Breezeblue TTS. This CLI is for terminal runs and other
agents. The key comes from --api-key, BREEZE_API_KEY, or <PASEO_HOME>/config.json
(`daemon.breezeblue`). Requires ffmpeg and ffprobe; otherwise stdlib only.

The endpoint is POST /v1/text-to-speech/{voice_id}/with-timestamps. The response
is either JSON {"audio_base64", "alignment": {...}} or raw audio with the
alignment in an `X-Timestamps` header. The alignment is per character
(`characters`, `character_start_times_seconds`, `character_end_times_seconds`);
a word-list form is also accepted.

Outputs match the CPU path (timestamps_cpu.py + make_timing.py), so caption code
cannot tell which path produced them.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

# Same directory as this file, so `python3 <skill>/scripts/tts_breezeblue.py` works from
# any project directory without installing anything.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from make_timing import expand_chars, make_timing_data, normalized_text  # noqa: E402

DEFAULT_BASE_URL = 'https://api.breeze.blue'
DEFAULT_MODEL = 'breeze-tts-2-multilingual'
DEFAULT_VOICE = 'default'
DEFAULT_FORMAT = 'wav'
DEFAULT_SAMPLE_RATE = 24000
CHUNK_CHARS = 900
FORMATS = {'wav': 'audio/wav', 'mp3': 'audio/mpeg'}
AUDIO_SUFFIXES = ('.wav', '.mp3')
NO_ALIGNMENT = 'no character alignment'


def log(message):
    print(f'[Breezeblue] {message}', flush=True)


def load_env():
    for path in [Path.cwd() / '.env', Path(__file__).resolve().parent.parent / '.env']:
        if not path.is_file():
            continue
        for line in path.read_text(encoding='utf-8').splitlines():
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                key, value = line.split('=', 1)
                os.environ.setdefault(key.strip(), value.strip().strip("'\""))
        return


def paseo_home():
    configured = os.environ.get('PASEO_HOME')
    return Path(configured).expanduser() if configured else Path.home() / '.paseo'


def breezeblue_config():
    """daemon.breezeblue from Paseo's config.json; empty when absent or unreadable."""
    path = paseo_home() / 'config.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    daemon = data.get('daemon') if isinstance(data, dict) else None
    section = daemon.get('breezeblue') if isinstance(daemon, dict) else None
    return section if isinstance(section, dict) else {}


def setting(args, key, config_key, env_key, config):
    return getattr(args, key, None) or os.environ.get(env_key) or config.get(config_key) or None


def request_json(method, url, api_key, payload=None, timeout=60):
    body = json.dumps(payload).encode('utf-8') if payload is not None else None
    headers = {'Authorization': f'Bearer {api_key}', 'Accept': 'application/json'}
    if body is not None:
        headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode('utf-8', errors='replace')[:500]
        raise RuntimeError(f'Breezeblue HTTP {error.code}: {detail}') from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise RuntimeError(f'Breezeblue request failed: {getattr(error, "reason", error)}') from error


def list_voices(base_url, api_key):
    _, _, raw = request_json('GET', f'{base_url}/v1/voices', api_key)
    data = json.loads(raw.decode('utf-8') or '{}')
    voices = data.get('voices', data) if isinstance(data, dict) else data
    if not isinstance(voices, list):
        raise RuntimeError('Breezeblue /v1/voices returned an unexpected shape')
    rows = []
    for voice in voices:
        voice_id = voice.get('voice_id') or voice.get('id') if isinstance(voice, dict) else None
        if voice_id:
            rows.append({'voice_id': str(voice_id), 'name': voice.get('name', ''),
                         'language': voice.get('language') or voice.get('language_code', '')})
    return rows


# --- script and request planning -------------------------------------------------

def load_script(path: Path) -> list[str]:
    raw = path.read_text(encoding='utf-8')
    data = json.loads(raw) if path.suffix.lower() == '.json' else raw.splitlines()
    if isinstance(data, dict):
        data = data.get('sentences') or data.get('script')
    if not isinstance(data, list) or not all(isinstance(s, str) for s in data):
        raise ValueError("Expected {'sentences': [...]} or a list of strings")
    sentences = [s.strip() for s in data if s.strip()]
    if not sentences or any(not normalized_text(s) for s in sentences):
        raise ValueError('Script must contain nonempty sentences with spoken characters')
    return sentences


def chunk_text(text, limit=CHUNK_CHARS):
    """Split at sentence ends, then at whitespace, so no piece exceeds `limit`."""
    if len(text) <= limit:
        return [text]
    chunks, current = [], ''
    for sentence in re.findall(r'[^。！？!?；;\n]+[。！？!?；;\n]*|\n', text):
        words = sentence.split(' ') if len(sentence) > limit else [sentence]
        for word in words:
            while len(word) > limit:
                # Whitespace-free text (CJK commonly) is cut hard at the limit.
                if current:
                    chunks.append(current)
                    current = ''
                chunks.append(word[:limit])
                word = word[limit:]
            candidate = f'{current} {word}' if current else word
            if len(candidate) > limit:
                chunks.append(current)
                candidate = word
            current = candidate
    if current.strip():
        chunks.append(current.strip())
    return [chunk for chunk in chunks if normalized_text(chunk)]


def plan_requests(sentences, limit):
    """Group sentences into requests of at most `limit` characters.

    A zero limit means one request per sentence. An oversized sentence is split
    into chunks and gets a request of its own, so its index stays a single record.
    Returns a list of requests; each is a list of (sentence_index, [piece, ...])
    where pieces of one sentence join without a space.
    """
    if not limit:
        return [[(i, [sentence])] for i, sentence in enumerate(sentences)]
    requests, current, size = [], [], 0
    for index, sentence in enumerate(sentences):
        pieces = chunk_text(sentence, limit)
        if len(pieces) > 1:
            if current:
                requests.append(current)
            requests.append([(index, pieces)])
            current, size = [], 0
        elif current and size + 1 + len(pieces[0]) <= limit:
            current.append((index, pieces))
            size += 1 + len(pieces[0])
        else:
            if current:
                requests.append(current)
            current, size = [(index, pieces)], len(pieces[0])
    if current:
        requests.append(current)
    return requests


def join_request(group):
    """Join a request's sentences with one space and return each one's character span.

    Chunk seams inside a sentence join without a space, at the cut point.
    """
    text, spans = '', []
    for sentence_index, chunks in group:
        piece = ''.join(chunks)
        if spans:
            # The space belongs to the previous span, so row slices start exactly.
            text += ' '
            spans[-1][2] += 1
        spans.append([sentence_index, len(text), len(text) + len(piece)])
        text += piece
    return text, spans


# --- response decoding ------------------------------------------------------------

def alignment_rows(payload):
    """Per-character {ch, t, e} rows from a with-timestamps payload."""
    alignment = payload
    for key in ('alignment', 'normalized_alignment', 'audio_timestamps'):
        if isinstance(payload.get(key), dict):
            alignment = payload[key]
            break
    chars = alignment.get('characters')
    starts = alignment.get('character_start_times_seconds')
    ends = alignment.get('character_end_times_seconds')
    if isinstance(chars, list) and isinstance(starts, list) and isinstance(ends, list):
        if not len(chars) == len(starts) == len(ends) or not chars:
            raise ValueError('Alignment arrays are empty or differ in length')
        rows = []
        for char, start, end in zip(chars, starts, ends):
            if not all(isinstance(t, (int, float)) and not isinstance(t, bool) and math.isfinite(t)
                       for t in (start, end)):
                raise ValueError('Alignment contains a non-finite time')
            if start < 0 or end < start:
                raise ValueError('Alignment times are negative or reversed')
            rows.append({'ch': str(char), 't': float(start), 'e': float(end)})
        return rows
    words = alignment.get('words') if isinstance(alignment, dict) else None
    if isinstance(words, list) and words:
        # Word-level form: expand to characters so both shapes share one code path.
        segments = [{'text': w.get('text') or w.get('word') or '', 'start': float(w['start']),
                     'end': float(w['end'])} for w in words if isinstance(w, dict)]
        return [{'ch': row['ch'], 't': row['t'], 'e': row['e']}
                for row in expand_chars(''.join(s['text'] for s in segments), segments, 0.0)]
    raise ValueError(NO_ALIGNMENT)


def decode_response(raw, headers):
    """(audio bytes, alignment rows or None) from a with-timestamps response."""
    content_type = (headers.get('Content-Type') or '').lower()
    if 'json' in content_type:
        try:
            payload = json.loads(raw.decode('utf-8'))
        except (UnicodeError, ValueError) as error:
            raise ValueError('Response is not valid JSON') from error
        if not isinstance(payload, dict) or not payload.get('audio_base64'):
            raise ValueError('JSON response has no audio_base64')
        try:
            audio = base64.b64decode(payload['audio_base64'], validate=True)
        except ValueError as error:
            raise ValueError('audio_base64 is not valid base64') from error
        try:
            return audio, alignment_rows(payload)
        except ValueError:
            return audio, None
    stamp = headers.get('X-Timestamps') or headers.get('x-timestamps')
    if not stamp:
        return raw, None
    payload = json.loads(stamp)
    return raw, alignment_rows(payload if isinstance(payload, dict) else {})


def synthesize_chunk(text, args, align=True):
    """One synthesis request. Returns (audio bytes, alignment rows or None)."""
    url = f'{args.base_url}/v1/text-to-speech/{args.voice_id}/with-timestamps'
    payload = {'text': text, 'model': args.model_id, 'output_format': args.format}
    if args.language_code:
        payload['language_code'] = args.language_code
    if args.instructions:
        payload['instructions'] = args.instructions
    for attempt in range(args.retries):
        try:
            _, headers, raw = request_json('POST', url, args.api_key, payload, timeout=args.timeout)
            break
        except RuntimeError as error:
            message = str(error)
            retryable = 'HTTP 429' in message or 'HTTP 5' in message or 'request failed' in message
            if not retryable or attempt + 1 == args.retries:
                raise
            delay = 2 ** (attempt + 1)
            log(f'{message}; retrying in {delay}s')
            time.sleep(delay)
    if not raw:
        raise RuntimeError('Breezeblue returned empty audio')
    audio, rows = decode_response(raw, headers)
    # A count far past the text means the voice read a normalized form (numbers,
    # units) that the script no longer mirrors; timestamps built on it would drift.
    if not align or rows is None or not 0 < len(rows) <= len(text) + 32:
        return audio, None
    return audio, rows


# --- alignment -> words -----------------------------------------------------------

def even_words(piece, start, end):
    """Fallback when alignment is absent: spread the piece evenly by spoken character."""
    spoken = [ch for ch in piece if normalized_text(ch)]
    if not spoken:
        return []
    width = (end - start) / len(spoken)
    return [{'text': ch, 'start': round(start + index * width, 3),
             'end': round(start + (index + 1) * width, 3)} for index, ch in enumerate(spoken)]


def build_words(piece, rows, limit):
    """Words for `piece` from alignment rows, or None when the text does not match.

    Rows are consumed in order, so provider whitespace normalization does not shift
    character indices. Punctuation carries no sound and sits at the previous
    character's end time (zero duration). Latin/digit runs merge into one word;
    other scripts stay character-level, matching timestamps_cpu.py.
    """
    rows = list(rows)
    words = []
    for index, char in enumerate(piece):
        spoken = bool(normalized_text(char))
        if spoken:
            while rows and not normalized_text(rows[0]['ch']):
                rows.pop(0)
            if not rows or normalized_text(rows[0]['ch']) != normalized_text(char):
                return None
            row = rows.pop(0)
            if not math.isfinite(row['t']) or not math.isfinite(row['e']) or row['t'] < 0 \
                    or row['e'] < row['t']:
                raise ValueError('Alignment times are negative, reversed or not finite')
            start, end = min(row['t'], limit), min(row['e'], limit)
        else:
            start = end = words[-1]['end'] if words else 0.0
        # Inside a word: letters run on without a gap, or only punctuation sits between
        # (the run continues after a comma, as timestamps_cpu.py does).
        tail = words[-1]['text'] if words else ''
        merges = bool(words) and (char.isspace() or (spoken and math.isfinite(end) and char.isascii()
                              and tail[:1].isascii() and start - words[-1]['end'] < 0.3))
        if words and (not spoken or merges):
            words[-1]['text'] += char
            words[-1]['end'] = round(max(end, words[-1]['end']), 3)
        elif spoken:
            words.append({'text': char, 'start': round(start, 3), 'end': round(end, 3)})
    for word in words:
        word['text'] = word['text'].strip()
    if any(normalized_text(row['ch']) for row in rows):
        return None
    return words or None


def synthesize(args, sentences):
    parts, records, frames = [], [], 0
    pause = bytes(round(args.pause_sec * args.sample_rate) * 2)
    requests = plan_requests(sentences, args.chunk_chars)
    for index, group in enumerate(requests):
        text, spans = join_request(group)
        log(f'Synthesizing request {index + 1}/{len(requests)} ({len(text)} chars)')
        audio, rows = synthesize_chunk(text, args, align=args.timestamps_mode == 'aligned')
        if rows is None and args.timestamps_mode == 'aligned':
            log('Alignment unavailable or mismatched; spreading sentences evenly')
        pcm = decode_audio(audio, args.format, args.sample_rate)
        count = len(pcm) // 2
        offset = frames / args.sample_rate
        request_end = (frames + count) / args.sample_rate
        for sentence_index, start, end in spans:
            piece = text[start:end].rstrip()
            words = build_words(piece, rows[start:end], request_end) if rows else None
            if words is None:
                if rows:
                    log(f'Sentence {sentence_index + 1}: alignment does not match text; spreading evenly')
                words = even_words(piece, offset, round(request_end, 3))
            if not words:
                raise ValueError(f'No aligned words for sentence {sentence_index + 1}')
            shifted = [{'text': w['text'], 'start': round(w['start'] + offset, 3),
                        'end': round(w['end'] + offset, 3)} for w in words]
            records.append({'i': sentence_index, 'text': sentences[sentence_index],
                            'start': shifted[0]['start'], 'end': shifted[-1]['end'], 'asr': '',
                            'match': 1.0 if words is not None and rows else 0.0,
                            'ok': bool(rows), 'words': shifted})
        parts.append(pcm)
        frames += count
        if index < len(requests) - 1 and pause:
            parts.append(pause)
            frames += len(pause) // 2
    records.sort(key=lambda row: row['i'])
    if [r['i'] for r in records] != list(range(len(sentences))):
        raise ValueError('Synthesis left a sentence without timestamps')
    return b''.join(parts), {'sr': args.sample_rate,
                             'total': round(frames / args.sample_rate, 3),
                             'provider': 'breezeblue', 'sentences': records}


# --- audio I/O ----------------------------------------------------------------------

def run_ffmpeg(arguments, *, input_data=None):
    try:
        return subprocess.run(['ffmpeg', '-v', 'error', '-y', *arguments], input=input_data,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
    except FileNotFoundError as error:
        raise RuntimeError('ffmpeg is required to decode and assemble Breezeblue output') from error
    except subprocess.CalledProcessError as error:
        detail = error.stderr.decode('utf-8', errors='replace')[-1000:]
        raise RuntimeError(f'ffmpeg failed: {detail}') from error


def decode_audio(raw, fmt, sample_rate):
    if not raw:
        raise ValueError('Cannot decode empty audio')
    # A file, not a pipe: seekable input preserves MP3 delay/padding information.
    with tempfile.TemporaryDirectory(prefix='breeze-decode-') as tmp:
        path = Path(tmp) / f'input.{fmt}'
        path.write_bytes(raw)
        pcm = run_ffmpeg(['-i', str(path), '-ar', str(sample_rate), '-ac', '1', '-f', 's16le', '-'])
    if not pcm or len(pcm) % 2:
        raise ValueError('Decoded audio contains no complete PCM samples')
    return pcm


def ffprobe_duration(path):
    proc = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                           '-of', 'default=nw=1:nk=1', str(path)], capture_output=True, text=True)
    if proc.returncode:
        raise RuntimeError('ffprobe could not read the assembled audio')
    return float(proc.stdout.strip())


def write_outputs(args, pcm, timestamps):
    args.audio_out.parent.mkdir(parents=True, exist_ok=True)
    sr = timestamps['sr']
    timestamps['total'] = round(len(pcm) / (2 * sr), 3)
    timing = make_timing_data(timestamps)
    sidecar_path = args.audio_out.with_name(args.audio_out.name + '.json')
    # Stage every output before replacing any destination: a failed encode must not
    # leave an empty WAV next to a success timestamps.json.
    with tempfile.TemporaryDirectory(prefix='.breeze-output-', dir=args.audio_out.parent) as tmp:
        audio_path = Path(tmp) / ('audio' + args.audio_out.suffix.lower())
        run_ffmpeg(['-f', 's16le', '-ar', str(sr), '-ac', '1', '-i', 'pipe:0',
                    str(audio_path)], input_data=pcm)
        decoded = decode_audio(audio_path.read_bytes(), args.audio_out.suffix[1:], sr)
        if abs(len(decoded) / (2 * sr) - timestamps['total']) > 0.05:
            raise ValueError('Encoded audio duration differs from the assembled PCM')
        timestamps['total'] = round(ffprobe_duration(audio_path), 3)
        sidecar = {'provider': 'breezeblue', 'model': args.model_id, 'voice_id': args.voice_id,
                   'output_format': args.audio_out.suffix.lstrip('.'), 'duration': timestamps['total'],
                   'sample_rate': sr, 'channels': 1, 'frames': len(pcm) // 2,
                   'sha256': hashlib.sha256(audio_path.read_bytes()).hexdigest()}
        if args.language_code:
            sidecar['language_code'] = args.language_code
        outputs = [(args.timestamps_out, timestamps), (sidecar_path, sidecar)]
        if args.timing_out:
            outputs.append((args.timing_out, timing))
        staged = []
        try:
            for destination, data in outputs:
                destination.parent.mkdir(parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=destination.parent,
                                                  prefix='.breeze-json-', delete=False) as file:
                    staged.append((Path(file.name), destination))
                    json.dump(data, file, ensure_ascii=False, indent=1)
            os.replace(audio_path, args.audio_out)
            for path, destination in staged:
                os.replace(path, destination)
        finally:
            for path, _ in staged:
                path.unlink(missing_ok=True)
    log(f'Wrote audio: {args.audio_out} ({timestamps["total"]:.3f}s)')
    log(f'Wrote timestamps: {args.timestamps_out}')
    log(f'Wrote sidecar: {sidecar_path}')
    if args.timing_out:
        log(f'Wrote Remotion timing: {args.timing_out}')


# --- CLI ----------------------------------------------------------------------------

def main():
    load_env()
    config = breezeblue_config()
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('script', nargs='?', type=Path,
                        help='script.json ({"sentences": [...]}) or a text file, one sentence per line')
    parser.add_argument('audio_out', nargs='?', type=Path, help='audio/full.wav or .mp3')
    parser.add_argument('timestamps_out', nargs='?', type=Path, help='audio/timestamps.json')
    parser.add_argument('--timing-out', type=Path,
                        help='also write Remotion timing.json in make_timing.py schema')
    parser.add_argument('--text', help='synthesize this literal text instead of a script file')
    parser.add_argument('--text-file', type=Path, help='read the sentence list from this text file')
    parser.add_argument('--list-voices', action='store_true', help='print the voice catalog as JSON and exit')
    parser.add_argument('--api-key', help='or BREEZE_API_KEY, or Paseo Settings -> Breezeblue TTS')
    parser.add_argument('--base-url', help=f'default {DEFAULT_BASE_URL}, or daemon.breezeblue.baseUrl')
    parser.add_argument('--voice-id', help=f'default: daemon.breezeblue.defaultVoiceId, else {DEFAULT_VOICE}')
    parser.add_argument('--model-id', help=f'default: daemon.breezeblue.defaultModelId, else {DEFAULT_MODEL}')
    parser.add_argument('--language-code')
    parser.add_argument('--instructions', help='style / delivery direction for the voice')
    parser.add_argument('--output-format', dest='format', choices=sorted(FORMATS), help='wav (default) or mp3')
    parser.add_argument('--format', dest='format', choices=sorted(FORMATS), help=argparse.SUPPRESS)
    parser.add_argument('--sample-rate', type=int, default=DEFAULT_SAMPLE_RATE)
    parser.add_argument('--pause-sec', type=float, default=.25, help='Actual silence between requests (s)')
    parser.add_argument('--chunk-chars', type=int, default=CHUNK_CHARS,
                        help=f'Max characters per request; 0 sends one request per sentence (default {CHUNK_CHARS})')
    parser.add_argument('--timeout', type=float, default=120)
    parser.add_argument('--retries', type=int, default=3)
    parser.add_argument('--out', type=Path, help='alias for audio_out')
    parser.add_argument('--timestamps-mode', choices=['aligned', 'even'], default='aligned',
                        help='even spreads each sentence by character count; use when alignment is known bad')
    args = parser.parse_args()

    args.api_key = setting(args, 'api_key', 'apiKey', 'BREEZE_API_KEY', config)
    args.base_url = (setting(args, 'base_url', 'baseUrl', 'BREEZE_BASE_URL', config)
                     or DEFAULT_BASE_URL).rstrip('/')
    args.voice_id = setting(args, 'voice_id', 'defaultVoiceId', 'BREEZE_VOICE_ID', config) or DEFAULT_VOICE
    args.model_id = setting(args, 'model_id', 'defaultModelId', 'BREEZE_MODEL_ID', config) or DEFAULT_MODEL
    args.format = args.format or os.environ.get('BREEZE_OUTPUT_FORMAT') or DEFAULT_FORMAT
    args.audio_out = args.out or args.audio_out
    if not args.api_key:
        parser.error('No Breezeblue key: set BREEZE_API_KEY, pass --api-key, or configure '
                     'Breezeblue TTS in Paseo Settings')
    if args.list_voices:
        print(json.dumps(list_voices(args.base_url, args.api_key), ensure_ascii=False, indent=1))
        return
    if not args.audio_out or not args.timestamps_out:
        parser.error('audio_out and timestamps_out are required unless --list-voices is used')
    if args.audio_out.suffix.lower() not in AUDIO_SUFFIXES:
        parser.error('Audio output must end in .wav or .mp3')
    if not math.isfinite(args.pause_sec) or args.pause_sec < 0 or args.sample_rate <= 0:
        parser.error('Pause must be finite and nonnegative; sample rate must be positive')
    if args.chunk_chars < 0:
        parser.error('--chunk-chars must be zero or positive')
    paths = [p for p in (args.script, args.text_file, args.audio_out, args.timestamps_out,
                         args.timing_out) if p]
    if len({p.resolve() for p in paths}) != len(paths):
        parser.error('Input and output paths must be distinct')
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        parser.error('Install ffmpeg (with ffprobe) before making synthesis requests')
    try:
        if args.text:
            sentences = [line.strip() for line in args.text.strip().splitlines() if line.strip()]
        elif args.text_file or args.script:
            sentences = load_script(args.text_file or args.script)
        else:
            parser.error('Provide script.json, --text, or --text-file')
        pcm, timestamps = synthesize(args, sentences)
        write_outputs(args, pcm, timestamps)
    except (RuntimeError, ValueError, OSError) as error:
        print(f'[Breezeblue] Error: {error}', file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == '__main__':
    main()
