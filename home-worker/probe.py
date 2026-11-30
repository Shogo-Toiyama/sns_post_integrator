"""Check which saved links yt-dlp can really download (low quality, files deleted afterwards).

Usage: python probe.py urls.txt        (one URL per line)
"""
import os
import shutil
import sys
import tempfile
import time
from urllib.parse import urlparse

import yt_dlp

COOKIES_FILE = os.environ.get('COOKIES_FILE')


def classify(message):
    text = message.lower()
    if 'no video' in text or 'there is no video' in text or 'no video could be found' in text:
        return 'no video (photo/text post?)'
    if any(word in text for word in ('login', 'log in', 'cookies', 'private', 'sign in', 'authenticat', 'rate-limit', 'not available')):
        return 'needs login'
    if any(word in text for word in ('403', '429', 'bot', 'captcha', 'blocked')):
        return 'blocked'
    if 'unsupported url' in text:
        return 'unsupported site'
    return 'error'


def probe(url, folder):
    options = {
        'format': 'best[height<=480]/worst',  # single file, so ffmpeg is not needed for this test
        'outtmpl': os.path.join(folder, '%(id)s.%(ext)s'),
        'max_filesize': 40_000_000, 'noplaylist': True, 'quiet': True, 'no_warnings': True,
        'socket_timeout': 20, 'retries': 1, 'cachedir': False, 'noprogress': True,
    }
    if COOKIES_FILE and os.path.exists(COOKIES_FILE):
        options['cookiefile'] = COOKIES_FILE
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=True)
    if info and info.get('entries'):
        info = next((e for e in info['entries'] if e), info)
    files = [os.path.join(folder, name) for name in os.listdir(folder)]
    size = sum(os.path.getsize(f) for f in files)
    if not files:
        return 'skipped', 'nothing downloaded (over the size limit?)'
    return 'OK', f"{info.get('ext')} {info.get('width')}x{info.get('height')} {info.get('duration')}s {size // 1024} KB | title: {(info.get('title') or '')[:40]}"


def main():
    urls = [line.strip() for line in open(sys.argv[1]) if line.strip()]
    rows = []
    for url in urls:
        folder = tempfile.mkdtemp(prefix='probe-')
        try:
            status, detail = probe(url, folder)
        except Exception as error:
            message = str(error).replace('\n', ' ')
            status, detail = classify(message), message[:150]
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        host = (urlparse(url).hostname or '').removeprefix('www.')
        rows.append((host, status, detail, url))
        print(f'[{status}] {host}: {detail}\n    {url}', flush=True)
        time.sleep(2)
    print('\n=== summary ===')
    for host in sorted({r[0] for r in rows}):
        results = [r[1] for r in rows if r[0] == host]
        print(f"{host:28s} {results.count('OK')}/{len(results)} OK   {[s for s in results if s != 'OK']}")


if __name__ == '__main__':
    main()
