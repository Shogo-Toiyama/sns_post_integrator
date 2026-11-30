"""Final test for the production deployment (deploy.py). Separate from the deployment code.

    python test.py --prime 3      # build snapshots: wake each service 3 times, one at a time
    python test.py videos/        # wake once with /health, then send every video at the same time
    python test.py videos/ --prompt prompts/scan.md --schema prompts/scan.schema.json --penalty 0.3
    python test.py --reuse videos/  # step 2 only (topics), from the saved results; no video is sent

Step 1: Whisper and Gemma (video -> summary) at the same time. Step 2: Gemma again, text only
(summary + on-screen text + transcript -> categories from prompts/categories.txt, prompt prompts/topics.md).

The prompt and schema are read from files and sent with each request: edit prompts/ and run again,
no redeploy needed. Post-processing is in postprocess.py (also not deployed).

Needs video-analyzer/.env: WHISPER_URL, WHISPER_HEALTH_URL, GEMMA_URL (the API base URL), ANALYZER_TOKEN.
Gemma is called like any OpenAI-compatible chat API; the video goes in as a video_url part.
"""
import argparse
import base64
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

from postprocess import merge

HERE = Path(__file__).parent
KEYS = ('WHISPER_URL', 'WHISPER_HEALTH_URL', 'GEMMA_URL', 'ANALYZER_TOKEN')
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
        g = pool.submit(health, env['GEMMA_URL'].rstrip('/') + '/health', env['ANALYZER_TOKEN'])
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


def parse(text):
    try:
        return json.loads(text.strip().removeprefix('```json').strip('`').strip())
    except ValueError:
        return None


def gemma(url, token, path, prompt, schema, max_frames, thinking, **settings):
    """One OpenAI-style chat request: the video (as frames) + the prompt."""
    video = base64.b64encode(path.read_bytes()).decode()
    body = {
        'messages': [{'role': 'user', 'content': [
            {'type': 'video_url', 'video_url': {'url': f'data:video/mp4;base64,{video}'}, 'max_frames': max_frames},
            {'type': 'text', 'text': prompt},
        ]}],
        'chat_template_kwargs': {'enable_thinking': thinking},
        **settings,
    }
    if schema:
        body['response_format'] = {'type': 'json_schema', 'json_schema': {'name': 'result', 'strict': True, 'schema': schema}}
    started = time.time()
    response = requests.post(url.rstrip('/') + '/v1/chat/completions', headers={'Authorization': f'Bearer {token}'},
                             json=body, timeout=1800)
    wall = round(time.time() - started, 1)
    if response.status_code != 200:
        return {'error': f'HTTP {response.status_code}: {response.text[:300]}', 'wall_seconds': wall}
    answer = response.json()
    message = answer['choices'][0]['message']
    text = (message.get('content') or '').strip()
    piece = {'offset': 0, 'text': text, 'parsed': parse(text),
             'thinking': message.get('reasoning_content') or message.get('reasoning') or '',
             'input_tokens': answer['usage']['prompt_tokens'], 'output_tokens': answer['usage']['completion_tokens']}
    video_info = answer.get('video') or {}
    return {'duration': video_info.get('duration', 0), 'video': video_info, 'pieces': [piece],
            'wake_seconds': answer['server']['wake_seconds'],
            'processing_time_seconds': answer['server']['processing_seconds'], 'wall_seconds': wall}


TRANSCRIPT_CHARS = 3000   # the topic step only needs the gist
MIN_CONFIDENCE = 0.5      # Whisper lines below this are usually noise ("You", "Thank you" over music)


def transcript_text(whisper):
    lines = [s['text'].strip() for s in whisper.get('segments') or [] if (s.get('confidence') or 0) >= MIN_CONFIDENCE]
    return ' '.join(lines)[:TRANSCRIPT_CHARS]


