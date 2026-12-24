import { handleCorsPreflight, withCors } from './cors.js';
import { handleInnerTubeRequest } from './innertube.js';
import { handleTelemetryRequest } from './telemetry.js';
import { verifyBearerToken } from './auth.js';
import { MAX_BODY_BYTES } from './constants.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Handle CORS Preflight
    if (request.method === 'OPTIONS') {
      return handleCorsPreflight(request);
    }

    // 2. Public Health check
    if (url.pathname === '/' || url.pathname === '/api/health') {
      return withCors(
        new Response(JSON.stringify({ status: 'ok', service: 'litetube-gateway' }), {
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }

    const isTelemetry = url.pathname.startsWith('/api/telemetry') || url.pathname.startsWith('/api/stats');
    const isInnerTube = url.pathname.startsWith('/api/innertube/');

    if (!isTelemetry && !isInnerTube) {
      return withCors(
        new Response(JSON.stringify({ error: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }

    // 3. Per-IP Rate Limit (when Cloudflare rate limit binding is configured)
    if (env?.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function') {
      const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.RATE_LIMITER.limit({ key: clientIp });
      if (!success) {
        return withCors(
          new Response(JSON.stringify({ error: 'Too Many Requests' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' }
          }),
          request
        );
      }
    }

    // 4. Request Body Size Cap
    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return withCors(
        new Response(JSON.stringify({ error: 'Payload Too Large' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }

    // 5. Require verified YouTube TV OAuth Bearer token for all API routes
    const auth = await verifyBearerToken(request);
    if (!auth.ok) {
      return withCors(
        new Response(JSON.stringify({ error: auth.error }), {
          status: auth.status,
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }

    // 6. Telemetry Gateway
    if (isTelemetry) {
      return handleTelemetryRequest(request, url, env, ctx);
    }

    // 7. InnerTube Gateway
    return handleInnerTubeRequest(request, url, env, ctx);
  }
};
