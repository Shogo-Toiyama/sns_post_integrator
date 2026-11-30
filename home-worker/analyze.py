"""Analyze saved posts: the video when there is one, otherwise the post's images.

Runs on the home server next to enrich.py (which calls run_once every cycle).
For each post the server lists at /api/worker/analysis-pending (up to 5, handled at the same time):
  Video
    1. download it (yt-dlp; Threads from the video URLs the metadata step recorded)
    2. ffmpeg: up to 30 frames spread over the video, and the first 10 minutes of audio
    3. Whisper (audio) and Gemma (frames + prompts/scan.md) at the same time
  Images (a post without a video)
    1. collect the post's images (Threads media, X photos, the thumbnail), up to 10
    2. Gemma (all images at once + prompts/scan_images.md)
  Then Gemma again, text only: categories from prompts/categories.txt (prompts/topics.md),
  and the result goes to the server. A post without its own thumbnail gets a frame or its first image.
Downloaded files are deleted right after. Prompts are read from PROMPTS_DIR on every run,
so editing them needs no rebuild.
"""
import base64
import glob
import html
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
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
PARALLEL = 5               # posts handled at the same time (Modal starts more GPUs as needed)
MAX_FRAMES = 30            # 1 per second up to 30 s, then spread evenly
MAX_IMAGES = 10
FRAME_HEIGHT = 720
AUDIO_SECONDS = 600        # Whisper hears the first 10 minutes
MAX_VIDEO_BYTES = 2_000_000_000
MIN_CONFIDENCE = 0.5       # Whisper lines below this are usually noise ("You" over music)
TOPIC_TRANSCRIPT_CHARS = 3000
# Threads files come from Meta's CDN (the URLs the metadata step recorded, or the embed page).
VIDEO_HOSTS = ('cdninstagram.com', 'fbcdn.net')
IMAGE_HOSTS = enrich.IMAGE_HOSTS + ('truthsocial.com',)
IMAGE_EXTENSIONS = ('jpg', 'jpeg', 'png', 'webp', 'gif')


class NoVideo(Exception):
    """The post has no video (a photo, a text post, a link)."""


def enabled():
    return bool(ANALYZER_TOKEN and WHISPER_URL and GEMMA_URL)


def host_in(url, hosts):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    return parsed.scheme == 'https' and any(host == d or host.endswith('.' + d) for d in hosts)


def video_url_allowed(url):
    return host_in(url, VIDEO_HOSTS)


