// auth.js
// Validates YouTube TV OAuth 2.0 Bearer tokens via Google tokeninfo with bounded SHA-256 caching.

const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const EXPECTED_CLIENT_ID = '861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com';
const REQUIRED_SCOPE = 'https://www.googleapis.com/auth/youtube';
const MAX_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

const verifiedTokenCache = new Map();

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function extractBearerToken(request) {
  const authHeader = request?.headers?.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function clearTokenCache() {
  verifiedTokenCache.clear();
}

export async function verifyBearerToken(request) {
  const token = extractBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, error: 'Authorization Bearer token required' };
  }

  const tokenHash = await sha256Hex(token);
  const cachedExpiresAt = verifiedTokenCache.get(tokenHash);
  if (cachedExpiresAt && Date.now() < cachedExpiresAt) {
    return { ok: true, token };
  }
  if (cachedExpiresAt) {
    verifiedTokenCache.delete(tokenHash);
  }

  try {
    const res = await fetch(`${TOKENINFO_URL}?access_token=${encodeURIComponent(token)}`);
    if (!res.ok) {
      return { ok: false, status: 401, error: 'Invalid or expired access token' };
    }

    const info = await res.json();
    const scopes = typeof info?.scope === 'string' ? info.scope.split(/\s+/) : [];
    const expiresInSec = Number(info?.expires_in || 0);

    if (info?.aud !== EXPECTED_CLIENT_ID || !scopes.includes(REQUIRED_SCOPE) || expiresInSec <= 0) {
      return { ok: false, status: 401, error: 'Token does not match LiteTube client or scope' };
    }

    const ttlMs = Math.min(MAX_CACHE_TTL_MS, expiresInSec * 1000);
    if (verifiedTokenCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = verifiedTokenCache.keys().next().value;
      verifiedTokenCache.delete(oldestKey);
    }
    verifiedTokenCache.set(tokenHash, Date.now() + ttlMs);

    return { ok: true, token };
  } catch {
    return { ok: false, status: 502, error: 'Unable to verify access token' };
  }
}
