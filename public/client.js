// Shared by the participant and host screens: the server clock, the live state stream, and the
// pieces of markup both draw.

/* ------------------------------------------------------------------ clock --------------------- */

/**
 * The server's clock, estimated NTP-style: of several round trips to /api/time, the one with the
 * shortest round trip gives the offset (server time at the midpoint, less local time). The countdown
 * is always endsAt − server now, so every screen reaches zero together, whatever its own clock says.
 */
export const clock = {
  offset: 0,
  rtt: Infinity,
  now() {
    return Date.now() + this.offset;
  },
  async sync(samples = 5) {
    let best;
    for (let i = 0; i < samples; i++) {
      try {
        const sentAt = performance.now();
        const response = await fetch('/api/time', { cache: 'no-store' });
        const receivedAt = performance.now();
        const localNow = Date.now();
        const { now } = await response.json();
        const rtt = receivedAt - sentAt;
        const offset = now + rtt / 2 - localNow;
        if (best === undefined || rtt < best.rtt) best = { rtt, offset };
      } catch {
        // A lost sample is just one fewer to choose from.
      }
    }
    if (best !== undefined) {
      this.offset = best.offset;
      this.rtt = best.rtt;
    }
    return best;
  },
};

/* ------------------------------------------------------------------ stream -------------------- */

/**
 * The live state: server-sent events, which the browser reconnects by itself when the server ends a
 * stream. If events cannot get through (a proxy that buffers them, three failures in a row), the
 * screen polls /api/state every second instead, and tries events again a minute later.
 */
export function subscribe({ observer = false, onState, onConnection }) {
  const query = observer ? '?observer=1' : '';
  let source;
  let pollTimer;
  let retryTimer;
  let mode = 'idle';
  let failures = 0;
  let lastMessageAt = 0;
  let openedAt = 0;
  let lastHeartbeatAt = 0;
  let latestVersionKey = '';

  const deliver = (state) => {
    lastMessageAt = Date.now();
    latestVersionKey = `${state.version}`;
    onState(state);
  };

  const closeSource = () => {
    if (source !== undefined) {
      source.close();
      source = undefined;
    }
  };

  const openEvents = () => {
    stopPolling();
    closeSource();
    mode = 'sse';
    openedAt = Date.now();
    onConnection(lastMessageAt === 0 ? 'connecting' : 'reconnecting');
    source = new EventSource(`/api/stream${query}`);
    source.onmessage = (event) => {
      failures = 0;
      onConnection('live');
      try {
        deliver(JSON.parse(event.data));
      } catch {
        // Ignore a malformed event; the next one replaces it.
      }
    };
    source.onerror = () => {
      failures++;
      onConnection('reconnecting');
      if (failures >= 3) {
        startPolling();
      } else if (source !== undefined && source.readyState === EventSource.CLOSED) {
        // An HTTP error closes an EventSource for good: open a new one.
        clearTimeout(retryTimer);
        retryTimer = setTimeout(openEvents, 1500);
      }
    };
  };

  const poll = async () => {
    const now = Date.now();
    const beat = !observer && now - lastHeartbeatAt >= 20_000;
    try {
      const response = await fetch(`/api/state${observer ? '?observer=1' : beat ? '?hb=1' : ''}`, {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(String(response.status));
      if (beat) lastHeartbeatAt = now;
      onConnection('polling');
      deliver(await response.json());
    } catch {
      onConnection('reconnecting');
    }
  };

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }

  function startPolling() {
    closeSource();
    if (mode === 'poll') return;
    mode = 'poll';
    const pollingSince = Date.now();
    poll();
    pollTimer = setInterval(() => {
      if (Date.now() - pollingSince > 60_000) {
        failures = 0;
        openEvents();
        return;
      }
      poll();
    }, 1000);
  }

  // A stream that has gone quiet (the server sends at least every 15 s) is replaced.
  const watchdog = setInterval(() => {
    if (mode !== 'sse') return;
    const quietFor = Date.now() - Math.max(lastMessageAt, openedAt);
    if (quietFor > 25_000) {
      failures++;
      if (failures >= 3) startPolling();
      else openEvents();
    }
  }, 5000);

  const pause = () => {
    closeSource();
    stopPolling();
    clearTimeout(retryTimer);
    mode = 'idle';
  };

  // Phones lock and tabs hide: hold no connection while nobody looks, and catch up on return.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      pause();
    } else {
      clock.sync(3);
      openEvents();
    }
  });

  openEvents();
  return {
    refresh: () => (mode === 'poll' ? poll() : undefined),
    get versionKey() {
      return latestVersionKey;
    },
    stop() {
      pause();
      clearInterval(watchdog);
    },
  };
}

