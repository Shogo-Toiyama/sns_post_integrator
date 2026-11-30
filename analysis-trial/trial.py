"""Trial client: send videos to the deployed Whisper + Gemma endpoints and record the results.

Usage:
    python trial.py videos/                      # every video file in a folder
    python trial.py clip1.mp4 clip2.mp4          # files
    python trial.py --url https://vt.tiktok.com/xxxx/   # download with yt-dlp first (low quality)

Needs analysis-trial/.env with WHISPER_URL, GEMMA_URL, TRIAL_TOKEN (see README.md).
Results go to results/<name>.json and a table is printed at the end.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

HERE = Path(__file__).parent
VIDEO_SUFFIXES = {'.mp4', '.mov', '.m4v', '.webm', '.mkv'}
# Approximate Modal prices in USD per hour (billed per second); check modal.com/pricing.
GPU_PRICE = {'T4': 0.59, 'L4': 0.80, 'A10': 1.10, 'L40S': 1.95, 'A100': 2.50}


def load_env():
    env = dict(os.environ)
    path = HERE / '.env'
    if path.exists():
        for line in path.read_text().splitlines():
            if '=' in line and not line.lstrip().startswith('#'):
                key, value = line.split('=', 1)
                env.setdefault(key.strip(), value.strip())
    missing = [k for k in ('WHISPER_URL', 'GEMMA_URL', 'TRIAL_TOKEN') if not env.get(k)]
    if missing:
        sys.exit(f'.env に {", ".join(missing)} を設定してください（README.md を参照）。')
    return env


def download(url, folder):
    """Low-quality single-file download with yt-dlp (no ffmpeg needed)."""
    out = subprocess.run(
        ['yt-dlp', '--no-warnings', '-f', 'best[height<=480]/worst', '--max-filesize', '60M',
         '--no-playlist', '-o', str(Path(folder) / '%(id)s.%(ext)s'), '--print', 'after_move:filepath', url],
        capture_output=True, text=True,
    )
    path = out.stdout.strip().splitlines()[-1] if out.stdout.strip() else ''
    if out.returncode != 0 or not path:
        sys.exit(f'ダウンロードに失敗しました: {url}\n{out.stderr[-300:]}')
    return Path(path)


def call(url, token, path, **fields):
    started = time.time()
    with open(path, 'rb') as handle:
        response = requests.post(
            url, headers={'Authorization': f'Bearer {token}'},
            files={'file': (Path(path).name, handle, 'video/mp4')}, data=fields, timeout=1200,
        )
    wall = round(time.time() - started, 2)
    if response.status_code != 200:
        return {'error': f'HTTP {response.status_code}: {response.text[:300]}', 'wall_seconds': wall}
    body = response.json()
    body['wall_seconds'] = wall
    return body


def analyze(path, env, skip_whisper=False, scene_seconds=5):
    with ThreadPoolExecutor(max_workers=2) as pool:
        whisper = None if skip_whisper else pool.submit(call, env['WHISPER_URL'], env['TRIAL_TOKEN'], path)
        gemma = pool.submit(call, env['GEMMA_URL'], env['TRIAL_TOKEN'], path, scene_seconds=scene_seconds)
        return {'file': Path(path).name, 'whisper': whisper.result() if whisper else {}, 'gemma': gemma.result()}


def row(result):
    w, g = result['whisper'], result['gemma']
    pieces = g.get('pieces') or []
    parsed = sum(1 for p in pieces if p.get('parsed'))
    cost = (w.get('wall_seconds', 0) * GPU_PRICE['T4'] + g.get('wall_seconds', 0) * GPU_PRICE.get(g.get('gpu', 'A10'), 1.10)) / 3600
    return [
        result['file'][:22],
        f"{g.get('duration', w.get('duration', 0)):.0f}s",
        f"{w.get('processing_time_seconds', '-')}/{w.get('wall_seconds', '-')}",
        f"{g.get('processing_time_seconds', '-')}/{g.get('wall_seconds', '-')}",
        f"{g.get('peak_gpu_gb', '-')}",
        f"{parsed}/{len(pieces)}",
        f"${cost:.4f}",
        w.get('language') or ('(音声なし)' if w.get('has_audio') is False else '-'),
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('inputs', nargs='*')
    parser.add_argument('--url', action='append', default=[])
    parser.add_argument('--gemma-url', help='use this Gemma endpoint instead of GEMMA_URL in .env')
    parser.add_argument('--skip-whisper', action='store_true', help='send to Gemma only')
    parser.add_argument('--concurrency', type=int, default=1, help='send this many videos at the same time')
    parser.add_argument('--scene-seconds', type=int, default=5, help='scene description interval (2-15 s)')
    parser.add_argument('--tag', default='', help='added to result file names (e.g. vllm)')
    args = parser.parse_args()
    env = load_env()
    if args.gemma_url:
        env['GEMMA_URL'] = args.gemma_url

    temp = tempfile.TemporaryDirectory()
    paths = []
    for item in args.inputs:
        p = Path(item)
        paths += sorted(f for f in p.iterdir() if f.suffix.lower() in VIDEO_SUFFIXES) if p.is_dir() else [p]
    paths += [download(url, temp.name) for url in args.url]
    if not paths:
        sys.exit('動画のファイル、フォルダ、または --url を指定してください。')

    (HERE / 'results').mkdir(exist_ok=True)
    suffix = f'.{args.tag}' if args.tag else ''

    def run(path):
        print(f'▶ {path.name} ...', flush=True)
        result = analyze(path, env, args.skip_whisper, args.scene_seconds)
        (HERE / 'results' / f'{path.stem}{suffix}.json').write_text(json.dumps(result, ensure_ascii=False, indent=2))
        for name in ('whisper', 'gemma'):
            if 'error' in result.get(name, {}):
                print(f'   {path.name} {name} エラー: {result[name]["error"]}')
        return result

    batch_started = time.time()
    with ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as pool:
        results = list(pool.map(run, paths))
    batch_seconds = time.time() - batch_started
    rows = [row(r) for r in results]

    header = ['file', 'length', 'whisper(処理/全体s)', 'gemma(処理/全体s)', 'GPU GB', 'JSON解析', '費用目安', '言語']
    widths = [max(len(str(r[i])) for r in [header] + rows) for i in range(len(header))]
    print()
    for r in [header] + rows:
        print('  '.join(str(c).ljust(w) for c, w in zip(r, widths)))
    gpu = next((r['gemma'].get('gpu') for r in results if r['gemma'].get('gpu')), 'A10')
    gemma_total = sum(1 for r in results if 'error' not in r['gemma'])
    if gemma_total:
        gemma_cost = batch_seconds * GPU_PRICE.get(gpu, 1.10) / 3600
        print(f'\nGemma {gpu}: 全体 {batch_seconds:.0f}秒で{gemma_total}本（同時{args.concurrency}本）'
              f' → 1本あたり {batch_seconds / gemma_total:.0f}秒、約${gemma_cost / gemma_total:.4f}'
              f'（起動を含む。GPU料金だけの概算）')
    print('\n"処理"はモデルの実行時間、"全体"は起動待ちを含む待ち時間です。差が起動時間の目安です。')
    print('結果の中身は analysis-trial/results/*.json にあります。')


if __name__ == '__main__':
    main()
