import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const WORKER_URL = 'https://litetube-gateway.anirudhkumar.workers.dev';

async function fetchWithRetry(url, options = {}, maxRetries = 2) {
  for (let i = 0; i <= maxRetries; i++) {
    try {
      const r = await fetch(url, options);
      if (r.status === 200 || r.status === 204 || r.status === 401 || r.status === 404 || i === maxRetries) {
        return r;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (e) {
      if (i === maxRetries) throw e;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

describe('Cloudflare Worker Gateway - Live Endpoint Tests', () => {
  it('returns health check status with nosniff header', async () => {
    const res = await fetchWithRetry(`${WORKER_URL}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const data = await res.json();
    assert.equal(data.status, 'ok');
    assert.equal(data.service, 'litetube-gateway');
  });

  it('handles CORS OPTIONS preflight for allowed and disallowed origins', async () => {
    const allowed = await fetchWithRetry(`${WORKER_URL}/api/innertube/browse`, {
      method: 'OPTIONS',
      headers: {
        'Origin': 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.ok(!(allowed.headers.get('access-control-allow-headers') || '').includes('X-YouTube-Cookie'));

    const denied = await fetchWithRetry(`${WORKER_URL}/api/innertube/browse`, {
      method: 'OPTIONS',
      headers: {
        'Origin': 'https://evil.example.com',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(denied.status, 204);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  });

  it('rejects unauthenticated requests to browse, search, and telemetry with 401', async () => {
    const browseRes = await fetchWithRetry(`${WORKER_URL}/api/innertube/browse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browseId: 'FEwhat_to_watch' })
    });
    assert.equal(browseRes.status, 401);

    const searchRes = await fetchWithRetry(`${WORKER_URL}/api/innertube/search?q=nature`);
    assert.equal(searchRes.status, 401);

    const telemetryRes = await fetchWithRetry(`${WORKER_URL}/api/telemetry/ping?url=https%3A%2F%2Fs.youtube.com%2Fapi%2Fstats%2Fplayback`);
    assert.equal(telemetryRes.status, 401);
  });

  it('rejects forged Bearer tokens with 401', async () => {
    const res = await fetchWithRetry(`${WORKER_URL}/api/innertube/search?q=nature`, {
      headers: { 'Authorization': 'Bearer forged-invalid-token' }
    });
    assert.equal(res.status, 401);
  });

  it('returns 404 for unknown endpoints', async () => {
    const res = await fetchWithRetry(`${WORKER_URL}/api/unknown_endpoint`);
    assert.equal(res.status, 404);
  });
});
