# 動画分析（本番構成）

Modal 上の2つのサービス（アプリ名 `sns-video-analyzer`）。

| サービス | GPU | 内容 |
|---|---|---|
| Whisper | T4 | 文字起こし（faster-whisper large-v3-turbo） |
| Gemma | A10 | 検索の手がかり：固有名詞をちりばめたサマリーと、人に読ませるための画面の文字（Gemma 4 12B 4bit、vLLM） |

- どちらもスナップショットから起動します（Gemma の起動：初回 約170〜235秒 → 作成後 数秒）。
- Gemma には動画全体を1回で渡します。30秒以下は1秒に1枚、それより長い動画は全体から30枚を均等に抜き出します（`max_frames` で変更可）。
- 1台が2本を同時に処理し、それ以上は別の GPU に回ります（上限10台）。待機は2秒で停止。
- vLLM は動作確認した開発版 `0.34.1rc1.dev348+g8aceb9705`、Transformers は `5.24.1` に固定しています。
- **プロンプトと出力のスキーマは、デプロイに含まれません。** `prompts/`（`scan.md`、`scan.schema.json`）に置いて、リクエストのたびに送ります。直すときはファイルを編集するだけで、再デプロイもスナップショットの作り直しも要りません。
- スキーマを付けると、出力は必ずその形になります（vLLM の構造化出力）。トピックは、後段の軽量LLMで文字起こしとサマリーから選びます。
- Gemma 4 の思考モードは `thinking=true` で使えますが、試験では遅く（約6倍）、精度も上がらなかったため、初期値は使わない設定です。
- 後処理は、呼び出し側の `postprocess.py`（デプロイしません）で行います。
  - `summary`：3〜5文のサマリー。推測の固有名詞（人物・建物・製品・作品など）と、動画のメインテーマを含む（**ベクトル検索とキーワード一致用**）
  - `on_screen_text`：人に読ませるための字幕・注釈など（重複行は除去）／`on_screen_joined`：それを1つの文章に結合したもの
- ナレーションと同じ内容の速い字幕は、フレームの間隔のせいで細切れになります。その内容は Whisper の文字起こしで取れるので、画面の文字は音声のない動画の保険として扱います。
- `deploy.py`（デプロイ）と `test.py`（最終テスト）は別ファイルです。

## デプロイ

```sh
TOKEN=$(openssl rand -hex 24)
modal secret create sns-video-analyzer-token ANALYZER_TOKEN=$TOKEN   # 初回だけ
modal deploy deploy.py
```

`.env`（`.env.example` を参照）に、表示された4つのURLとトークンを書きます。

## スナップショット（デプロイのたびに作り直し）

デプロイ直後の数回の起動で作られます。テストの動画をそのまま送れば、テストと兼ねられます（`--skip-health`）。
Health だけで先に作るときは `python test.py --prime 3`。

## 使い方

1. `GET .../health`（トークン必須）で起こし、`{}` が返るのを待つ。
2. `POST .../transcribe`（`file`）と `POST .../analyze`（`file`、`prompt`、任意で `schema`・`max_new_tokens`・`temperature`・`presence_penalty`・`max_frames`・`thinking`）に、multipart で送る。

```sh
python test.py videos/                  # Health のあと、フォルダの動画をすべて同時に送る
python test.py --skip-health videos/    # Health なしですぐ送る
python test.py --thinking --max-new-tokens 4000 --tag=-think videos/x.mp4   # 思考あり、結果は x-think.json
```

## 2026-11-30 の最終テスト（3本同時、合計約200秒の動画、旧プロンプト）

全体60秒。Gemma の処理は1本23〜43秒、Whisper は約5秒。
費用の目安は1本あたり約1〜1.5セント（概算）。新しいプロンプト（出力を短縮）の結果は、デプロイ後に追記します。

## 2026-11-29 のテスト（動画全体を1回、サマリー形式、思考なし）

3本同時に送って全体29秒。Gemma の処理は1本11〜20秒（入力 約8,700トークン、出力 約200〜400トークン）、Whisper は4〜7秒。
宇宙船の動画で「SpaceX」「スターシップ」、チラシの動画で投稿の文脈（承認を貰いにいくネタ）まで書けた。
