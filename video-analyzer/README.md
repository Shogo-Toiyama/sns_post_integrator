# 動画分析（本番構成）

Modal 上の2つのサービス（アプリ名 `sns-video-analyzer`）。

| サービス | GPU | 内容 |
|---|---|---|
| Whisper | T4 | 文字起こし（faster-whisper large-v3-turbo） |
| Gemma | A10 | 要約・トピック・画面の文字・5秒ごとの場面説明（Gemma 4 12B 4bit、vLLM） |

- どちらもスナップショットから起動します（Gemma の起動：初回 約235秒 → 作成後 約6.5秒）。
- 1台が2本を同時に処理し、それ以上は別の GPU に回ります（上限10台）。待機は2秒で停止。
- vLLM は動作確認した開発版 `0.34.1rc1.dev348+g8aceb9705`、Transformers は `5.24.1` に固定しています。
- `deploy.py`（デプロイ）と `test.py`（最終テスト）は別ファイルです。

## デプロイ

```sh
TOKEN=$(openssl rand -hex 24)
modal secret create sns-video-analyzer-token ANALYZER_TOKEN=$TOKEN   # 初回だけ
modal deploy deploy.py
```

`.env`（`.env.example` を参照）に、表示された4つのURLとトークンを書きます。

## スナップショットを作る（デプロイのたびに）

デプロイし直すと、スナップショットは作り直しになります。1回ずつ起動して作ります。

```sh
python test.py --prime 3
```

## 使い方

1. `GET .../health`（トークン必須）で起こし、`{}` が返るのを待つ。
2. `POST .../transcribe` と `POST .../analyze` に動画（multipart の `file`）を送る。

```sh
python test.py videos/   # Health のあと、フォルダの動画をすべて同時に送る
```

## 2026-11-30 の最終テスト（3本同時、合計約200秒の動画）

全体60秒。Gemma の処理は1本23〜43秒、Whisper は約5秒。JSON はすべて解析成功。
費用の目安は1本あたり約1〜1.5セント（概算）。
