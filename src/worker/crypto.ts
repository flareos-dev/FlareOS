import { argon2id } from '@noble/hashes/argon2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function generateUuid(): string {
  return crypto.randomUUID();
}

export function generateSecureToken(bytesLength = 32): string {
  const bytes = randomBytes(bytesLength);
  return toBase64Url(bytes);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? utf8ToBytes(input) : input;
  return bytesToHex(sha256(data));
}

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const codeVerifier = generateSecureToken(32);
  const digest = sha256(utf8ToBytes(codeVerifier));
  const codeChallenge = toBase64Url(digest);
  return { codeVerifier, codeChallenge };
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Hash password using Argon2id (OWASP-recommended parameters tuned for Workers/Node latency).
 * Format: $argon2id$v=19$m=16384,t=2,p=1$<salt_b64>$<hash_b64>
 */
export function hashPasswordArgon2id(password: string): string {
  const salt = randomBytes(16);
  const m = 16384; // 16 MiB (fits within Cloudflare Workers 128MB isolate memory safely)
  const t = 2;
  const p = 1;
  const dk = argon2id(utf8ToBytes(password), salt, { m, t, p, dkLen: 32 });
  return `$argon2id$v=19$m=${m},t=${t},p=${p}$${toBase64Url(salt)}$${toBase64Url(dk)}`;
}

export function verifyPasswordArgon2id(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[1] !== 'argon2id') {
      return false;
    }
    const paramPairs = parts[3].split(',');
    const params: Record<string, number> = {};
    for (const pair of paramPairs) {
      const [k, v] = pair.split('=');
      params[k] = Number(v);
    }
    const salt = fromBase64Url(parts[4]);
    const expected = fromBase64Url(parts[5]);
    const derived = argon2id(utf8ToBytes(password), salt, {
      m: params.m || 16384,
      t: params.t || 2,
      p: params.p || 1,
      dkLen: expected.length,
    });
    return constantTimeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function deriveAes256Key(masterSecret: string): Promise<CryptoKey> {
  // Always derive a uniform 256-bit key from the configured secret via SHA-256
  const rawHash = sha256(utf8ToBytes(masterSecret));
  return crypto.subtle.importKey('raw', toArrayBuffer(rawHash), { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function encryptSecret(
  plaintext: string,
  masterKey: string,
  keyVersion = 'v1'
): Promise<{ ciphertext: string; iv: string; keyVersion: string }> {
  if (!masterKey) {
    throw new Error('Encryption key is not configured');
  }
  const key = await deriveAes256Key(masterKey);
  const ivBytes = randomBytes(12);
  const encoded = textEncoder.encode(plaintext);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(ivBytes) },
    key,
    toArrayBuffer(encoded)
  );
  return {
    ciphertext: toBase64Url(new Uint8Array(encrypted)),
    iv: toBase64Url(ivBytes),
    keyVersion,
  };
}

export async function decryptSecret(
  ciphertext: string,
  iv: string,
  masterKey: string
): Promise<string> {
  if (!masterKey) {
    throw new Error('Encryption key is not configured');
  }
  const key = await deriveAes256Key(masterKey);
  const ivBytes = fromBase64Url(iv);
  const cipherBytes = fromBase64Url(ciphertext);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(ivBytes) },
    key,
    toArrayBuffer(cipherBytes)
  );
  return textDecoder.decode(decrypted);
}

/**
 * Redacts potential secrets/tokens from error messages or logs before persisting or returning.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/([A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, '[REDACTED_JWT]')
    .replace(/(cfat_|cfoa_|v1\.[a-f0-9]{20,})/gi, '[REDACTED_CF_TOKEN]')
    .replace(/(client_secret=)[^&\s]+/gi, '$1[REDACTED]');
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(textEncoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, toArrayBuffer(textEncoder.encode(message)));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyHmacSha256Hex(
  secret: string,
  message: string,
  providedHex: string
): Promise<boolean> {
  try {
    const clean = providedHex.trim().replace(/^sha256=/i, '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(clean)) return false;
    const expected = await hmacSha256Hex(secret, message);
    return constantTimeEqual(textEncoder.encode(expected), textEncoder.encode(clean));
  } catch {
    return false;
  }
}

