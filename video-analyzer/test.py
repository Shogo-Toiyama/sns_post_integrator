"""Final test for the production deployment (deploy.py). Separate from the deployment code.

    python test.py --prime 3      # build snapshots: wake each service 3 times, one at a time
    python test.py videos/        # wake once with /health, then send every video at the same time

Needs video-analyzer/.env: WHISPER_URL, WHISPER_HEALTH_URL, GEMMA_URL, GEMMA_HEALTH_URL, ANALYZER_TOKEN.
"""
import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

HERE = Path(__file__).parent
KEYS = ('WHISPER_URL', 'WHISPER_HEALTH_URL', 'GEMMA_URL', 'GEMMA_HEALTH_URL', 'ANALYZER_TOKEN')
PRICE = {'T4': 0.59, 'A10': 1.10}  # USD per hour, approximate


def load_env():
    env = {}
    for line in (HERE / '.env').read_text().splitlines():
        if '=' in line and not line.lstrip().startswith('#'):
            key, value = line.split('=', 1)
            env[key.strip()] = value.strip()
    missing = [k for k in KEYS if not env.get(k)]
    if missing:
        sys.exit(f'.env に {", ".join(missing)} を設定してください。')
    return env


def health(url, token):
    started = time.time()
    response = requests.get(url, headers={'Authorization': f'Bearer {token}'}, timeout=1200)
    response.raise_for_status()
    if response.json() != {}:
        raise RuntimeError(f'unexpected health response: {response.text[:200]}')
    return round(time.time() - started, 1)


def wake_both(env):
    with ThreadPoolExecutor(2) as pool:
        w = pool.submit(health, env['WHISPER_HEALTH_URL'], env['ANALYZER_TOKEN'])
        g = pool.submit(health, env['GEMMA_HEALTH_URL'], env['ANALYZER_TOKEN'])
        return w.result(), g.result()


def post(url, token, path, **fields):
    started = time.time()
    with open(path, 'rb') as handle:
        response = requests.post(url, headers={'Authorization': f'Bearer {token}'},
                                 files={'file': (path.name, handle, 'video/mp4')}, data=fields, timeout=1800)
    wall = round(time.time() - started, 1)
    if response.status_code != 200:
        return {'error': f'HTTP {response.status_code}: {response.text[:300]}', 'wall_seconds': wall}
    body = response.json()
    body['wall_seconds'] = wall
    return body


def prime(env, rounds):
    print('スナップショット作成のため、1回ずつ起動します（各回のあと、コンテナが止まるのを待ちます）。')
    for index in range(1, rounds + 1):
        w, g = wake_both(env)
        print(f'  {index}回目: Whisper {w}s / Gemma {g}s（起動からHealthが返るまで）', flush=True)
        time.sleep(30)  # containers stop 2 s after the last request; leave a margin


def final(env, paths):
    print('▶ Health で起動を確認中 ...', flush=True)
    w, g = wake_both(env)
    print(f'  起動: Whisper {w}s / Gemma {g}s → {len(paths)}本を同時に送ります', flush=True)
    started = time.time()

    def run(path):
        with ThreadPoolExecutor(2) as pool:
            whisper = pool.submit(post, env['WHISPER_URL'], env['ANALYZER_TOKEN'], path)
            gemma = pool.submit(post, env['GEMMA_URL'], env['ANALYZER_TOKEN'], path)
            return {'file': path.name, 'whisper': whisper.result(), 'gemma': gemma.result()}

    with ThreadPoolExecutor(len(paths)) as pool:
        results = list(pool.map(run, paths))
    total = time.time() - started

    (HERE / 'results').mkdir(exist_ok=True)
    print(f'\n{"file":24} {"長さ":>5} {"Whisper処理/全体":>16} {"Gemma処理/全体":>15} {"起床s":>6} {"JSON":>5} 言語')
    for r in results:
        (HERE / 'results' / f'{Path(r["file"]).stem}.json').write_text(json.dumps(r, ensure_ascii=False, indent=2))
        wh, ge = r['whisper'], r['gemma']
        for name, part in (('whisper', wh), ('gemma', ge)):
            if 'error' in part:
                print(f'  {r["file"]} {name} エラー: {part["error"]}')
        pieces = ge.get('pieces') or []
        parsed = sum(1 for p in pieces if p.get('parsed'))
        print(f'{r["file"][:24]:24} {ge.get("duration", wh.get("duration", 0)):5.0f}s'
              f' {wh.get("processing_time_seconds", "-")!s:>7}/{wh.get("wall_seconds", "-")!s:<7}'
              f' {ge.get("processing_time_seconds", "-")!s:>7}/{ge.get("wall_seconds", "-")!s:<7}'
              f' {ge.get("wake_seconds", "-")!s:>6} {parsed}/{len(pieces):<3} {wh.get("language") or "-"}')
    print(f'\n全体: {total:.0f}秒で{len(paths)}本（Health後に同時送信）。結果は video-analyzer/results/*.json')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('inputs', nargs='*')
    parser.add_argument('--prime', type=int, default=0, help='wake each service this many times, one at a time')
    args = parser.parse_args()
    env = load_env()
    if args.prime:
        prime(env, args.prime)
    paths = []
    for item in args.inputs:
        p = Path(item)
        paths += sorted(f for f in p.iterdir() if f.suffix.lower() in {'.mp4', '.mov', '.webm', '.mkv'}) if p.is_dir() else [p]
    if paths:
        final(env, paths)


if __name__ == '__main__':
    main()