def choose_topics(env, record):
    """Step 2: pick categories from the summary + on-screen text + transcript (text only, no video)."""
    categories = [c.strip() for c in (HERE / 'prompts' / 'categories.txt').read_text().splitlines() if c.strip()]
    merged = record.get('merged') or {}
    prompt = ((HERE / 'prompts' / 'topics.md').read_text()
              .replace('{CATEGORIES}', '\n'.join(categories))
              .replace('{SUMMARY}', merged.get('summary') or '（なし）')
              .replace('{ON_SCREEN}', merged.get('on_screen_joined') or '（なし）')
              .replace('{TRANSCRIPT}', transcript_text(record.get('whisper') or {}) or '（なし）')
              .replace('{POST_TEXT}', '（なし）'))
    schema = {'type': 'object', 'additionalProperties': False, 'required': ['topics'],
              'properties': {'topics': {'type': 'array', 'minItems': 1, 'maxItems': 3,
                                        'items': {'type': 'string', 'enum': categories}}}}
    body = {'messages': [{'role': 'user', 'content': prompt}], 'max_tokens': 200, 'temperature': 0,
            'chat_template_kwargs': {'enable_thinking': False},
            'response_format': {'type': 'json_schema', 'json_schema': {'name': 'topics', 'strict': True, 'schema': schema}}}
    started = time.time()
    response = requests.post(env['GEMMA_URL'].rstrip('/') + '/v1/chat/completions',
                             headers={'Authorization': f'Bearer {env["ANALYZER_TOKEN"]}'}, json=body, timeout=600)
    wall = round(time.time() - started, 1)
    if response.status_code != 200:
        return {'error': f'HTTP {response.status_code}: {response.text[:300]}', 'wall_seconds': wall}
    answer = response.json()
    parsed = parse(answer['choices'][0]['message'].get('content') or '') or {}
    topics = list(dict.fromkeys(parsed.get('topics') or []))  # drop repeats, keep order
    return {'topics': topics, 'input_tokens': answer['usage']['prompt_tokens'],
            'processing_seconds': answer['server']['processing_seconds'], 'wall_seconds': wall}


def reuse(env, paths, tag=''):
    """Run only step 2 on saved results (no video is sent again)."""
    files = [HERE / 'results' / f'{p.stem}{tag}.json' for p in paths]
    records = [json.loads(f.read_text()) for f in files]
    with ThreadPoolExecutor(len(records)) as pool:
        answers = list(pool.map(lambda r: choose_topics(env, r), records))
    for f, r, a in zip(files, records, answers):
        r['topics'] = a
        f.write_text(json.dumps(r, ensure_ascii=False, indent=2))
        print(f'{r["file"][:24]:24} {a.get("wall_seconds", "-")!s:>5}s  {a.get("error") or " / ".join(a["topics"])}')


def prime(env, rounds):
    print('スナップショット作成のため、1回ずつ起動します（各回のあと、コンテナが止まるのを待ちます）。')
    for index in range(1, rounds + 1):
        w, g = wake_both(env)
        print(f'  {index}回目: Whisper {w}s / Gemma {g}s（起動からHealthが返るまで）', flush=True)
        time.sleep(30)  # containers stop 2 s after the last request; leave a margin


