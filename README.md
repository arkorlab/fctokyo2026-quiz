# CSP クイズ — 安全？危険？

カンファレンス登壇用のリアルタイム 2 択クイズです。参加者はスマホで「安全」「危険」に投票し、ホストは
`/admin` から問題の切替・20 秒タイマー・締切・正解表示・票リセットを操作します。Arkor
（Hono + D1）にそのままデプロイできます。

| 画面   | URL      | 内容                                                                         |
| ------ | -------- | ---------------------------------------------------------------------------- |
| 参加者 | `/`      | 問題、20 秒カウントダウン、2 択ボタン（1 問 1 票）、リアルタイム集計          |
| ホスト | `/admin` | `ADMIN_PASSWORD`（12 文字以上）でログイン。操作パネル、投影用の大きな集計・残り秒数・参加者数・参加用 QR |

## 問題

| #   | CSP                                                               | 正解 |
| --- | ----------------------------------------------------------------- | ---- |
| Q1  | `default-src 'unsafe-inline' 'unsafe-eval'`                       | 危険 |
| Q2  | `script-src 'self' 'nonce-{N}' 'strict-dynamic'`                  | 安全 |
| Q3  | `script-src 'self' 'nonce-{N}' 'strict-dynamic' 'unsafe-inline'`  | 安全 |

問題文・正解・解説は [`src/quiz.ts`](src/quiz.ts) にあります。正解と解説はサーバーに置いたままで、ホストが
「正解表示」を押すまで参加者には送りません。

## 仕組み

- **D1 が唯一の状態**: 現在の問題、受付状態、`startedAt` / `endsAt`、正解表示、票、参加者の最終接続時刻。
  Arkor の Hono アプリでは Durable Objects を公開できないため、共有状態はすべて D1 に置きます。
- **配信は Server-Sent Events**: 各画面は `/api/stream` を開き、状態が変わるたびに（最低 15 秒ごとに）
  受け取ります。D1 の読み取りは isolate 内で共有するキャッシュ（約 0.7 秒）を通すため、D1 の負荷は
  接続数ではなく isolate 数に比例します。1 本の接続は最長約 2〜2.5 分か D1 呼び出し 40 回で終わり、ブラウザーが
  1 秒で張り直します（Workers の 1 呼び出しあたりのクエリ上限に収めるため）。SSE が通らない環境では
  自動で 1 秒ごとのポーリング（`/api/state`）に切り替えます。
- **タイマーはサーバー時刻基準**: ホストがスタートするとサーバーが `endsAt = now + 20s` を保存して配信します。
  各画面は `/api/time` との往復から時計のずれを NTP 方式（最小 RTT のサンプル）で求め、
  `endsAt − サーバー現在時刻` で残り秒数とプログレスバーを描きます。端末の時計がずれていても全員同時に 0 になります。
- **1 問 1 票**: サーバーが発行した署名付き HttpOnly Cookie のセッション ID と、`(問題, ラウンド, セッション)` の主キーで二重投票を拒否。
  受付判定（受付中か・`endsAt` 前か）と書き込みは 1 つの SQL 文で行うため、締切後の票は入りません
  （0 秒直前に押した票のために 750ms の猶予あり。強制締切には猶予なし）。「票リセット」はその問題のラウンドを
  進めるので、全員がもう一度投票できます。
- **参加者数**: 接続中の画面が 20 秒ごとに D1 へチェックインし、45 秒以内にチェックインしたセッション数を表示します。

## セキュリティ

- **このアプリ自身の CSP は Q2 と同じ形**: `/` と `/admin` は Worker が描画し（[`src/pages/`](src/pages)）、
  レスポンスごとの nonce を `<script>` に付けて `script-src 'self' 'nonce-…' 'strict-dynamic'` を送ります。
  加えて `object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` と
  **Trusted Types**（`require-trusted-types-for 'script'; trusted-types 'none'`）。DOM は `textContent` と
  `createElement(NS)` だけで組み立てており、HTML 文字列をどこにも代入しません（QR コードも SVG 要素で描画）。
  インラインスクリプト・インラインスタイル・`eval` はありません。詳細は `pageCsp()`（[`src/index.ts`](src/index.ts)）。
- **その他のヘッダー**: HSTS、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、
  `Referrer-Policy: same-origin`、COOP / COEP（cross-origin isolated）、CORP、`Permissions-Policy`。
  API の応答は `default-src 'none'` と `Cache-Control: no-store`。静的ファイルは [`public/_headers`](public/_headers)。
- **Cookie**: 本番（HTTPS）では `__Host-sid` / `__Host-admin`（`Secure; Path=/; HttpOnly`、
  ホストは `SameSite=Strict`）。ローカルの http では `quiz_sid` / `quiz_admin`。
