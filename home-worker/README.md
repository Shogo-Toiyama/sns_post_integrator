# 家のサーバー用：タイトル・サムネイルの補完と、動画の解析

1つのコンテナで、一定間隔ごとに次の2つを行います。

- **補完**（`enrich.py`）：クラウド側で取れなかったタイトルとサムネイルを、yt-dlp で補います（動画本体はダウンロードしません）。
- **動画の解析**（`analyze.py`）：保存した動画をダウンロードし、Modal の Whisper と Gemma で、サマリー・画面の文字・文字起こし・トピックを作って保存します。動画はすぐ削除します。

## 準備（家のサーバー）

```sh
git clone https://github.com/Shogo-Toiyama/sns_post_integrator.git
cd sns_post_integrator/home-worker
cp .env.example .env && chmod 600 .env
mkdir data          # 実行ユーザーが uid 1000 でない場合は chown 1000:1000 data
```

`.env` の `WORKER_TOKEN` に、サーバー側と同じ値（空白・改行なし）を入れます。
動画の解析も行うときは、`ANALYZER_TOKEN`・`WHISPER_URL`・`GEMMA_URL` に、開発機の `video-analyzer/.env` と同じ値を入れます（空なら解析しません）。

```sh
docker compose up -d --build
docker compose logs -f      # "started; checking every 300 seconds; video analysis on" と出れば動作中
```

## 動作のしかた

- 対象は、取得が終わっていて、タイトルかサムネイルが足りない投稿です。
- すでにあるタイトルやサムネイルは上書きしません。
- 失敗した投稿は3回まで試し、それでも取れなければ諦めます（別の投稿を待たせないため）。
- 許可したサイト（YouTube、TikTok、Instagram、X、Facebook、Threads、LinkedIn、Truth Social）のhttpsリンクだけを処理します。それ以外は触りません。
- 画像は縮小してJPEGにして、SNSリンク帳に保存します（SNS側の画像URLは期限切れになるため）。

### 動画の解析

- 対象は、動画が載っていそうなサイト（YouTube、TikTok、Instagram、X、Facebook、Threads、LinkedIn、Truth Social）の、まだ解析していない投稿です。過去の投稿も含め、新しい順に1回5本ずつ処理し、残りがあれば10秒後に続けます。
- 動画は 720p 以下で取得します（Threads は yt-dlp 非対応のため、クラウド側が記録した動画の URL から直接）。`data/work/` に一時保存し、処理が終わればすぐ消します。
- ffmpeg で、フレーム（30秒以下は1秒に1枚、それより長い動画は全体から30枚）と、最初の10分の音声を切り出します。Modal へは動画ではなく、これだけを送ります。
- 1段目：Whisper（音声）と Gemma（フレーム＋`prompts/scan.md`）を同時に。2段目：Gemma に文章だけで、`prompts/categories.txt` からトピックを1〜3個選ばせます（`prompts/topics.md`）。
- 自前のサムネイルがない投稿には、動画の真ん中のフレームをサムネイルとして保存します。
- 動画がない投稿は、投稿の画像（最大10枚、投稿の順）をまとめて Gemma に渡し、`prompts/scan_images.md` でサマリーを作ります。画像は Threads は全部（`media`）、X は埋め込み用の公開データから全部、そのほかはサムネイル1枚です。
- 5本までを同時に処理します（Modal は必要に応じて GPU を増やします）。
- 動画も画像もない投稿は「動画なし」、3回失敗した投稿は「失敗」として記録し、二度と取り直しません。
- プロンプトは `../video-analyzer/prompts` を読み取り専用で読み込み、毎回読み直します。直したら `git pull` だけで反映され、再ビルドは要りません。

## 運用

- **yt-dlp の更新**：サイトの仕様変更でよく壊れます。週1回、再ビルドしてください。

  ```sh
  cd ~/sns_post_integrator/home-worker && git pull && docker compose build --pull --no-cache && docker compose up -d
  ```

  `crontab -e` に `0 4 * * 0 cd ~/sns_post_integrator/home-worker && docker compose build --pull --no-cache && docker compose up -d` と書けば自動です。
- **Instagram**：多くはログインが必要です。ブラウザの拡張などでNetscape形式の `cookies.txt` を書き出し、`data/cookies.txt` に置いて、`.env` の `COOKIES_FILE=/data/cookies.txt` を有効にします。**アカウントに制限がかかる可能性があるので、捨てても困らないアカウントを推奨します。**
- **止める**：`docker compose down`。止めている間は取得が溜まるだけで、再開すると処理されます。
- **ログ**：`docker compose logs --tail 100`。

## テスト（開発機）

```sh
pip install Pillow yt-dlp && PYTHONPATH=. python -m unittest test_enrich test_analyze
```
