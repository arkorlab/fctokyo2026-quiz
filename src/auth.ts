const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (key === undefined) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]);
    keys.set(secret, key);
  }
  return key;
}

async function sign(secret: string, message: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(message));
  return base64url(new Uint8Array(signature).slice(0, 18));
}

/** Compares two strings in time that depends on their hashes only, never on where they differ. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const left = new Uint8Array(x);
  const right = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

/** A signed value `payload.signature`; returns the payload if the signature holds. */
export async function verifySigned(secret: string, purpose: string, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const payload = value.slice(0, dot);
  const expected = await sign(secret, `${purpose}:${payload}`);
  return (await safeEqual(expected, value.slice(dot + 1))) ? payload : undefined;
}

export async function createSigned(secret: string, purpose: string, payload: string): Promise<string> {
  return `${payload}.${await sign(secret, `${purpose}:${payload}`)}`;
}

export function randomId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}
