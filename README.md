# SNSリンク帳

SNSで共有した投稿を、あとから検索して開く家族用のMVPです。ウェブ画面には検索、アプリ・トピックの絞り込み、最近保存した投稿が表示されます。

## フェーズ1のクラウド版をiPhoneで試す

[Cloud Runの試用画面](https://sns-link-book-1058758057454.us-central1.run.app)をSafariで開きます。家族ごとのアカウントは作らず、ブラウザ用とショートカット用の共有キーを別々に使います。ブラウザ用は初回に入力し、ショートカット用は以下のヘッダーに一度設定します。

Google Cloud CLIでプロジェクトにアクセスできる人は、各キーを次のコマンドで表示できます。

```sh
gcloud secrets versions access 1 --secret=sns-app-token --project=sns-post-integrator-shogo
gcloud secrets versions access 1 --secret=sns-save-token --project=sns-post-integrator-shogo
```

1. iPhoneの「ショートカット」で「SNSに保存」を作り、詳細で「共有シートに表示」を有効にします。受け入れる入力は「URL」と「テキスト」です。
2. 「入力からURLを取得」で共有入力からURLを取り出し、「リストから項目を取得」で最初の1件を選びます。
3. 「URLの内容を取得」で `https://sns-link-book-1058758057454.us-central1.run.app/api/save` へ `POST` します。ヘッダーは `Authorization` に `Bearer <ショートカット用キー>`、本文は `JSON` を選び、キー `url` に手順2のURLを設定します。
4. YouTubeまたはXのアプリで投稿を共有し、iOSの共有シートから「SNSに保存」を選びます。Safariの「最近保存した投稿」で確認します。プレビュー取得に時間がかかる場合は「更新」を押します。カードをタップすると元の投稿が開きます。

[Appleの共有入力設定](https://support.apple.com/guide/shortcuts/input-types-apd7644168e1/ios) · [AppleのPOST／JSON設定](https://support.apple.com/en-tm/guide/shortcuts/apd58d46713f/ios)

Cloud Runで `APP_MODE=cloud` のサービスがReact画面とAPIを配信し、Firestoreの `saved_posts` に元URLを保存します。Cloud Tasksが `APP_MODE=metadata-worker` の非公開サービスをサービスアカウントで呼び出します。キュー登録が失敗した場合は、同じURLを共有し直すことで再登録できます。

YouTubeではData APIからタイトル・説明・サムネイルURLを取得し、必要に応じてoEmbedに切り替えます。Xでは公開投稿のoEmbedとページのプレビュー情報を使います。その他のSNSは取得できる公開ページのメタデータを利用し、取得先が対応していない場合や公開プレビューがない場合もリンクを保存します。画像は取得したプレビューのURLを保存します。文字起こし、動画説明、ベクトル検索はフェーズ2です。

## ローカルのモックをiPhoneで試す

MacとiPhoneを同じWi-Fiにつないで、リポジトリのルートから起動します。Node.js 22.12以降が必要です。

```sh
npm ci
npm run demo:iphone
```

ターミナルに表示される `iPhone (同じWi-Fi)` のURLをiPhoneのSafariで開き、ブラウザ用のトークンを入力します。残りの手順では同じURLと、別に表示されるショートカット用トークンを使います。トークンはこの起動中のテスト用で、再起動時に変わります。デモは同じWi-Fi内で使い、外部からの利用には固定のHTTPSアドレスを用意します。

### ショートカットを作る

1. iPhoneの「ショートカット」アプリで新規作成し、名前を「SNSに保存」などにします。詳細で「共有シートに表示」を有効にし、入力として「URL」と「テキスト」を選びます。
2. 「入力からURLを取得」に「ショートカットの入力」を渡し、「リストから項目を取得」で最初のURLを選びます。共有文に説明が付いていても、抽出されたURLを送ります。
3. 「URLの内容を取得」を追加し、URLをターミナルに出たアドレスに `/api/save` を足したものにします。メソッドは `POST`、ヘッダーは `Authorization` に `Bearer <ショートカット用トークン>` を設定します。「本文を要求」は `JSON`、本文のキー `url` の値は手順2で得たURLです。
4. 「辞書の値を取得」で `saved` を取り出し、真なら「リンクを保存しました」と通知を表示します。応答の `duplicate` は保存済みのURLで真になります。

[Appleの共有入力の説明](https://support.apple.com/guide/shortcuts/input-types-apd7644168e1/ios) · [AppleのPOST／JSON設定の説明](https://support.apple.com/en-tm/guide/shortcuts/apd58d46713f/ios)

### 動作を確認する

1. YouTubeやXの投稿で「共有」を開き、作ったショートカットを選びます。YouTubeの共有画面では、共有先の候補にショートカットが出ない場合、iOSの共有シートを開く項目を選びます。初回にローカルネットワークへのアクセスを求められたら許可します。[Appleのローカルネットワークアクセスの説明](https://support.apple.com/en-us/102229)
2. Safariの一覧には、先に「投稿を処理中…」、処理の完了後に画像・タイトル・トピックが表示されます。表示は数秒間隔で自動更新されます。処理が早いと最初から完成したカードが出る場合もあります。
3. たとえば [YouTubeのサンプル投稿](https://youtu.be/J---aiyznGQ) を共有すると、モックでは猫が蛇口の水を飲もうとするカードが作られます。「ねこが水道でびしょ濡れ」で検索し、「YouTube」「動物」で絞り込めます。カードをタップすると、ショートカットから共有した元のURLを開きます。

デモの保存内容は `.data/iphone-posts.json` に残ります。モックの画像・タイトル・説明・文字起こし・トピックはURLをもとに割り当てるサンプルです。実際の投稿へのアクセスやメディアの解析は発生しません。

## Macのブラウザで試す

```sh
npm ci
npm run dev
```

[画面](http://127.0.0.1:5173)を開くと、今日・昨日・過去の日付のサンプル投稿が表示されます。追加保存を試す場合は、別のターミナルでショートカットと同じ形式のリクエストを送ります。

```sh
curl -fsS http://127.0.0.1:3000/api/save \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://youtu.be/J---aiyznGQ"}'
```

このモードはMac内だけで動作します。追加した投稿は `.data/demo-posts.json` に残り、サンプルの日付は起動時に作り直されます。新規登録は `201`、保存済みのURLは `200` を返します。

## Supabaseで保存する

1. Supabaseでプロジェクトを作り、SQL Editorで [リンクテーブルの作成](supabase/migrations/20261129000100_create_saved_links.sql) と [解析情報・pgvectorの追加](supabase/migrations/20261129000200_add_post_analysis.sql) をこの順番で実行します。以前のテーブルがあれば2つ目だけ実行します。[Data API](https://supabase.com/docs/guides/api/creating-routes)を有効にします。
2. `.env.example` を `.env` にコピーし、プロジェクトURLと [Secret key](https://supabase.com/docs/guides/getting-started/api-keys) を設定します。
3. `openssl rand -hex 32` を2回実行し、別々の値を `APP_TOKEN` と `SAVE_TOKEN` に設定します。ショートカットには `SAVE_TOKEN` を使います。
4. `npm run build` のあとに `npm start` を実行します。固定HTTPSアドレスでアクセスする場合は、このサーバーに接続するようホスティングやプロキシを設定します。

## 共有テキストと、家のサーバーからの補完

`POST /api/save` は、`url` に加えて任意の `text`（共有時に付いてくるキャプションや本文）を受け取ります。取得できたタイトルがない場合、`text` からURLを除いたものがタイトルになります。ショートカットのJSONに `text` を足してください。

家のサーバーなどから、取得できなかったタイトルやサムネイルを補うための窓口があります。環境変数 `WORKER_TOKEN`（空白なし、他のトークンと別の値）を設定したときだけ有効で、このトークンはこの窓口以外には使えません。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/api/worker/pending` | 未補完の投稿（最大10件）。`id`、`url`、`platform`、`shared_text`、`has_title`、`has_thumbnail`（自前の保存先にあるか）、`thumbnail_url`（他サイトに置かれたままの画像。期限が切れる前にコピーする） |
| PUT | `/api/worker/items/<id>/thumbnail` | 画像本体（JPEG/PNG/WebP、700KBまで）を `Content-Type` 付きで送る |
| POST | `/api/worker/items/<id>` | `{"title": "...", "summary": "..."}`。**最後に必ず呼ぶ**（これで補完済みの印が付き、再取得されない）。取れなかった場合は `{}` |

サムネイル画像はFirestoreの `thumbnails` コレクションに保存し、`/api/thumbs/<ランダムなキー>` で配信します。投稿を削除すると画像も消えます。

## 実装

`frontend/` はReact + Viteの閲覧画面、`backend/` は保存API・モック解析・検索です。APIがURLと処理待ちの状態を記録したあと、サーバー上のワーカーがサムネイル、概要、文字起こしの例、場面の説明、カテゴリ、12次元のモックベクトルを書き込みます。検索はキーワードとモックベクトルの類似度を使い、アプリとトピックで絞り込みます。少量のデータ向けの実装で、Supabaseでもベクトルを保存し、検索時の順位付けはNode.jsで行います。

`npm test` で認証、重複、URLの先行保存、解析結果の永続化、場面の検索と絞り込みを確認できます。

<details>
<summary>モック画像の生成条件</summary>

組み込みの画像生成ツールを使用しました。

- [猫](frontend/public/thumbnails/cat.jpg) — A candid photorealistic close-up of a tabby cat standing at the edge of a bright kitchen sink with a chrome faucet flowing onto the top of its head, cat leaning toward the faucet, subtle warm daylight. Subject prominent and centered, playful but natural, no text, no marks, wide 3:2 video thumbnail composition.
- [餃子](frontend/public/thumbnails/food.jpg) — A photorealistic close-up of golden crispy pan-fried gyoza dumplings arranged in a dark cast iron skillet, wood counter, soft natural light, casual home cooking. Subject prominent and centered. No text, no hands, no logos. Wide 3:2 video thumbnail composition.
- [電車](frontend/public/thumbnails/travel.jpg) — A photorealistic scenic photograph of a small passenger train on the shoreline of a serene blue Japanese lake in autumn, wooded foothills behind, warm soft early morning light. Train and water prominent. No text, no logos. Wide 3:2 video thumbnail composition.

</details>
