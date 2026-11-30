# 家のサーバー用：タイトルとサムネイルの補完

クラウド側で取れなかったタイトルとサムネイルを、yt-dlp で補います（動画本体はダウンロードしません）。
`/api/worker/pending` を一定間隔で確認し、足りないものだけを埋めます。

## 準備（家のサーバー）

```sh
git clone https://github.com/Shogo-Toiyama/sns_post_integrator.git
cd sns_post_integrator/home-worker
cp .env.example .env && chmod 600 .env
mkdir data          # 実行ユーザーが uid 1000 でない場合は chown 1000:1000 data
```

`.env` の `WORKER_TOKEN` に、サーバー側と同じ値（空白・改行なし）を入れます。

```sh
docker compose up -d --build
docker compose logs -f      # "started; checking every 300 seconds" と出れば動作中
```

## 動作のしかた

- 対象は、取得が終わっていて、タイトルかサムネイルが足りない投稿です。
- すでにあるタイトルやサムネイルは上書きしません。
- 失敗した投稿は3回まで試し、それでも取れなければ諦めます（別の投稿を待たせないため）。
- 許可したサイト（YouTube、TikTok、Instagram、X、Facebook、Threads、LinkedIn）のhttpsリンクだけを処理します。それ以外は触りません。
- 画像は縮小してJPEGにして、SNSリンク帳に保存します（SNS側の画像URLは期限切れになるため）。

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
pip install Pillow yt-dlp && PYTHONPATH=. python -m unittest test_enrich
```
