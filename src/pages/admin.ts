/** The host page (`/admin`). Every <script> carries this response's CSP nonce. */
export const adminPage = (nonce: string): string => `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>ホスト — CSP クイズ</title>
    <link rel="icon" href="/icon.png" type="image/png" />
    <link rel="preload" href="/fonts/Geist-Variable.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/styles.css" />
    <link rel="stylesheet" href="/admin.css" />
    <script nonce="${nonce}" src="/vendor/qrcode.js" defer></script>
    <script nonce="${nonce}" type="module" src="/admin.js"></script>
  </head>
  <body data-view="loading">
    <header class="topbar">
      <div class="brand">
        <img class="mark" src="/icon.png" width="34" height="34" alt="" />
        <span>Arkor</span>
        <span class="brand-sep" aria-hidden="true">/</span>
        <span class="brand-page">CSP クイズ</span>
        <span class="badge host-badge">ホスト</span>
      </div>
      <div class="topbar-actions" data-when="stage" hidden>
        <span class="conn caption" id="conn" data-state="connecting"
          ><span class="dot" aria-hidden="true"></span><span id="conn-label">接続中…</span></span
        >
        <button type="button" class="button button-secondary button-sm" id="projector" aria-pressed="false">
          投影モード <kbd>P</kbd>
        </button>
        <button type="button" class="button button-ghost button-sm" id="logout">ログアウト</button>
      </div>
    </header>

    <!-- Sign in -->
    <main class="login" data-when="login" hidden>
      <form class="card login-card" id="login-form" method="post">
        <div class="login-head">
          <h1 class="login-title">ホスト画面</h1>
          <p class="caption">ADMIN_PASSWORD に設定したパスワードを入力してください。</p>
        </div>
        <div class="alert" id="login-error" role="alert" hidden>
          <span class="alert-title" id="login-error-text"></span>
        </div>
        <input type="text" name="username" autocomplete="username" value="host" hidden />
        <label class="field">
          <span class="label">パスワード</span>
          <input class="input" type="password" id="password" name="password" autocomplete="current-password" required />
        </label>
        <button type="submit" class="button button-primary" id="login-submit" disabled>ログイン</button>
      </form>
    </main>

    <!-- The stage: what the audience sees on the projector -->
    <main class="stage" data-when="stage" hidden>
      <section class="card stage-question" aria-labelledby="stage-title">
        <div class="row between">
          <span class="eyebrow stage-eyebrow" id="question-label">Q— / —</span>
          <span class="badge stage-phase" id="phase" data-tone="neutral"
            ><span class="dot" aria-hidden="true"></span><span id="phase-label">接続中</span></span
          >
        </div>
        <h1 class="stage-title" id="stage-title">この CSP は安全？ 危険？</h1>
        <pre class="policy stage-policy" id="policy" aria-label="Content-Security-Policy"><code>…</code></pre>
      </section>

      <section class="card stage-timer" id="timer" aria-label="残り時間">
        <span class="stage-caption">残り時間</span>
        <div class="stage-seconds timer-value"><span id="seconds">20</span><span class="timer-unit">秒</span></div>
        <div class="meter stage-meter">
          <div class="meter-fill" id="timer-fill"></div>
        </div>
      </section>

      <section class="card stage-results" aria-labelledby="results-title">
        <div class="row between">
          <h2 class="stage-caption" id="results-title">回答状況</h2>
          <span class="stage-caption nums"><span id="total">0</span> 票</span>
        </div>
        <div class="stage-bars">
          <div class="result stage-result" data-choice="safe">
            <div class="result-head">
              <span class="result-label"
                ><span class="glyph-slot" data-choice="safe"></span>安全<span class="correct-tag" hidden
                  >正解</span
                ></span
              >
              <span class="result-figures"
                ><span class="result-count"><span class="count">0</span> 票</span
                ><span class="result-pct"><span class="pct">0</span>%</span></span
              >
            </div>
            <div class="bar"><div class="bar-fill"></div></div>
          </div>
          <div class="result stage-result" data-choice="danger">
            <div class="result-head">
              <span class="result-label"
                ><span class="glyph-slot" data-choice="danger"></span>危険<span class="correct-tag" hidden
                  >正解</span
                ></span
              >
              <span class="result-figures"
                ><span class="result-count"><span class="count">0</span> 票</span
                ><span class="result-pct"><span class="pct">0</span>%</span></span
              >
            </div>
            <div class="bar"><div class="bar-fill"></div></div>
          </div>
        </div>
        <p class="stage-explanation" id="explanation" hidden></p>
      </section>

      <section class="card stage-stats" aria-label="参加状況">
        <div class="stat">
          <span class="stage-caption">参加者</span>
          <span class="stat-value nums"><span id="participants">0</span><span class="timer-unit">人</span></span>
        </div>
        <div class="stat">
          <span class="stage-caption">回答率</span>
          <span class="stat-value nums"><span id="rate">0</span><span class="timer-unit">%</span></span>
        </div>
      </section>

      <section class="card stage-join" aria-label="参加方法">
        <div class="qr" id="qr" aria-hidden="true"></div>
        <div class="join-text">
          <span class="stage-caption">スマホで参加</span>
          <span class="join-url" id="join-url"></span>
        </div>
      </section>
    </main>

    <nav class="controls" data-when="stage" aria-label="ホスト操作" hidden>
      <div class="control-group" role="group" aria-label="問題">
        <button type="button" class="button button-secondary" data-question="q1" aria-pressed="false">
          Q1 <kbd>1</kbd>
        </button>
        <button type="button" class="button button-secondary" data-question="q2" aria-pressed="false">
          Q2 <kbd>2</kbd>
        </button>
        <button type="button" class="button button-secondary" data-question="q3" aria-pressed="false">
          Q3 <kbd>3</kbd>
        </button>
      </div>
      <div class="control-group" role="group" aria-label="進行">
        <button type="button" class="button button-primary" data-action="start">スタート <kbd>S</kbd></button>
        <button type="button" class="button button-secondary" data-action="close">強制締切 <kbd>C</kbd></button>
        <button type="button" class="button button-secondary" data-action="reveal" aria-pressed="false">
          正解表示 <kbd>A</kbd>
        </button>
        <button type="button" class="button button-destructive" data-action="reset">票リセット</button>
      </div>
      <p class="caption control-status" id="control-status" role="status" aria-live="polite"></p>
    </nav>

    <button type="button" class="button button-secondary button-sm projector-exit" id="projector-exit" data-when="stage" hidden>
      操作パネルを表示 <kbd>P</kbd>
    </button>
  </body>
</html>
`;
