"""Fill in titles and thumbnails that the cloud service could not fetch.

Runs on a home server (home IP addresses are blocked far less often than cloud ones).
This file only reads metadata with yt-dlp. Video analysis (which does download videos,
then deletes them) is in analyze.py and runs in the same loop when it is configured.
"""
import io
import json
import os
import sys
import time
import urllib.request
from urllib.parse import urlparse

API_URL = os.environ.get('API_URL', '').rstrip('/')
WORKER_TOKEN = os.environ.get('WORKER_TOKEN', '').strip()
INTERVAL = int(os.environ.get('INTERVAL_SECONDS', '300'))
STATE_FILE = os.environ.get('STATE_FILE', '/data/attempts.json')
COOKIES_FILE = os.environ.get('COOKIES_FILE')
MAX_ATTEMPTS = 3
MAX_IMAGE_DOWNLOAD = 8_000_000
MAX_UPLOAD = 650_000  # the server accepts up to 700,000 bytes
# yt-dlp will fetch any URL it is given, so only sites we expect are allowed. This keeps a
# saved link from making this machine contact other devices on the home network.
ALLOWED_HOSTS = (
    'youtube.com', 'youtu.be', 'tiktok.com', 'instagram.com', 'x.com', 'twitter.com',
    'facebook.com', 'fb.watch', 'threads.net', 'threads.com', 'linkedin.com', 'lnkd.in', 'truthsocial.com',
)
USER_AGENT = 'sns-home-worker/1.0'
# Image hosts whose thumbnail URLs the cloud service already saw; a URL from anywhere else is not fetched.
IMAGE_HOSTS = (
    'ytimg.com', 'twimg.com', 'fbcdn.net', 'cdninstagram.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'licdn.com',
)


def log(*parts):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *parts, flush=True)


def allowed(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    return parsed.scheme == 'https' and any(host == d or host.endswith('.' + d) for d in ALLOWED_HOSTS)


def api(method, path, body=None, content_type='application/json'):
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode('utf-8')
    request = urllib.request.Request(API_URL + path, data=data, method=method, headers={
        'Authorization': 'Bearer ' + WORKER_TOKEN,
        'User-Agent': USER_AGENT,
        **({'Content-Type': content_type} if data is not None else {}),
    })
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read() or b'{}')


def extract(url):
    import yt_dlp
    options = {
        'skip_download': True, 'quiet': True, 'no_warnings': True, 'noplaylist': True,
        'socket_timeout': 20, 'retries': 1, 'cachedir': False,
    }
    if COOKIES_FILE and os.path.exists(COOKIES_FILE):
        options['cookiefile'] = COOKIES_FILE
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=False)
    if info and info.get('entries'):
        info = next((entry for entry in info['entries'] if entry), info)
    return info or {}


def pick_thumbnail(info):
    candidates = [t for t in (info.get('thumbnails') or []) if t.get('url', '').startswith('https://')]
    candidates.sort(key=lambda t: (t.get('preference') or 0, (t.get('width') or 0) * (t.get('height') or 0)))
    best = candidates[-1]['url'] if candidates else None
    top = info.get('thumbnail')
    return top if isinstance(top, str) and top.startswith('https://') else best


def download_image(url):
    if not url.startswith('https://'):
        raise ValueError('thumbnail is not https')
    request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        data = response.read(MAX_IMAGE_DOWNLOAD + 1)
    if len(data) > MAX_IMAGE_DOWNLOAD:
        raise ValueError('thumbnail is too large')
    return data