/* ------------------------------------------------------------------ helpers ------------------- */

export const CHOICE_LABEL = { safe: '安全', danger: '危険' };

const GLYPH_PATH = { safe: 'm8 12.5 2.5 2.5L16 9.5', danger: 'm9 9 6 6m0-6-6 6' };

/** The filled disc with a check (安全) or a cross (危険), as Arkor's status badges draw them. */
export function glyph(choice) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'glyph');
  svg.dataset.choice = choice;
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '11');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', GLYPH_PATH[choice]);
  svg.append(circle, path);
  return svg;
}

const RISKY = new Set(["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", '*', 'data:']);

/** Renders a policy as directives and source expressions that never break in the middle. */
export function renderPolicy(container, policy) {
  container.replaceChildren();
  const code = document.createElement('code');
  const directives = policy
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  directives.forEach((directive, i) => {
    const [name, ...sources] = directive.split(/\s+/);
    const nameEl = document.createElement('span');
    nameEl.className = 'directive token';
    nameEl.textContent = name;
    code.append(nameEl);
    for (const source of sources) {
      code.append(' ');
      const token = document.createElement('span');
      token.className = RISKY.has(source) ? 'token token-risky' : 'token';
      token.textContent = source;
      code.append(token);
    }
    if (i < directives.length - 1) code.append('; ');
  });
  container.append(code);
}

/** Writes an explanation, setting quoted CSP keywords such as 'unsafe-inline' as code. */
export function renderExplanation(container, text) {
  container.replaceChildren();
  for (const part of (text ?? '').split(/('[^']+')/u)) {
    if (/^'[^']+'$/u.test(part)) {
      const code = document.createElement('code');
      code.textContent = part;
      container.append(code);
    } else if (part !== '') {
      container.append(part);
    }
  }
}

/** Shares of a two-way vote that always add up to 100. */
export function shares(counts) {
  const total = counts.safe + counts.danger;
  if (total === 0) return { safe: 0, danger: 0, total };
  const safe = Math.round((counts.safe / total) * 100);
  return { safe, danger: 100 - safe, total };
}

/** The phase as of the server's clock now, which may be past an `endsAt` the server has not re-sent. */
export function currentPhase(state) {
  if (state === undefined) return 'loading';
  if (state.phase === 'open' && state.endsAt !== null && clock.now() >= state.endsAt) return 'closed';
  return state.phase;
}

export function remainingMs(state) {
  if (state === undefined || state.endsAt === null) return state?.durationMs ?? 0;
  if (state.phase === 'idle') return state.durationMs;
  return Math.max(0, Math.min(state.durationMs, state.endsAt - clock.now()));
}

export const PHASE_LABEL = {
  loading: '接続中',
  idle: '受付前',
  open: '受付中',
  closed: '締切',
  revealed: '正解発表',
};

export function phaseTone(phase) {
  if (phase === 'open') return 'open';
  if (phase === 'revealed') return 'live';
  return 'neutral';
}

export const CONNECTION_LABEL = {
  connecting: '接続中…',
  live: 'リアルタイム接続中',
  polling: '更新中（ポーリング）',
  reconnecting: '再接続中…',
};

export async function postJSON(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    credentials: 'same-origin',
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // An empty or non-JSON body leaves `data` empty.
  }
  return { status: response.status, ok: response.ok, data };
}