def fetch(url, limit, timeout=60):
    request = urllib.request.Request(url, headers={'User-Agent': enrich.USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('response is too large')
    return data


# ---------- what the post holds ----------

def threads_media(item):
    """Videos and images of a Threads post. Older posts were saved before the metadata step
    recorded them, so their public embed page is read here instead."""
    if item.get('media_known'):
        return item.get('videos') or [], item.get('images') or []
    if not allowed(item['url']):
        return [], []
    request = urllib.request.Request(item['url'], headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(request, timeout=30) as response:
        post_url = response.geturl()  # share links redirect to /@user/post/<code>
    match = re.search(r'https://www\.threads\.(?:com|net)/@[^/]+/post/[\w-]+', post_url)
    if not match:
        return [], []
    page = fetch(match.group(0) + '/embed', 3_000_000, 30).decode('utf-8', 'replace')
    # Photos and videos are <img>/<video> tags; a link card's picture is a CSS background image.
    found = [html.unescape(url) for url in re.findall(r'(?:src|href)="(https://[^"]+)"', page)]
    found += [html.unescape(url.strip('\'"')) for url in re.findall(r'background-image:\s*url\(([^)]+)\)', page)]
    videos = [url for url in found if video_url_allowed(url) and '.mp4' in url]
    # Post images only: "-15" in the path is post media, "-19" a profile picture.
    images = [url for url in found if host_in(url, VIDEO_HOSTS) and re.search(r'/t51\.[\w.]*-15/', url) and '.mp4' not in url]
    return list(dict.fromkeys(videos)), list(dict.fromkeys(images))


def x_post(url):
    """Photos and text of an X post, from the public data X serves for embedded posts."""
    match = re.search(r'/status(?:es)?/(\d+)', url)
    if not match:
        return [], ''
    id_ = match.group(1)
    number = (int(id_) / 1e15) * math.pi  # the token embedded posts use (react-tweet)
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    whole, fraction = int(number), number - int(number)
    text = ''
    while True:
        text = digits[whole % 36] + text
        whole //= 36
        if not whole:
            break
    text += '.'
    for _ in range(12):
        fraction *= 36
        text += digits[int(fraction)]
        fraction -= int(fraction)
        if not fraction:
            break
    token = re.sub(r'0+|\.', '', text)
    data = json.loads(fetch(f'https://cdn.syndication.twimg.com/tweet-result?id={id_}&token={token}&lang=ja', 2_000_000, 30))
    photos = [photo['url'] for photo in data.get('photos') or [] if isinstance(photo.get('url'), str)]
    return photos, data.get('text') or ''


def collect_images(item, extra_text):
    """Image URLs of the post, in post order (at most MAX_IMAGES)."""
    urls = []
    if item['platform'] == 'Threads':
        urls += threads_media(item)[1]
    elif item['platform'] == 'X':
        try:
            photos, text = x_post(item['url'])
            urls += photos
            if text:
                extra_text.append(text)
        except Exception as error:
            log('x photos unavailable:', item['url'], type(error).__name__, str(error)[:120])
    else:
        urls += item.get('images') or []
    thumbnail = item.get('thumbnail')
    if not urls and thumbnail:  # the thumbnail is usually the first image again; use it only alone
        urls.append(enrich.API_URL + thumbnail if thumbnail.startswith('/api/thumbs/') else thumbnail)
    allowed_urls = [url for url in urls if url.startswith(enrich.API_URL + '/api/thumbs/') or host_in(url, IMAGE_HOSTS)]
    return list(dict.fromkeys(allowed_urls))[:MAX_IMAGES]


# ---------- download ----------

def download(item, folder):
    if item['platform'] == 'Threads':
        return download_threads(item, folder)
    if not allowed(item['url']):
        raise NoVideo('site not allowed')
    if item['platform'] == 'YouTube' and urlparse(item['url']).path.startswith('/post/'):
        raise NoVideo('a YouTube community post')
    import yt_dlp
    options = {
        'quiet': True, 'no_warnings': True, 'noprogress': True, 'noplaylist': True, 'socket_timeout': 30,
        'retries': 2, 'cachedir': False, 'outtmpl': os.path.join(folder, 'video.%(ext)s'),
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
            if re.search(r'no video|no media', str(error), re.I):
                raise NoVideo(str(error)[:200])
            raise
        except IndexError:
            # yt-dlp's Truth Social reader breaks on posts without any media attachment.
            if item['platform'] == 'Truth Social':
                raise NoVideo('no media attachment')
            raise
        if info and info.get('entries'):
            info = next((entry for entry in info['entries'] if entry), None)
        info = info or {}
        formats = info.get('formats') or []
        if not formats and info.get('ext') in IMAGE_EXTENSIONS and isinstance(info.get('url'), str):
            # A photo post (Truth Social gives the image itself): analyze it as an image.
            item.setdefault('images', []).append(info['url'])
            raise NoVideo('a photo post')
        # vcodec "none" means audio only; a missing vcodec (LinkedIn and others) may well be video.
        if formats and all(f.get('vcodec') == 'none' for f in formats):
            raise NoVideo('only audio')
        if not formats and not info.get('url'):
            raise NoVideo('nothing to download')
        ydl.process_info(info)
    files = [path for path in glob.glob(os.path.join(folder, 'video.*')) if not path.endswith(('.part', '.ytdl'))]
    if not files:
        raise RuntimeError('download produced no file')
    return files[0]


def download_threads(item, folder):
    urls = [url for url in threads_media(item)[0] if video_url_allowed(url)]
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


def image_part(path):
    with open(path, 'rb') as handle:
        return {'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,' + base64.b64encode(handle.read()).decode()}}


def ask_gemma(content, prompt_name):
    schema = json.loads(read_prompt('scan.schema.json'))
    answer = post_json(GEMMA_URL + '/v1/chat/completions', {
        'messages': [{'role': 'user', 'content': content + [{'type': 'text', 'text': read_prompt(prompt_name)}]}],
        'max_tokens': 1000, 'temperature': 0, 'chat_template_kwargs': {'enable_thinking': False},
        'response_format': {'type': 'json_schema', 'json_schema': {'name': 'result', 'strict': True, 'schema': schema}},
    })
    return answer_json(answer)


def describe(frames):
    """Step 1 for a video: frames with their time labels."""
    content = []
    for at, path in frames:
        second = int(at)
        content += [{'type': 'text', 'text': f'{second // 60}:{second % 60:02d}'}, image_part(path)]
    return ask_gemma(content, 'scan.md')


def describe_images(paths):
    """Step 1 for a post without a video: all its images at once, in post order."""
    content = []
    for index, path in enumerate(paths, 1):
        content += [{'type': 'text', 'text': f'画像{index}'}, image_part(path)]
    return ask_gemma(content, 'scan_images.md')


def transcript_text(whisper, limit=None):
    lines = [s['text'].strip() for s in whisper.get('segments') or [] if (s.get('confidence') or 0) >= MIN_CONFIDENCE]
    text = ' '.join(line for line in lines if line)
    return text[:limit] if limit else text


def choose_topics(summary, on_screen, transcript, post_text=''):
    """Step 2: text only, so the summary is not rewritten from the narration."""
    categories = [line.strip() for line in read_prompt('categories.txt').splitlines() if line.strip()]
    prompt = (read_prompt('topics.md')
              .replace('{CATEGORIES}', '\n'.join(categories))
              .replace('{SUMMARY}', summary or '（なし）')
              .replace('{ON_SCREEN}', on_screen or '（なし）')
              .replace('{TRANSCRIPT}', transcript[:TOPIC_TRANSCRIPT_CHARS] or '（なし）')
              .replace('{POST_TEXT}', post_text[:2000] or '（なし）'))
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

def analyze_video(item, folder):
    src = download(item, folder)
    info = probe(src)
    if not info['has_video'] or info['duration'] < 0.5:  # a still image comes back as a 0.04 s "video"
        raise NoVideo('the file has no video stream')
    frames = grab_frames(src, folder, info['duration'])
    audio = extract_audio(src, folder) if info['has_audio'] else None
    os.remove(src)  # frames and audio are all that is needed now
    with ThreadPoolExecutor(2) as pool:
        heard = pool.submit(transcribe, audio) if audio else None
        seen = pool.submit(describe, frames)
        scene = seen.result()
        whisper = heard.result() if heard else {}
    return scene, transcript_text(whisper), frames[len(frames) // 2][1], f'{info["duration"]:.0f}s video, {len(frames)} frames'


def analyze_images(item, folder, extra_text):
    urls = collect_images(item, extra_text)
    paths = []
    for index, url in enumerate(urls):
        try:
            path = os.path.join(folder, f'i{index:02d}.jpg')
            with open(path, 'wb') as handle:
                handle.write(enrich.to_jpeg(fetch(url, enrich.MAX_IMAGE_DOWNLOAD, 30)))
            paths.append(path)
        except Exception as error:
            log('image skipped:', url[:80], type(error).__name__, str(error)[:100])
    if not paths:
        raise NoVideo('no video and no images')
    return describe_images(paths), '', paths[0], f'{len(paths)} images'


def analyze(item):
    folder = tempfile.mkdtemp(dir=WORK_DIR)
    try:
        started = time.time()
        extra_text = []
        kind = 'video'
        try:
            scene, transcript, cover, what = analyze_video(item, folder)
        except NoVideo as reason:
            log('no video, trying images:', item['url'], str(reason)[:120])
            kind = 'images'
            scene, transcript, cover, what = analyze_images(item, folder, extra_text)
        summary = (scene.get('summary') or '').strip()
        lines = list(dict.fromkeys(line.strip() for line in scene.get('on_screen_text') or [] if line.strip()))
        post_text = '\n'.join([item.get('text') or ''] + extra_text).strip()
        topics = choose_topics(summary, ' '.join(lines), transcript, post_text)
        if not item.get('has_thumbnail'):
            with open(cover, 'rb') as handle:
                api('PUT', f'/api/worker/items/{item["id"]}/thumbnail', enrich.to_jpeg(handle.read()), 'image/jpeg')
        api('POST', f'/api/worker/items/{item["id"]}/analysis', {
            'kind': kind, 'video_summary': summary, 'on_screen_text': lines, 'transcript': transcript, 'topics': topics,
        })
        log('analyzed:', item['url'], what + ',', ' / '.join(topics) or '-', f'({time.time() - started:.0f}s)')
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def handle(item, attempts, lock):
    """Returns True when the post is finished (analyzed, or has nothing to analyze)."""
    id_ = item['id']
    try:
        analyze(item)
        outcome = True
    except NoVideo as reason:
        api('POST', f'/api/worker/items/{id_}/analysis', {'status': 'no_video'})
        log('nothing to analyze:', item['url'], str(reason)[:150])
        outcome = True
    except Exception as error:  # downloads and remote services fail in many ways; retry next cycle
        with lock:
            attempts[id_] = attempts.get(id_, 0) + 1
            tries = attempts[id_]
        log('analysis failed:', item['url'], f'(try {tries}/{MAX_ATTEMPTS})', type(error).__name__, str(error)[:200])
        if tries < MAX_ATTEMPTS:
            return False
        try:
            api('POST', f'/api/worker/items/{id_}/analysis', {'status': 'failed'})
        except Exception as mark_error:
            log('could not mark as failed:', type(mark_error).__name__, str(mark_error)[:150])
            return False
        outcome = False
    with lock:
        attempts.pop(id_, None)
    return outcome


def run_once():
    """Analyze the posts the server lists (up to 5, at the same time). Returns True when it should come
    back soon: a full batch went through, so older posts are probably waiting. Failures wait for the next cycle."""
    if not enabled():
        return False
    os.makedirs(WORK_DIR, exist_ok=True)
    items = api('GET', '/api/worker/analysis-pending')['items']
    if not items:
        return False
    attempts = enrich.load_attempts(STATE_FILE)
    lock = threading.Lock()
    with ThreadPoolExecutor(PARALLEL) as pool:
        finished = list(pool.map(lambda item: handle(item, attempts, lock), items))
    enrich.save_attempts(attempts, STATE_FILE)
    return len(items) >= 5 and all(finished)