def image_allowed(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host == 'static.licdn.com':  # LinkedIn site assets, such as the "Posted on LinkedIn" placeholder
        return False
    return parsed.scheme == 'https' and any(host == d or host.endswith('.' + d) for d in IMAGE_HOSTS)


def store_thumbnail(id_, url):
    api('PUT', f'/api/worker/items/{id_}/thumbnail', to_jpeg(download_image(url)), 'image/jpeg')


def to_jpeg(data):
    from PIL import Image, ImageOps
    Image.MAX_IMAGE_PIXELS = 50_000_000
    image = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
    if image.mode in ('RGBA', 'LA', 'P'):
        image = image.convert('RGBA')
        flat = Image.new('RGB', image.size, 'white')
        flat.paste(image, mask=image.getchannel('A'))
        image = flat
    else:
        image = image.convert('RGB')
    image.thumbnail((720, 1280))  # only ever shrinks
    for quality in (85, 75, 65, 55, 45):
        buffer = io.BytesIO()
        image.save(buffer, 'JPEG', quality=quality, optimize=True)
        if buffer.tell() <= MAX_UPLOAD:
            return buffer.getvalue()
    raise ValueError('image stays too large')


def clean(value, size):
    return value.strip()[:size] if isinstance(value, str) and value.strip() else None


def load_attempts(path=STATE_FILE):
    try:
        with open(path) as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return {}


def save_attempts(attempts, path=STATE_FILE):
    temporary = path + '.tmp'
    with open(temporary, 'w') as handle:
        json.dump(attempts, handle)
    os.replace(temporary, path)


def process(item, attempts):
    """Try to fill in one post. A post is marked done on the server only when it is complete,
    or after MAX_ATTEMPTS tries, so a hopeless link cannot block the queue."""
    id_ = item['id']
    fields = {}
    stored = False
    if not allowed(item['url']):
        log('skip (site not allowed):', item['url'])
        attempts[id_] = MAX_ATTEMPTS
    else:
        # Copy the cloud service's thumbnail first: its signed URL is freshest right after saving,
        # and this works even for sites yt-dlp does not support (such as Threads).
        image_url = item.get('thumbnail_url')
        if image_url and image_allowed(image_url):
            try:
                store_thumbnail(id_, image_url)
                stored = True
            except Exception as error:
                log('thumbnail copy failed:', item['url'], type(error).__name__, str(error)[:150])
        need_title = not item['has_title']
        need_thumbnail = not item['has_thumbnail'] and not stored
        if need_title or need_thumbnail:
            try:
                info = extract(item['url'])
                if need_title:
                    title, summary = clean(info.get('title'), 300), clean(info.get('description'), 5000)
                    if title:
                        fields['title'] = title
                    if summary:
                        fields['summary'] = summary
                if need_thumbnail:
                    url = pick_thumbnail(info)
                    if url:
                        store_thumbnail(id_, url)
                        stored = True
            except Exception as error:  # yt-dlp and the network fail in many ways; just retry later
                log('failed:', item['url'], type(error).__name__, str(error)[:200])
        attempts[id_] = attempts.get(id_, 0) + 1

    missing = (not item['has_thumbnail'] and not stored) or (not item['has_title'] and 'title' not in fields)
    if not missing or attempts[id_] >= MAX_ATTEMPTS:
        api('POST', f'/api/worker/items/{id_}', fields)
        attempts.pop(id_, None)
        log('done:', item['url'], 'title' if 'title' in fields else '-', 'thumbnail' if stored else '-')


def run_once():
    items = api('GET', '/api/worker/pending')['items']
    attempts = load_attempts()
    for item in items:
        try:
            process(item, attempts)
        except Exception as error:
            log('error:', item.get('url'), type(error).__name__, str(error)[:200])
        save_attempts(attempts)
        time.sleep(3)  # be gentle with the sites
    return len(items)


def main():
    if not API_URL or not WORKER_TOKEN:
        sys.exit('API_URL と WORKER_TOKEN を設定してください。')
    import analyze  # here, not at the top: analyze imports this module
    log('started; checking every', INTERVAL, 'seconds;',
        'video analysis on' if analyze.enabled() else 'video analysis off (set ANALYZER_TOKEN, WHISPER_URL, GEMMA_URL)')
    while True:
        busy = False
        try:
            busy = run_once() >= 10
        except Exception as error:
            log('check failed:', type(error).__name__, str(error)[:200])
        try:
            # The server lists up to 5 posts at a time; come back soon while older posts remain.
            busy = analyze.run_once() or busy
        except Exception as error:
            log('analysis check failed:', type(error).__name__, str(error)[:200])
        try:
            # Search vectors for new, changed and older posts (made by the server; 20 per call).
            made = api('POST', '/api/worker/vectors', {})
            if made.get('updated'):
                log('search vectors:', made['updated'], 'made,', made.get('remaining', 0), 'left')
            busy = made.get('remaining', 0) > 0 or busy
        except Exception as error:
            log('vector check failed:', type(error).__name__, str(error)[:200])
        time.sleep(10 if busy else INTERVAL)


if __name__ == '__main__':
    main()
