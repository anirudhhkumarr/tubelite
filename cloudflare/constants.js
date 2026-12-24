// constants.js
// Centralized configuration constants for the TubeLite Cloudflare Worker gateway.

// Request / Gateway limits
export const MAX_BODY_BYTES = 64 * 1024;
export const ALLOWED_ENDPOINTS = new Set(['browse', 'next', 'search', 'player', 'feedback']);

// Video filtering & Shorts detection
export const MIN_VIDEO_VIEWS = 1000;
export const MIN_RECOMMENDATION_VIEWS = MIN_VIDEO_VIEWS;
export const MAX_SHORTS_DURATION_SECONDS = 180;
export const SHORTS_HASHTAG_RE = /#shorts?\b/i;
export const SHORTS_URL_CACHE_MAX = 1000;
export const SHORTS_TRUE_TTL_MS = 6 * 60 * 60 * 1000;
export const SHORTS_FALSE_TTL_MS = 60 * 60 * 1000;
export const SHORTS_CHECK_TIMEOUT_MS = 1500;
export const SHORTS_CHECK_CONCURRENCY = 12;
export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// InnerTube / YouTube endpoints & client identity
export const YT_BASE_URL = 'https://www.youtube.com/youtubei/v1';
export const YT_GOOGLE_APIS_BASE_URL = 'https://youtubei.googleapis.com/youtubei/v1';
export const YT_DATA_API_BASE = 'https://www.googleapis.com/youtube/v3';
export const INNERTUBE_API_KEY = 'AIzaSyDCU8hByM-4DrUqRUYnGn-3llEO78bcxq8';
export const SEARCH_TOKEN_PREFIX = 'ytv3:';
export const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;

export const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
export const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
export const TV_USER_AGENT =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.289 Safari/537.36 WebAppManager';

// Response edge cache
export const RESPONSE_CACHE_TTL_MS = 30 * 1000;
export const RESPONSE_CACHE_MAX_ENTRIES = 200;

// OAuth token verification
export const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
export const EXPECTED_CLIENT_ID = '861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com';
export const REQUIRED_SCOPE = 'https://www.googleapis.com/auth/youtube';
export const AUTH_CACHE_TTL_MS = 5 * 60 * 1000;
export const AUTH_CACHE_MAX_ENTRIES = 200;

// CORS
export const ALLOWED_ORIGINS = new Set([
  'https://anirudhhkumarr.github.io',
  'http://localhost:5173',
  'http://127.0.0.1:5173'
]);

export const BASE_CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-YouTube-Client-Name, X-YouTube-Client-Version',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff',
  'Vary': 'Origin'
};

// Telemetry proxy
export const ALLOWED_TELEMETRY_HOSTS = new Set([
  's.youtube.com',
  'www.youtube.com',
  'youtube.com'
]);

// TypeSafe System One (Jev) Curator — ranking
export const JEV_API_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-preview';
export const CURATOR_TIMEOUT_MS = 4000;
export const MAX_CURATION_ITEMS = 25;
export const SAME_TOPIC_THRESHOLD = 0.65;
export const MAX_SAME_TOPIC_PAIRS = 30;

// Gemini (Type 2) — structured JSON recommendation generation
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_HISTORY_LIMIT = 10;
export const MAX_HISTORY_LIMIT = 50;
export const MAX_HISTORY_CONTINUATIONS = 1;
export const DEFAULT_SUBSCRIPTIONS_LIMIT = 50;
export const GEMINI_TIMEOUT_MS = 60000;
export const GEMINI_MAX_RETRIES = 3;
export const GEMINI_RETRY_BASE_DELAY_MS = 500;
export const GEMINI_CONTEXT_FETCH_TIMEOUT_MS = 5000;
export const MAX_RESOLVED_QUERIES = 4;
export const MAX_PROMPT_QUERY_LEN = 200;
export const MAX_PROMPT_FIELD_LEN = 120;
export const MAX_GEMINI_QUERY_LEN = 120;
export const GEMINI_USER_CACHE_TTL_MS = 10 * 60 * 1000;
export const GEMINI_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
export const GEMINI_CACHE_MAX_ENTRIES = 50;
