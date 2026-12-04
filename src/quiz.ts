export type Choice = 'safe' | 'danger';
export type QuestionId = 'q1' | 'q2' | 'q3';

export interface Question {
  readonly id: QuestionId;
  readonly label: string;
  /** The Content-Security-Policy shown to the audience, exactly as written on the slide. */
  readonly policy: string;
  readonly answer: Choice;
  /** Shown once the host reveals the answer. */
  readonly explanation: string;
}

export const QUESTIONS: readonly Question[] = [
  {
    id: 'q1',
    label: 'Q1',
    policy: "default-src 'unsafe-inline' 'unsafe-eval'",
    answer: 'danger',
    explanation:
      "'unsafe-inline' はインラインの <script> とイベントハンドラーを、'unsafe-eval' は eval() を許可します。注入されたスクリプトがそのまま実行されるため、XSS を防げません。",
  },
  {
    id: 'q2',
    label: 'Q2',
    policy: "script-src 'self' 'nonce-{N}' 'strict-dynamic'",
    answer: 'safe',
    explanation:
      "正しい nonce を持つスクリプトだけが実行され、'strict-dynamic' でそのスクリプトが読み込むスクリプトにも信頼が引き継がれます。'strict-dynamic' に対応したブラウザーでは 'self' は無視されます。",
  },
  {
    id: 'q3',
    label: 'Q3',
    policy: "script-src 'self' 'nonce-{N}' 'strict-dynamic' 'unsafe-inline'",
    answer: 'safe',
    explanation:
      "nonce があると、CSP Level 2 以降のブラウザーは 'unsafe-inline' を無視します。'unsafe-inline' は nonce を理解しない古いブラウザー向けのフォールバックとしてだけ働きます。",
  },
];

export const QUESTION_IDS: ReadonlySet<string> = new Set(QUESTIONS.map((q) => q.id));

export function questionById(id: string): Question {
  return QUESTIONS.find((q) => q.id === id) ?? QUESTIONS[0]!;
}

/** The voting window the host starts. */
export const DURATION_MS = 20_000;

/**
 * How long after `endsAt` a vote still counts, for a tap made just before zero that is still on
 * its way. A forced close ends voting at once, without this grace.
 */
export const GRACE_MS = 750;