def final(env, paths, options, tag='', skip_health=False):
    if skip_health:
        print(f'▶ Health なしで {len(paths)}本を同時に送ります（起動待ちも全体時間に入ります）', flush=True)
    else:
        print('▶ Health で起動を確認中 ...', flush=True)
        w, g = wake_both(env)
        print(f'  起動: Whisper {w}s / Gemma {g}s → {len(paths)}本を同時に送ります', flush=True)
    started = time.time()

    def run(path):
        with ThreadPoolExecutor(2) as pool:
            whisper = pool.submit(post, env['WHISPER_URL'], env['ANALYZER_TOKEN'], path)
            gemma_job = pool.submit(gemma, env['GEMMA_URL'], env['ANALYZER_TOKEN'], path, **options)
            record = {'file': path.name, 'whisper': whisper.result(), 'gemma': gemma_job.result()}
        # Step 2 right away, while the Gemma container is still awake.
        pieces = record['gemma'].get('pieces') or []
        record['merged'] = merge(pieces) if pieces else {'summary': '', 'scenes': [], 'on_screen_text': []}
        record['topics'] = choose_topics(env, record) if record['merged'].get('summary') else {'error': 'no summary'}
        return record

    with ThreadPoolExecutor(len(paths)) as pool:
        results = list(pool.map(run, paths))
    total = time.time() - started

    (HERE / 'results').mkdir(exist_ok=True)
    print(f'\n{"file":24} {"長さ":>5} {"Whisper処理/全体":>16} {"Gemma処理/全体":>15} {"起床s":>6} {"JSON":>5} {"要約字":>5} {"文字":>4} {"入力tok":>7} {"出力tok":>7} 言語')
    for r in results:
        (HERE / 'results' / f'{Path(r["file"]).stem}{tag}.json').write_text(json.dumps(r, ensure_ascii=False, indent=2))
        wh, ge = r['whisper'], r['gemma']
        for name, part in (('whisper', wh), ('gemma', ge)):
            if 'error' in part:
                print(f'  {r["file"]} {name} エラー: {part["error"]}')
        pieces = ge.get('pieces') or []
        parsed = sum(1 for p in pieces if p.get('parsed'))
        merged = r['merged']
        (HERE / 'results' / f'{Path(r["file"]).stem}{tag}.json').write_text(json.dumps(r, ensure_ascii=False, indent=2))
        print(f'{r["file"][:24]:24} {ge.get("duration", wh.get("duration", 0)):5.0f}s'
              f' {wh.get("processing_time_seconds", "-")!s:>7}/{wh.get("wall_seconds", "-")!s:<7}'
              f' {ge.get("processing_time_seconds", "-")!s:>7}/{ge.get("wall_seconds", "-")!s:<7}'
              f' {ge.get("wake_seconds", "-")!s:>6} {parsed}/{len(pieces):<3}'
              f' {len(merged["summary"]):>5} {len(merged["on_screen_text"]):>4}'
              f' {sum(p.get("input_tokens", 0) for p in pieces):>7} {sum(p.get("output_tokens", 0) for p in pieces):>7}'
              f' {wh.get("language") or "-"}  {r["topics"].get("error") or " / ".join(r["topics"]["topics"])}')
    print(f'\n全体: {total:.0f}秒で{len(paths)}本（Health後に同時送信）。結果は video-analyzer/results/*.json')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('inputs', nargs='*')
    parser.add_argument('--prime', type=int, default=0, help='wake each service this many times, one at a time')
    parser.add_argument('--prompt', default=str(HERE / 'prompts' / 'scan.md'))
    parser.add_argument('--schema', default=str(HERE / 'prompts' / 'scan.schema.json'),
                        help="JSON Schema file; use 'none' to let the model answer freely")
    parser.add_argument('--max-new-tokens', type=int, default=1000)
    parser.add_argument('--temperature', type=float, default=0.0)
    parser.add_argument('--penalty', type=float, default=0.0, help='presence_penalty (0-2): discourages repeating')
    parser.add_argument('--thinking', action='store_true', help="let Gemma 4 think before answering")
    parser.add_argument('--tag', default='', help='suffix for the result file name, e.g. -think')
    parser.add_argument('--skip-health', action='store_true', help='send the videos right away (no Health wake first)')
    parser.add_argument('--reuse', action='store_true', help='only run step 2 (topics) on the saved results')
    parser.add_argument('--max-frames', type=int, default=30, help='frames per video (1 per second up to this many seconds, then spread evenly)')
    args = parser.parse_args()
    env = load_env()
    options = {'prompt': Path(args.prompt).read_text(),
               'schema': None if args.schema == 'none' else json.loads(Path(args.schema).read_text()),
               'max_frames': args.max_frames, 'thinking': args.thinking,
               'max_tokens': args.max_new_tokens, 'temperature': args.temperature, 'presence_penalty': args.penalty}
    if args.prime:
        prime(env, args.prime)
    paths = []
    for item in args.inputs:
        p = Path(item)
        paths += sorted(f for f in p.iterdir() if f.suffix.lower() in {'.mp4', '.mov', '.webm', '.mkv'}) if p.is_dir() else [p]
    if paths and args.reuse:
        reuse(env, paths, tag=args.tag)
    elif paths:
        final(env, paths, options, tag=args.tag, skip_health=args.skip_health)


if __name__ == '__main__':
    main()
