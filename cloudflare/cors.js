import { ALLOWED_ORIGINS, BASE_CORS_HEADERS } from './constants.js';

function resolveAllowedOrigin(request) {
  const origin = request?.headers?.get('Origin') || '';
  return ALLOWED_ORIGINS.has(origin) ? origin : null;
}

export function handleCorsPreflight(request) {
  const headers = new Headers(BASE_CORS_HEADERS);
  const allowedOrigin = resolveAllowedOrigin(request);
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
  }
  return new Response(null, {
    status: 204,
    headers
  });
}

export function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(BASE_CORS_HEADERS)) {
    headers.set(key, value);
  }

  const allowedOrigin = resolveAllowedOrigin(request);
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
  } else {
    headers.delete('Access-Control-Allow-Origin');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
