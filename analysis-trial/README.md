# 動画分析の試験（Gemma 4 12B + Whisper on Modal）

既定は Gemma 4 12B（bf16）を L40S、Whisper（large-v3-turbo）を T4 で動かします。

- `deploy.py`：Modal に置くもの（Whisper と Gemma の2つのエンドポイント）
- `trial.py`：試験用のクライアント（deploy.py とは別。動画を送って、時間・メモリ・結果を記録）

## 準備（初回だけ）

```sh
cd analysis-trial
/opt/homebrew/bin/python3.11 -m venv .venv
.venv/bin/pip install modal requests yt-dlp
.venv/bin/modal token new            # ブラウザで承認
```

エンドポイントを守るトークン（Modal の Secret）を作ります。

```sh
TOKEN=$(openssl rand -hex 24)
.venv/bin/modal secret create sns-video-trial-token TRIAL_TOKEN=$TOKEN
printf 'WHISPER_URL=\nGEMMA_URL=\nTRIAL_TOKEN=%s\n' "$TOKEN" > .env && chmod 600 .env
```

## デプロイ

```sh
.venv/bin/modal deploy deploy.py
```

最後に2つのURL（`...-whisper-transcribe.modal.run` と `...-gemma-analyze.modal.run`）が表示されます。`.env` の `WHISPER_URL` と `GEMMA_URL` に貼ってください。

## 試す

```sh
.venv/bin/python trial.py videos/                          # フォルダの動画すべて
.venv/bin/python trial.py --url https://vt.tiktok.com/xxxx/ # URL（yt-dlp で低画質を取得）
```

結果は `results/*.json`（文字起こしと場面説明、トークン数など）と、最後に表で出ます。

## 費用と安全

- 待機は2秒で止まります（待っている間は課金されません）。各クラスの同時起動数にも上限を付けています。
- 起動のたびにモデルを読み込むので、表の「処理」と「全体」の差が、起動にかかった時間の目安です。
- エンドポイントは、トークンがないと使えません。`.env` は Git に入れません。
- 止めるとき：`.venv/bin/modal app stop sns-video-trial`（削除は `modal app stop` のあと、ダッシュボードから）。

## モデルを変える

```sh
GEMMA_MODEL=google/gemma-4-12B-it-qat-w4a16-ct GEMMA_GPU=A10 .venv/bin/modal deploy deploy.py   # 4bit（A10）
```

4bit 版は、Transformers では読み込めますが（GPU 8.3GB）、生成中にメモリ不足（A10 の 22GB）になりました。原因は未解決です（vLLM で試す余地があります）。
