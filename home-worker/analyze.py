"""Analyze saved videos: download, transcribe, describe, pick topics, and save the result.

Runs on the home server next to enrich.py (which calls run_once every cycle).
For each post the server lists at /api/worker/analysis-pending:
  1. download the video (yt-dlp; Threads from the video URLs the server recorded)
  2. ffmpeg: up to 30 frames spread over the video, and the first 10 minutes of audio
  3. Whisper (audio) and Gemma (frames + prompts/scan.md) at the same time
  4. Gemma again, text only: categories from prompts/categories.txt (prompts/topics.md)
  5. send the result to the server; a post without its own thumbnail gets the middle frame
The video and the extracted files are deleted right after.
Prompts are read from PROMPTS_DIR on every run, so editing them needs no rebuild.
"""
import base64
import glob
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

import enrich
from enrich import allowed, api, log

ANALYZER_TOKEN = os.environ.get('ANALYZER_TOKEN', '').strip()
WHISPER_URL = os.environ.get('WHISPER_URL', '').strip()      # .../whisper-transcribe...modal.run
GEMMA_URL = os.environ.get('GEMMA_URL', '').strip().rstrip('/')  # .../gemma-api...modal.run
PROMPTS_DIR = os.environ.get('PROMPTS_DIR', '/prompts')
WORK_DIR = os.environ.get('WORK_DIR', '/data/work')
STATE_FILE = os.environ.get('ANALYZE_STATE_FILE', '/data/analyze_attempts.json')
MAX_ATTEMPTS = 3
MAX_FRAMES = 30            # 1 per second up to 30 s, then spread evenly
FRAME_HEIGHT = 720
AUDIO_SECONDS = 600        # Whisper hears the first 10 minutes
MAX_VIDEO_BYTES = 2_000_000_000
MIN_CONFIDENCE = 0.5       # Whisper lines below this are usually noise ("You" over music)
TOPIC_TRANSCRIPT_CHARS = 3000
# Threads video files come from Meta's CDN (the URLs the cloud service recorded).
VIDEO_HOSTS = ('cdninstagram.com', 'fbcdn.net')


class NoVideo(Exception):
    """The post has no video (a photo, a text post, a link): mark it and move on."""


def enabled():
    return bool(ANALYZER_TOKEN and WHISPER_URL and GEMMA_URL)


# ---------- download ----------

def download(item, folder):
    if item['platform'] == 'Threads':
        return download_threads(item, folder)
    if not allowed(item['url']):
        raise NoVideo('site not allowed')
    import yt_dlp
    options = {
        'quiet': True, 'no_warnings': True, 'noplaylist': True, 'socket_timeout': 30, 'retries': 2,
        'cachedir': False, 'outtmpl': os.path.join(folder, 'video.%(ext)s'),
        # Small enough to move around, sharp enough to read captions.
        'format': 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b',
        'merge_output_format': 'mp4', 'max_filesize': MAX_VIDEO_BYTES,
    }
    if enrich.COOKIES_FILE and os.path.exists(enrich.COOKIES_FILE):
        options['cookiefile'] = enrich.COOKIES_FILE
    with yt_dlp.YoutubeDL(options) as ydl:
        try:
            info = ydl.extract_info(item['url'], download=False)
        except yt_dlp.utils.DownloadError as error:
            if 'no video' in str(error).lower():
                raise NoVideo(str(error)[:200])
            raise
        if info and info.get('entries'):
            info = next((entry for entry in info['entries'] if entry), info)
        formats = (info or {}).get('formats') or []
        if formats and not any((f.get('vcodec') or 'none') != 'none' for f in formats):
            raise NoVideo('only audio or images')
        if not formats and not (info or {}).get('url'):
            raise NoVideo('nothing to download')
        ydl.process_info(info)
    files = [path for path in glob.glob(os.path.join(folder, 'video.*')) if not path.endswith(('.part', '.ytdl'))]
    if not files:
        raise RuntimeError('download produced no file')
    return files[0]