- **ホスト認証**: `ADMIN_PASSWORD` は 12 文字未満ならロックしたままにします（未設定と同じ扱い）。照合は
  ハッシュどうしの定数時間比較。ログインするとランダムなセッション ID を Cookie に入れ、D1 にはその SHA-256 だけを
  保存します（12 時間）。ログアウトはサーバー側でも無効化し、`ADMIN_PASSWORD` を変えると全セッションが無効になります。
  Cookie の署名鍵はパスワードから導出せず、`SESSION_SECRET`（32 文字以上）か、初回に生成して D1 に保存した乱数です。
- **総当たり対策**: 失敗はアドレス単位（IPv6 は /64 単位）で D1 に数え、10 分間に 10 回失敗すると
  `429` + `Retry-After` で拒否します（全 isolate 共通）。失敗のたびに 400ms 遅らせます。
- **CSRF**: 状態を変える API は `POST` + `Content-Type: application/json` のみ。`Sec-Fetch-Site` が
  `same-origin` 以外、または `Origin` が異なる場合は `403`。本文は 4KB まで（超えると `413`）。
- **答えの秘匿**: 正解と解説は「正解表示」まで配信しません（API の応答にも含めません）。
- **既知の制約**: ログイン不要の匿名投票なので、Cookie を消せば別人として投票できます（1 問 1 票は
  「同じブラウザーで」の意味です）。ログインや端末認証を足さない限り防げないため、参加しやすさを優先しています。

## Arkor へのデプロイ

1. Arkor で GitHub からこのリポジトリーをインポートし、**初回デプロイの前に環境変数やバインディングを設定する**を選びます。
   プロジェクト名は `fctokyo2026-quiz`（`https://fctokyo2026-quiz.arkor.app/`）。
2. **バインディング**で D1 データベースを追加します。名前は **`DB`**。場所は会場に近い地域
   （日本開催ならアジア太平洋）を選ぶと投票の書き込みが速くなります（作成後は変更できません）。
3. **環境変数**に **`ADMIN_PASSWORD`**（シークレット、**12 文字以上**）を設定します。任意で `SESSION_SECRET`
   （32 文字以上。参加者 Cookie の署名鍵。未設定なら初回に乱数を生成して D1 に保存）も設定できます。
4. デプロイします。D1 のテーブルは `migrations/` から Arkor が作成します（見つからない場合はアプリが初回リクエストで作成します）。

`wrangler.jsonc` の `database_id` はローカル開発専用です。Arkor はバインディングを名前（`DB`）で対応付けます。

## ローカル開発

```bash
npm install
echo 'ADMIN_PASSWORD=local-admin-password' > .dev.vars
npm run db:migrate:local
npm run dev            # http://127.0.0.1:8787 と http://127.0.0.1:8787/admin
npm run typecheck
```

## 負荷テスト

```bash
npm run loadtest -- http://127.0.0.1:8787 300 local-admin-password q1
```

N 人が SSE で接続したまま 8 秒以内に 1 票ずつ投票し、一部は再投票を試みます。受付数、投票のレイテンシー、
全画面に最終集計が届くまでの時間、締切後の票が拒否されることを確認します。**指定した問題の票をリセットするので、
本番のクイズ中には実行しないでください。** ローカル（wrangler dev）で 300 人の結果は次のとおりでした。

```
all streams live: first event p50 428 ms, p95 430 ms
screens saw 'open': p50 413 ms, p95 420 ms, max 420 ms
votes accepted 300/300; vote latency p50 6 ms, p95 10 ms, max 33 ms
final tally {"safe":112,"danger":188} on every screen within 1095 ms of the last vote
vote after the window: 409 {"ok":false,"error":"closed"}
```

## ホスト画面のショートカット

| キー      | 操作                         |
| --------- | ---------------------------- |
| `1` `2` `3` | Q1 / Q2 / Q3 に切替        |
| `S`       | スタート（20 秒）            |
| `C`       | 強制締切                     |
| `A`       | 正解表示 / 隠す              |
| `P`       | 投影モード（操作パネルを隠す） |
| `F`       | フルスクリーン               |

「票リセット」は誤操作を防ぐため、4 秒以内に 2 回押したときだけ実行します。

## ライセンス

- Geist / Geist Mono フォント: SIL Open Font License 1.1（[`public/fonts/OFL.txt`](public/fonts/OFL.txt)）
- QR コード生成: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)（MIT、Kazuhiko Arase）。
  「QR コード」は株式会社デンソーウェーブの登録商標です。
