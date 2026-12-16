// AES-256-GCM encryption for integration credentials at rest in D1.
// Key: CREDENTIALS_KEY secret = 32 random bytes, base64 (`openssl rand -base64 32`).
async function key(b64: string) {
  if (!b64) throw new Error('CREDENTIALS_KEY secret is not set');
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('CREDENTIALS_KEY must be 32 bytes (base64)');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const b64 = (u: Uint8Array) => { let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
export async function encryptJson(k: string, obj: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(k), new TextEncoder().encode(JSON.stringify(obj))));
  return `enc:v1:${b64(iv)}:${b64(ct)}`;
}
export async function decryptJson<T = Record<string, string>>(k: string, s: string): Promise<T> {
  if (!s.startsWith('enc:v1:')) return JSON.parse(s || '{}');        // legacy plaintext rows
  const [, , ivs, cts] = s.split(':');
  const dec = (x: string) => Uint8Array.from(atob(x), c => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: dec(ivs) }, await key(k), dec(cts));
  return JSON.parse(new TextDecoder().decode(pt));
}