def download_threads(item, folder):
    urls = [url for url in item.get('videos') or [] if video_url_allowed(url)]
    if not urls:
        raise NoVideo('no video in the post')
    path = os.path.join(folder, 'video.mp4')
    request = urllib.request.Request(urls[0], headers={'User-Agent': enrich.USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response, open(path, 'wb') as handle:
        size = 0
        while chunk := response.read(1 << 20):
            size += len(chunk)
            if size > MAX_VIDEO_BYTES:
                raise ValueError('video is too large')
            handle.write(chunk)
    return path


def video_url_allowed(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    return parsed.scheme == 'https' and any(host == d or host.endswith('.' + d) for d in VIDEO_HOSTS)


# ---------- ffmpeg ----------

def probe(path):
    out = subprocess.run(
        ['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', path],
        capture_output=True, text=True, check=True, timeout=120,
    )
    data = json.loads(out.stdout)
    kinds = {s.get('codec_type') for s in data.get('streams', [])}
    return {'duration': float(data.get('format', {}).get('duration') or 0),
            'has_video': 'video' in kinds, 'has_audio': 'audio' in kinds}


def frame_times(duration, max_frames=MAX_FRAMES):
    """The middle of each slot: 1 per second up to max_frames seconds, then max_frames spread evenly."""
    count = max(1, min(max_frames, math.floor(duration)))
    step = duration / count if duration > 0 else 0.0
    return [round((i + 0.5) * step, 2) for i in range(count)]


def grab_frames(src, folder, duration):
    frames = []
    for index, at in enumerate(frame_times(duration)):
        path = os.path.join(folder, f'f{index:03d}.jpg')
        subprocess.run(
            ['ffmpeg', '-y', '-v', 'error', '-ss', f'{at:.3f}', '-i', src, '-an', '-frames:v', '1',
             '-vf', f"scale=-2:'min({FRAME_HEIGHT},ih)'", '-q:v', '4', path],
            capture_output=True, timeout=120,
        )
        if os.path.exists(path) and os.path.getsize(path) > 0:
            frames.append((at, path))
    if not frames:
        raise RuntimeError('no frames could be read')
    return frames


def extract_audio(src, folder):
    path = os.path.join(folder, 'audio.m4a')
    subprocess.run(
        ['ffmpeg', '-y', '-v', 'error', '-i', src, '-vn', '-t', str(AUDIO_SECONDS), '-ac', '1', '-ar', '16000',
         '-c:a', 'aac', '-b:a', '48k', path],
        capture_output=True, check=True, timeout=600,
    )
    return path


# ---------- Modal ----------

def post_json(url, body, timeout=1200):
    request = urllib.request.Request(url, data=json.dumps(body).encode('utf-8'), method='POST', headers={
        'Authorization': 'Bearer ' + ANALYZER_TOKEN, 'Content-Type': 'application/json',
    })
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read())


def transcribe(audio_path):
    boundary = 'sns' + os.urandom(12).hex()
    with open(audio_path, 'rb') as handle:
        data = handle.read()
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.m4a"\r\n'
            f'Content-Type: audio/mp4\r\n\r\n').encode() + data + f'\r\n--{boundary}--\r\n'.encode()
    request = urllib.request.Request(WHISPER_URL, data=body, method='POST', headers={
        'Authorization': 'Bearer ' + ANALYZER_TOKEN, 'Content-Type': f'multipart/form-data; boundary={boundary}',
    })
    with urllib.request.urlopen(request, timeout=1200) as response:
        return json.loads(response.read())


def read_prompt(name):
    with open(os.path.join(PROMPTS_DIR, name), encoding='utf-8') as handle:
        return handle.read()


def answer_json(answer):
    text = (answer['choices'][0]['message'].get('content') or '').strip()
    return json.loads(text.removeprefix('```json').strip('`').strip())


def describe(frames):
    """Step 1: what the video shows (summary + on-screen text)."""
    content = []
    for at, path in frames:
        with open(path, 'rb') as handle:
            image = base64.b64encode(handle.read()).decode()
        second = int(at)
        content.append({'type': 'text', 'text': f'{second // 60}:{second % 60:02d}'})
        content.append({'type': 'image_url', 'image_url': {'url': f'data:image/jpeg;base64,{image}'}})
    content.append({'type': 'text', 'text': read_prompt('scan.md')})
    schema = json.loads(read_prompt('scan.schema.json'))
    answer = post_json(GEMMA_URL + '/v1/chat/completions', {
        'messages': [{'role': 'user', 'content': content}],
        'max_tokens': 1000, 'temperature': 0, 'chat_template_kwargs': {'enable_thinking': False},
        'response_format': {'type': 'json_schema', 'json_schema': {'name': 'result', 'strict': True, 'schema': schema}},
    })
    return answer_json(answer)


def transcript_text(whisper, limit=None):
    lines = [s['text'].strip() for s in whisper.get('segments') or [] if (s.get('confidence') or 0) >= MIN_CONFIDENCE]
    text = ' '.join(line for line in lines if line)
    return text[:limit] if limit else text


def choose_topics(summary, on_screen, transcript):
    """Step 2: text only, so the summary is not rewritten from the narration."""
    categories = [line.strip() for line in read_prompt('categories.txt').splitlines() if line.strip()]
    prompt = (read_prompt('topics.md')
              .replace('{CATEGORIES}', '\n'.join(categories))
              .replace('{SUMMARY}', summary or '（なし）')
              .replace('{ON_SCREEN}', on_screen or '（なし）')
              .replace('{TRANSCRIPT}', transcript[:TOPIC_TRANSCRIPT_CHARS] or '（なし）'))
    schema = {'type': 'object', 'additionalProperties': False, 'required': ['topics'],
              'properties': {'topics': {'type': 'array', 'minItems': 1, 'maxItems': 3,
                                        'items': {'type': 'string', 'enum': categories}}}}
    answer = post_json(GEMMA_URL + '/v1/chat/completions', {
        'messages': [{'role': 'user', 'content': prompt}],
        'max_tokens': 200, 'temperature': 0, 'chat_template_kwargs': {'enable_thinking': False},
        'response_format': {'type': 'json_schema', 'json_schema': {'name': 'topics', 'strict': True, 'schema': schema}},
    }, timeout=600)
    return list(dict.fromkeys(answer_json(answer).get('topics') or []))


# ---------- one post ----------

def analyze(item):
    folder = tempfile.mkdtemp(dir=WORK_DIR)
    try:
        started = time.time()
        src = download(item, folder)
        info = probe(src)
        if not info['has_video']:
            raise NoVideo('the file has no video stream')
        frames = grab_frames(src, folder, info['duration'])
        audio = extract_audio(src, folder) if info['has_audio'] else None
        os.remove(src)  # frames and audio are all that is needed now
        with ThreadPoolExecutor(2) as pool:
            heard = pool.submit(transcribe, audio) if audio else None
            seen = pool.submit(describe, frames)
            scene = seen.result()
            whisper = heard.result() if heard else {}
        summary = (scene.get('summary') or '').strip()
        lines = list(dict.fromkeys(line.strip() for line in scene.get('on_screen_text') or [] if line.strip()))
        transcript = transcript_text(whisper)
        topics = choose_topics(summary, ' '.join(lines), transcript)
        if not item.get('has_thumbnail'):
            middle = frames[len(frames) // 2][1]
            with open(middle, 'rb') as handle:
                api('PUT', f'/api/worker/items/{item["id"]}/thumbnail', enrich.to_jpeg(handle.read()), 'image/jpeg')
        api('POST', f'/api/worker/items/{item["id"]}/analysis', {
            'video_summary': summary, 'on_screen_text': lines, 'transcript': transcript, 'topics': topics,
        })
        log('analyzed:', item['url'], f'{info["duration"]:.0f}s video,', f'{len(frames)} frames,',
            ' / '.join(topics) or '-', f'({time.time() - started:.0f}s)')
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def run_once():
    """Analyze the posts the server lists (up to 5). Returns True when it should come back soon:
    a full batch went through, so older posts are probably waiting. Failures wait for the next cycle."""
    if not enabled():
        return False
    os.makedirs(WORK_DIR, exist_ok=True)
    items = api('GET', '/api/worker/analysis-pending')['items']
    attempts = enrich.load_attempts(STATE_FILE)
    finished = 0
    for item in items:
        id_ = item['id']
        try:
            analyze(item)
            attempts.pop(id_, None)
            finished += 1
        except NoVideo as reason:
            api('POST', f'/api/worker/items/{id_}/analysis', {'status': 'no_video'})
            attempts.pop(id_, None)
            finished += 1
            log('no video:', item['url'], str(reason)[:150])
        except Exception as error:  # downloads and remote services fail in many ways; retry next cycle
            attempts[id_] = attempts.get(id_, 0) + 1
            log('analysis failed:', item['url'], f'(try {attempts[id_]}/{MAX_ATTEMPTS})',
                type(error).__name__, str(error)[:200])
            if attempts[id_] >= MAX_ATTEMPTS:
                try:
                    api('POST', f'/api/worker/items/{id_}/analysis', {'status': 'failed'})
                    attempts.pop(id_, None)
                except Exception as mark_error:
                    log('could not mark as failed:', type(mark_error).__name__, str(mark_error)[:150])
        enrich.save_attempts(attempts, STATE_FILE)
    return len(items) >= 5 and finished == len(items)
