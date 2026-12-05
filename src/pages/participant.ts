/** The participant page (`/`). Every <script> carries this response's CSP nonce. */
export const participantPage = (nonce: string): string => `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#f3f3f3" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#0b0b0b" media="(prefers-color-scheme: dark)" />
    <title>CSP クイズ — 安全？危険？</title>
    <meta name="description" content="この CSP は安全？危険？ リアルタイム投票クイズ" />
    <link rel="icon" href="/icon.png" type="image/png" />
    <link rel="preload" href="/fonts/Geist-Variable.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/styles.css" />
    <link rel="stylesheet" href="/participant.css" />
    <script nonce="${nonce}" type="module" src="/participant.js"></script>
  </head>
  <body>
    <header class="topbar">
      <div class="brand">
        <img class="mark" src="/icon.png" width="34" height="34" alt="" />
        <span>Arkor</span>
        <span class="brand-sep" aria-hidden="true">/</span>
        <span class="brand-page">CSP クイズ</span>
      </div>
      <span class="badge nums" id="participants" title="いま参加している人数">
        <span class="dot" aria-hidden="true"></span><span id="participants-count">—</span> 人
      </span>
    </header>

    <main class="wrap">
      <section class="card question" aria-labelledby="question-title">
        <div class="row between">
          <span class="eyebrow" id="question-label">Q— / —</span>
          <span class="badge" id="phase" data-tone="neutral">
            <span class="dot" aria-hidden="true"></span><span id="phase-label">接続中</span>
          </span>
        </div>
        <h1 class="question-title" id="question-title">この CSP は安全？ 危険？</h1>
        <pre class="policy" id="policy" aria-label="Content-Security-Policy"><code>…</code></pre>
        <div class="timer" id="timer">
          <div class="row between">
            <span class="caption">残り時間</span>
            <span class="timer-value" aria-hidden="true"
              ><span id="seconds">20</span><span class="timer-unit">秒</span></span
            >
          </div>
          <div
            class="meter"
            id="timer-meter"
            role="meter"
            aria-label="残り時間"
            aria-valuemin="0"
            aria-valuemax="20"
            aria-valuenow="20"
            aria-valuetext="残り20秒"
          >
            <div class="meter-fill" id="timer-fill"></div>
          </div>
        </div>
      </section>

      <section class="choices" aria-label="回答">
        <button type="button" class="choice" data-choice="safe" aria-pressed="false" disabled>
          <span class="glyph-slot" data-choice="safe"></span>
          <span class="choice-label">安全</span>
          <span class="choice-note"></span>
        </button>
        <button type="button" class="choice" data-choice="danger" aria-pressed="false" disabled>
          <span class="glyph-slot" data-choice="danger"></span>
          <span class="choice-label">危険</span>
          <span class="choice-note"></span>
        </button>
      </section>
      <p class="hint" id="hint" role="status" aria-live="polite">接続しています…</p>

      <section class="card results" aria-labelledby="results-title">
        <div class="row between">
          <h2 class="section-title" id="results-title">回答状況</h2>
          <span class="caption nums"><span id="total">0</span> 票</span>
        </div>
        <div class="results-list">
          <div class="result" data-choice="safe">
            <div class="result-head">
              <span class="result-label"
                ><span class="glyph-slot" data-choice="safe"></span>安全<span
                  class="correct-tag"
                  hidden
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
          <div class="result" data-choice="danger">
            <div class="result-head">
              <span class="result-label"
                ><span class="glyph-slot" data-choice="danger"></span>危険<span
                  class="correct-tag"
                  hidden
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
        <div class="verdict" id="verdict" hidden>
          <span class="glyph-slot" id="verdict-glyph"></span>
          <div>
            <p class="verdict-title" id="verdict-title"></p>
            <p class="caption" id="verdict-sub"></p>
          </div>
        </div>
        <p class="explanation" id="explanation" hidden></p>
      </section>
    </main>

    <footer class="foot">
      <span class="conn" id="conn" data-state="connecting"
        ><span class="dot" aria-hidden="true"></span><span id="conn-label">接続中…</span></span
      >
    </footer>
  </body>
</html>
`;
