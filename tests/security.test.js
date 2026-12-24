import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloudflare/worker.js';
import { verifyBearerToken, clearTokenCache } from '../cloudflare/auth.js';
import { withCors, handleCorsPreflight } from '../cloudflare/cors.js';

const TV_CLIENT_ID = '861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com';

describe('Cloudflare Worker Security Hardening', () => {
  it('CORS allowlists only LiteTube origins, strips X-YouTube-Cookie, and sets nosniff', () => {
    const allowedReq = new Request('https://worker.test/api/health', {
      headers: { 'Origin': 'https://anirudhhkumarr.github.io' }
    });
    const allowedRes = withCors(new Response('ok'), allowedReq);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'https://anirudhhkumarr.github.io');
    assert.equal(allowedRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(allowedRes.headers.get('vary'), 'Origin');
    assert.ok(!(allowedRes.headers.get('access-control-allow-headers') || '').includes('X-YouTube-Cookie'));

    const deniedReq = new Request('https://worker.test/api/health', {
      headers: { 'Origin': 'https://evil.example.com' }
    });
    const deniedPreflight = handleCorsPreflight(deniedReq);
    assert.equal(deniedPreflight.status, 204);
    assert.equal(deniedPreflight.headers.get('access-control-allow-origin'), null);
  });

  it('verifyBearerToken enforces presence, client ID, scope, and caches valid tokens', async () => {
    clearTokenCache();
    assert.equal((await verifyBearerToken(new Request('https://worker.test'))).status, 401);
    assert.equal((await verifyBearerToken(new Request('https://worker.test', { headers: { Authorization: 'Basic abc' } }))).status, 401);

    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      // Wrong audience rejected
      globalThis.fetch = async () => new Response(JSON.stringify({
        aud: 'other-client.apps.googleusercontent.com',
        scope: 'https://www.googleapis.com/auth/youtube',
        expires_in: '3600'
      }), { status: 200 });
      assert.equal((await verifyBearerToken(new Request('https://worker.test', {
        headers: { Authorization: 'Bearer wrong-aud-token' }
      }))).status, 401);

      // Valid token accepted and cached
      globalThis.fetch = async () => {
        calls++;
        return new Response(JSON.stringify({
          aud: TV_CLIENT_ID,
          scope: 'https://www.googleapis.com/auth/youtube',
          expires_in: '3600'
        }), { status: 200 });
      };
      const req = new Request('https://worker.test', { headers: { Authorization: 'Bearer valid-tv-token' } });
      assert.equal((await verifyBearerToken(req)).ok, true);
      assert.equal((await verifyBearerToken(req)).ok, true);
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = originalFetch;
      clearTokenCache();
    }
  });

  it('worker rejects unauthenticated requests, oversized bodies, rate-limited callers, and disallowed endpoints', async () => {
    clearTokenCache();

    // Unauthenticated API route -> 401
    const unauth = await worker.fetch(new Request('https://worker.test/api/innertube/browse', { method: 'POST' }), {}, {});
    assert.equal(unauth.status, 401);

    // Rate limited -> 429
    const limited = await worker.fetch(
      new Request('https://worker.test/api/innertube/browse', { method: 'POST' }),
      { RATE_LIMITER: { async limit() { return { success: false }; } } },
      {}
    );
    assert.equal(limited.status, 429);

    // Oversized body -> 413
    const tooBig = await worker.fetch(
      new Request('https://worker.test/api/innertube/browse', {
        method: 'POST',
        headers: { 'Content-Length': String(128 * 1024), 'Authorization': 'Bearer t' }
      }),
      {},
      {}
    );
    assert.equal(tooBig.status, 413);

    // Disallowed InnerTube endpoint -> 404 even when authenticated
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({
        aud: TV_CLIENT_ID,
        scope: 'https://www.googleapis.com/auth/youtube',
        expires_in: '3600'
      }), { status: 200 });
      const badEndpoint = await worker.fetch(
        new Request('https://worker.test/api/innertube/account/account_menu', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer valid-tv-token-2' }
        }),
        {},
        {}
      );
      assert.equal(badEndpoint.status, 404);
    } finally {
      globalThis.fetch = originalFetch;
      clearTokenCache();
    }
  });
});
