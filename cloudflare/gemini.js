// gemini.js
// Gemini-powered recommendation engine for Home Feed and Search.
// Uses fixed prompt templates + structured JSON output, then resolves real playable
// YouTube videos via YouTube Data API v3 (when YOUTUBE_API_KEY is set) or InnerTube search
// so cards always have verified video IDs, thumbnails, durations, and view counts.

import {
  normalizeFeedResponse,
  extractRunsText,
  filterOutShortUrls
} from './normalizer.js';
import { searchWithYouTubeDataApi } from './youtubeSearch.js';
import {
  MIN_VIDEO_VIEWS,
  YT_DATA_API_BASE,
  DESKTOP_USER_AGENT,
  GEMINI_API_BASE,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  MAX_HISTORY_CONTINUATIONS,
  DEFAULT_SUBSCRIPTIONS_LIMIT,
  GEMINI_TIMEOUT_MS as DEFAULT_TIMEOUT_MS,
  GEMINI_MAX_RETRIES as DEFAULT_MAX_RETRIES,
  GEMINI_RETRY_BASE_DELAY_MS as DEFAULT_RETRY_BASE_DELAY_MS,
  GEMINI_CONTEXT_FETCH_TIMEOUT_MS as CONTEXT_FETCH_TIMEOUT_MS,
  MAX_RESOLVED_QUERIES,
  MAX_PROMPT_QUERY_LEN,
  MAX_PROMPT_FIELD_LEN,
  MAX_GEMINI_QUERY_LEN,
  GEMINI_USER_CACHE_TTL_MS as USER_CACHE_TTL_MS,
  GEMINI_SEARCH_CACHE_TTL_MS as SEARCH_CACHE_TTL_MS,
  GEMINI_CACHE_MAX_ENTRIES as MAX_CACHE_ENTRIES
} from './constants.js';
import HOME_RECOMMENDATION_PROMPT_TEMPLATE from './prompts/home-recommendations.md';
import SEARCH_RECOMMENDATION_PROMPT_TEMPLATE from './prompts/search-recommendations.md';

export { HOME_RECOMMENDATION_PROMPT_TEMPLATE, SEARCH_RECOMMENDATION_PROMPT_TEMPLATE };

const tasteContextCache = new Map();
const homeRecsCache = new Map();
const searchRecsCache = new Map();

/**
 * Strips control chars/newlines and truncates untrusted text before prompt interpolation.
 */
export function sanitizePromptText(value, maxLen = MAX_PROMPT_FIELD_LEN) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Single-pass template substitution so `$&`/`$$` or literal `{{TOKENS}}` inside
 * untrusted values can never corrupt or trigger secondary replacement.
 */
export function renderPromptTemplate(template, values) {
  return String(template || '').replace(/\{\{([A-Z_]+)\}\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : ''
  );
}

export function resolveGeminiApiKey(env) {
  if (env?.GEMINI_API_KEY && typeof env.GEMINI_API_KEY === 'string') {
    const trimmed = env.GEMINI_API_KEY.trim();
    if (trimmed) return trimmed;
  }
  if (typeof process !== 'undefined' && process.env?.GEMINI_API_KEY) {
    const trimmed = process.env.GEMINI_API_KEY.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export function resolveGeminiModel(env) {
  const raw = env?.GEMINI_MODEL || (typeof process !== 'undefined' ? process.env?.GEMINI_MODEL : null);
  if (raw && typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  return DEFAULT_GEMINI_MODEL;
}

export function resolveHistoryLimit(env) {
  const raw = env?.GEMINI_HISTORY_LIMIT ?? (typeof process !== 'undefined' ? process.env?.GEMINI_HISTORY_LIMIT : null);
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.min(parsed, MAX_HISTORY_LIMIT);
  }
  return DEFAULT_HISTORY_LIMIT;
}

function formatLineList(items, fallback = 'None available') {
  if (!Array.isArray(items) || items.length === 0) return `- ${fallback}`;
  return items.map((line) => `- ${line}`).join('\n');
}

function formatVideoContextLine(video) {
  const title = sanitizePromptText(video?.title, MAX_PROMPT_FIELD_LEN);
  if (!title) return '';
  const channel = sanitizePromptText(video?.channelTitle, MAX_PROMPT_FIELD_LEN);
  return channel ? `${title} — ${channel}` : title;
}

export function buildHomeRecommendationPrompt({
  subscriptions = [],
  watchedVideos = [],
  youtubeRecommendations = []
} = {}) {
  const subLines = subscriptions
    .filter((s) => typeof s === 'string')
    .map((s) => sanitizePromptText(s, MAX_PROMPT_FIELD_LEN))
    .filter(Boolean)
    .slice(0, DEFAULT_SUBSCRIPTIONS_LIMIT);

  const watchedLines = watchedVideos
    .map(formatVideoContextLine)
    .filter(Boolean);

  const recLines = youtubeRecommendations
    .map(formatVideoContextLine)
    .filter(Boolean);

  return renderPromptTemplate(HOME_RECOMMENDATION_PROMPT_TEMPLATE, {
    SUBSCRIPTIONS: formatLineList(subLines),
    HISTORY_COUNT: String(watchedLines.length),
    WATCHED_VIDEOS: formatLineList(watchedLines),
    YOUTUBE_RECOMMENDATIONS: formatLineList(recLines)
  });
}

export function buildSearchRecommendationPrompt({ query = '' } = {}) {
  return renderPromptTemplate(SEARCH_RECOMMENDATION_PROMPT_TEMPLATE, {
    QUERY: sanitizePromptText(query, MAX_PROMPT_QUERY_LEN)
  });
}

/**
 * Parses Gemini's JSON text response (tolerating accidental code fences)
 * into sanitized searchQueries and recommendedVideos arrays.
 */
export function parseGeminiPlan(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;

  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;

  const searchQueries = [];
  const seenQueries = new Set();
  if (Array.isArray(parsed.searchQueries)) {
    for (const q of parsed.searchQueries) {
      if (typeof q !== 'string') continue;
      const trimmed = sanitizePromptText(q, MAX_GEMINI_QUERY_LEN);
      const key = trimmed.toLowerCase();
      if (trimmed && !seenQueries.has(key)) {
        seenQueries.add(key);
        searchQueries.push(trimmed);
      }
      if (searchQueries.length >= 4) break;
    }
  }

  const recommendedVideos = [];
  if (Array.isArray(parsed.recommendedVideos)) {
    for (const v of parsed.recommendedVideos) {
      if (!v || typeof v !== 'object') continue;
      const title = typeof v.title === 'string' ? sanitizePromptText(v.title, MAX_GEMINI_QUERY_LEN) : '';
      const channel = typeof v.channel === 'string' ? sanitizePromptText(v.channel, MAX_PROMPT_FIELD_LEN) : '';
      if (title) {
        recommendedVideos.push({ title, channel });
      }
      if (recommendedVideos.length >= 4) break;
    }
  }

  const topicLabels = [];
  const seenLabels = new Set();
  if (Array.isArray(parsed.topicLabels)) {
    for (const label of parsed.topicLabels) {
      if (typeof label !== 'string') continue;
      const trimmed = sanitizePromptText(label, 60);
      const key = trimmed.toLowerCase();
      if (trimmed && !seenLabels.has(key)) {
        seenLabels.add(key);
        topicLabels.push(trimmed);
      }
      if (topicLabels.length >= 24) break;
    }
  }

  if (searchQueries.length === 0 && recommendedVideos.length === 0) return null;
  return topicLabels.length > 0
    ? { searchQueries, recommendedVideos, topicLabels }
    : { searchQueries, recommendedVideos };
}

/**
 * Calls the Gemini Developer API with JSON output mode and fail-open timeout handling.
 * Sends the API key via the x-goog-api-key header rather than a URL query parameter.
 */
const RETRYABLE_GEMINI_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callGeminiJson({
  prompt,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  scope = 'unknown'
}) {
  if (!prompt || !apiKey) return null;

  const maxAttempts = Math.max(1, Number(maxRetries || 0) + 1);
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const requestBody = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      thinkingConfig: {
        thinkingLevel: model.includes('flash-lite') ? 'minimal' : 'low'
      }
    }
  });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let shouldRetry = false;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: requestBody,
        signal: controller.signal
      });

      const durationMs = Date.now() - startedAt;
      if (!res.ok) {
        shouldRetry = RETRYABLE_GEMINI_STATUSES.has(res.status) && attempt < maxAttempts;
        console.warn('[Gemini]', JSON.stringify({
          event: 'gemini_request',
          scope,
          model,
          attempt,
          maxAttempts,
          outcome: 'http_error',
          status: res.status,
          retrying: shouldRetry,
          durationMs
        }));
        if (!shouldRetry) return null;
      } else {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts
          ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
          .join('') || '';

        const plan = parseGeminiPlan(text);
        if (!plan) {
          shouldRetry = attempt < maxAttempts;
          console.warn('[Gemini]', JSON.stringify({
            event: 'gemini_request',
            scope,
            model,
            attempt,
            maxAttempts,
            outcome: 'invalid_plan',
            status: res.status,
            retrying: shouldRetry,
            durationMs
          }));
          if (!shouldRetry) return null;
        } else {
          console.log('[Gemini]', JSON.stringify({
            event: 'gemini_request',
            scope,
            model,
            attempt,
            maxAttempts,
            outcome: 'ok',
            status: res.status,
            durationMs,
            queriesCount: plan.searchQueries.length,
            recommendedCount: plan.recommendedVideos.length
          }));
          return plan;
        }
      }
    } catch (err) {
      shouldRetry = attempt < maxAttempts;
      console.warn('[Gemini]', JSON.stringify({
        event: 'gemini_request',
        scope,
        model,
        attempt,
        maxAttempts,
        outcome: err?.name === 'AbortError' ? 'timeout' : 'error',
        retrying: shouldRetry,
        durationMs: Date.now() - startedAt
      }));
      if (!shouldRetry) return null;
    } finally {
      clearTimeout(timeoutId);
    }

    if (shouldRetry && retryBaseDelayMs > 0) {
      const delayMs = retryBaseDelayMs * Math.pow(2, attempt - 1);
      await sleep(delayMs);
    }
  }

  return null;
}

async function hashUserKey(authHeader, suffix = '') {
  const raw = `${authHeader || ''}|${suffix}`;
  const data = new TextEncoder().encode(raw);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function setBoundedCache(map, key, value, ttlMs = USER_CACHE_TTL_MS) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function getBoundedCache(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

/**
 * Extracts unique channel names from an InnerTube FEsubscriptions response.
 * Supports channel renderers as well as video feed items returned by TVHTML5.
 */
export function extractSubscriptionChannels(rawJson, limit = DEFAULT_SUBSCRIPTIONS_LIMIT) {
  if (!rawJson || typeof rawJson !== 'object') return [];

  const channels = [];
  const seen = new Set();

  const addChannel = (name) => {
    if (channels.length >= limit || typeof name !== 'string') return;
    const cleaned = name.trim();
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) return;
    seen.add(key);
    channels.push(cleaned);
  };

  function walk(node) {
    if (!node || channels.length >= limit) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === 'object') {
      const ch = node.channelRenderer || node.gridChannelRenderer || node.compactChannelRenderer;
      if (ch?.title) {
        addChannel(extractRunsText(ch.title));
      }
      for (const key in node) {
        if (key === 'responseContext' || key === 'frameworkUpdates') continue;
        walk(node[key]);
      }
    }
  }

  walk(rawJson);

  // Fallback / complement: pull channel names from normalized subscription videos (TVHTML5 FEsubscriptions)
  if (channels.length < limit) {
    const feed = normalizeFeedResponse(rawJson);
    for (const item of feed.items) {
      addChannel(item.channelTitle);
      if (channels.length >= limit) break;
    }
  }

  return channels;
}

async function fetchInnerTubeBrowse({ baseUrl, innertubeApiKey, forwardHeaders, context, browseId, continuation = null }) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONTEXT_FETCH_TIMEOUT_MS);

  const body = continuation
    ? {
        context: context || {
          client: { clientName: 'TVHTML5', clientVersion: '7.20240901.00.00', hl: 'en', gl: 'US' }
        },
        continuation
      }
    : {
        context: context || {
          client: { clientName: 'TVHTML5', clientVersion: '7.20240901.00.00', hl: 'en', gl: 'US' }
        },
        browseId
      };

  try {
    const res = await fetch(`${baseUrl}/browse?key=${innertubeApiKey}`, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchSubscriptionsFromDataApi({ forwardHeaders, limit = DEFAULT_SUBSCRIPTIONS_LIMIT }) {
  const authHeader = forwardHeaders?.get?.('Authorization') || '';
  if (!authHeader) return [];

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONTEXT_FETCH_TIMEOUT_MS);
  const maxResults = Math.min(50, Math.max(1, limit));

  try {
    const url = `${YT_DATA_API_BASE}/subscriptions?part=snippet&mine=true&order=relevance&maxResults=${maxResults}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': authHeader,
        'Accept': 'application/json'
      },
      signal: controller.signal
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data?.items)) return [];

    const channels = [];
    const seen = new Set();
    for (const item of data.items) {
      const title = typeof item?.snippet?.title === 'string' ? item.snippet.title.trim() : '';
      const key = title.toLowerCase();
      if (!title || seen.has(key)) continue;
      seen.add(key);
      channels.push(title);
      if (channels.length >= limit) break;
    }
    return channels;
  } catch {
    return [];
  } finally {
    clearTimeout(timeoutId);
  }
}

function appendUniqueVideos(target, seenIds, items, limit) {
  for (const v of items || []) {
    if (!v?.id || seenIds.has(v.id)) continue;
    seenIds.add(v.id);
    target.push({ id: v.id, title: v.title, channelTitle: v.channelTitle });
    if (target.length >= limit) break;
  }
}

async function fetchHistoryVideos({ baseUrl, innertubeApiKey, forwardHeaders, context, historyLimit }) {
  const videos = [];
  const seenIds = new Set();
  const gl = context?.client?.gl || 'US';

  let tvCount = 0;
  const tvRaw = await fetchInnerTubeBrowse({ baseUrl, innertubeApiKey, forwardHeaders, context, browseId: 'FEhistory' });
  if (tvRaw) {
    const tvFeed = normalizeFeedResponse(tvRaw);
    appendUniqueVideos(videos, seenIds, tvFeed.items, historyLimit);
    tvCount = videos.length;

    let continuation = tvFeed.continuationToken;
    for (let page = 0; page < MAX_HISTORY_CONTINUATIONS && continuation && videos.length < historyLimit; page++) {
      const nextRaw = await fetchInnerTubeBrowse({ baseUrl, innertubeApiKey, forwardHeaders, context, continuation });
      if (!nextRaw) break;
      const nextFeed = normalizeFeedResponse(nextRaw);
      appendUniqueVideos(videos, seenIds, nextFeed.items, historyLimit);
      tvCount = videos.length;
      continuation = nextFeed.continuationToken;
    }
  }

  // TVHTML5 FEhistory often returns very few items; fall back to WEB client context if sparse
  let webAdded = 0;
  if (videos.length < Math.min(5, historyLimit)) {
    const authHeader = forwardHeaders?.get?.('Authorization') || '';
    const webHeaders = new Headers({
      'Content-Type': 'application/json',
      'User-Agent': DESKTOP_USER_AGENT
    });
    if (authHeader) webHeaders.set('Authorization', authHeader);
    const webContext = {
      client: { clientName: 'WEB', clientVersion: '2.20240901.00.00', hl: 'en', gl }
    };
    const webRaw = await fetchInnerTubeBrowse({
      baseUrl,
      innertubeApiKey,
      forwardHeaders: webHeaders,
      context: webContext,
      browseId: 'FEhistory'
    });
    if (webRaw) {
      const before = videos.length;
      const webFeed = normalizeFeedResponse(webRaw);
      appendUniqueVideos(videos, seenIds, webFeed.items, historyLimit);
      webAdded = videos.length - before;
    }
  }

  let source = 'none';
  if (tvCount > 0 && webAdded > 0) source = 'tv+web';
  else if (tvCount > 0) source = 'tv';
  else if (webAdded > 0) source = 'web';

  return { videos, source };
}

/**
 * Fetches the signed-in user's subscribed channels (YouTube Data API v3 + InnerTube fallback)
 * and last N watched videos (FEhistory with continuation + WEB fallback) without likes.
 * Cached briefly per hashed Authorization header.
 */
export async function fetchUserTasteContext({
  baseUrl,
  innertubeApiKey,
  forwardHeaders,
  context,
  historyLimit = DEFAULT_HISTORY_LIMIT
}) {
  const authHeader = forwardHeaders?.get?.('Authorization') || '';
  if (!authHeader) {
    return { subscriptions: [], watchedVideos: [], watchedIds: new Set() };
  }

  const cacheKey = await hashUserKey(authHeader, `ctx:${historyLimit}`);
  const cached = getBoundedCache(tasteContextCache, cacheKey);
  if (cached) return cached;

  const [dataApiSubs, subsRaw, historyResult] = await Promise.all([
    fetchSubscriptionsFromDataApi({ forwardHeaders, limit: DEFAULT_SUBSCRIPTIONS_LIMIT }),
    fetchInnerTubeBrowse({ baseUrl, innertubeApiKey, forwardHeaders, context, browseId: 'FEsubscriptions' }),
    fetchHistoryVideos({ baseUrl, innertubeApiKey, forwardHeaders, context, historyLimit })
  ]);

  const innerTubeSubs = subsRaw ? extractSubscriptionChannels(subsRaw, DEFAULT_SUBSCRIPTIONS_LIMIT) : [];
  const subscriptions = [];
  const seenSubs = new Set();
  for (const ch of [...dataApiSubs, ...innerTubeSubs]) {
    const cleaned = typeof ch === 'string' ? ch.trim() : '';
    const key = cleaned.toLowerCase();
    if (!cleaned || seenSubs.has(key)) continue;
    seenSubs.add(key);
    subscriptions.push(cleaned);
    if (subscriptions.length >= DEFAULT_SUBSCRIPTIONS_LIMIT) break;
  }

  let subsSource = 'none';
  if (dataApiSubs.length > 0 && innerTubeSubs.length > 0 && subscriptions.length > dataApiSubs.length) {
    subsSource = 'data_api+innertube';
  } else if (dataApiSubs.length > 0) {
    subsSource = 'data_api';
  } else if (innerTubeSubs.length > 0) {
    subsSource = 'innertube';
  }

  const watchedVideos = historyResult.videos;
  const watchedIds = new Set(watchedVideos.map((v) => v.id).filter(Boolean));

  console.log('[Gemini]', JSON.stringify({
    event: 'gemini_taste_context',
    subsSource,
    subsCount: subscriptions.length,
    historySource: historyResult.source,
    historyCount: watchedVideos.length
  }));

  const result = { subscriptions, watchedVideos, watchedIds };
  if (subscriptions.length > 0 || watchedVideos.length > 0) {
    setBoundedCache(tasteContextCache, cacheKey, result);
  }
  return result;
}

function isEligibleGeminiVideo(item, excludeIds) {
  if (!item?.id) return false;
  if (excludeIds?.has(item.id)) return false;
  if (item.isWatched) return false;
  if (typeof item.viewCount === 'number' && item.viewCount < MIN_VIDEO_VIEWS) return false;
  return true;
}

async function runSearchCandidateQuery({
  query,
  region,
  youtubeApiKey,
  baseUrl,
  innertubeApiKey,
  forwardHeaders,
  context
}) {
  if (youtubeApiKey) {
    const res = await searchWithYouTubeDataApi({ query, region, apiKey: youtubeApiKey });
    return res.items || [];
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONTEXT_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(`${baseUrl}/search?key=${innertubeApiKey}`, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify({
        context: context || {
          client: { clientName: 'TVHTML5', clientVersion: '7.20240901.00.00', hl: 'en', gl: region || 'US' }
        },
        query,
        params: 'EgIQAQ=='
      }),
      signal: controller.signal
    });
    if (!res.ok) return [];
    const json = await res.json();
    const feed = normalizeFeedResponse(json);
    const filtered = feed.items.filter(
      (item) => !(typeof item.viewCount === 'number' && item.viewCount < MIN_VIDEO_VIEWS)
    );
    return await filterOutShortUrls(filtered);
  } catch {
    return [];
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Resolves Gemini's structured recommendation plan into real, playable YouTube VideoItems.
 * Picks results round-robin across queries for diversity and deduplicates by video ID.
 */
export async function resolveGeminiVideoQueries({
  plan,
  region = 'US',
  youtubeApiKey = null,
  baseUrl,
  innertubeApiKey,
  forwardHeaders,
  context,
  excludeIds = new Set(),
  maxQueries = MAX_RESOLVED_QUERIES
}) {
  if (!plan) return [];

  const queries = [];
  const seenQueries = new Set();
  const pushQuery = (q) => {
    const trimmed = String(q || '').trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seenQueries.has(key) || queries.length >= maxQueries) return;
    seenQueries.add(key);
    queries.push(trimmed);
  };

  const searchList = Array.isArray(plan.searchQueries) ? plan.searchQueries : [];
  const recList = (Array.isArray(plan.recommendedVideos) ? plan.recommendedVideos : []).map((rec) =>
    rec?.channel ? `${rec.title} ${rec.channel}` : rec?.title
  );
  const maxLen = Math.max(searchList.length, recList.length);
  for (let i = 0; i < maxLen && queries.length < maxQueries; i++) {
    if (i < searchList.length) pushQuery(searchList[i]);
    if (i < recList.length) pushQuery(recList[i]);
  }

  if (queries.length === 0) return [];

  const settled = await Promise.allSettled(
    queries.map((query) =>
      runSearchCandidateQuery({
        query,
        region,
        youtubeApiKey,
        baseUrl,
        innertubeApiKey,
        forwardHeaders,
        context
      })
    )
  );

  const buckets = settled
    .filter((r) => r.status === 'fulfilled' && Array.isArray(r.value))
    .map((r) => r.value.filter((item) => isEligibleGeminiVideo(item, excludeIds)));

  const resolved = [];
  const seenIds = new Set();
  let round = 0;
  let added = true;

  while (added && resolved.length < 16) {
    added = false;
    for (const bucket of buckets) {
      if (round < bucket.length) {
        const candidate = bucket[round];
        if (!seenIds.has(candidate.id)) {
          seenIds.add(candidate.id);
          resolved.push(candidate);
        }
        added = true;
      }
    }
    round++;
  }

  return resolved;
}

/**
 * Merges YouTube items with Gemini-resolved items without duplicates.
 * - 'youtube_weighted': favors actual YouTube recommendations (default 2 YouTube : 1 Gemini).
 * - 'interleave': alternates Gemini and YouTube recommendations for a balanced home feed.
 * - 'append_after_top': keeps top direct search matches first, then interleaves Gemini discoveries.
 */
export function mergeRecommendations(
  youtubeItems = [],
  geminiItems = [],
  { excludeIds = new Set(), pattern = 'interleave', topDirectCount = 3, youtubeWeight = 2 } = {}
) {
  const merged = [];
  const seen = new Set();

  const pushUnique = (item) => {
    if (!item?.id || seen.has(item.id) || excludeIds.has(item.id)) return;
    seen.add(item.id);
    merged.push(item);
  };

  const takeNextUnique = (list, cursorRef) => {
    while (cursorRef.idx < list.length) {
      const candidate = list[cursorRef.idx++];
      if (candidate?.id && !seen.has(candidate.id) && !excludeIds.has(candidate.id)) {
        seen.add(candidate.id);
        merged.push(candidate);
        return true;
      }
    }
    return false;
  };

  if (pattern === 'append_after_top') {
    const head = youtubeItems.slice(0, topDirectCount);
    const tail = youtubeItems.slice(topDirectCount);
    for (const item of head) pushUnique(item);

    const gCursor = { idx: 0 };
    const tCursor = { idx: 0 };
    while (gCursor.idx < geminiItems.length || tCursor.idx < tail.length) {
      takeNextUnique(geminiItems, gCursor);
      takeNextUnique(tail, tCursor);
    }
    return merged;
  }

  if (pattern === 'youtube_weighted') {
    const yCursor = { idx: 0 };
    const gCursor = { idx: 0 };
    const weight = Math.max(1, Number(youtubeWeight) || 2);
    while (yCursor.idx < youtubeItems.length || gCursor.idx < geminiItems.length) {
      for (let i = 0; i < weight; i++) {
        takeNextUnique(youtubeItems, yCursor);
      }
      takeNextUnique(geminiItems, gCursor);
    }
    return merged;
  }

  const gCursor = { idx: 0 };
  const yCursor = { idx: 0 };
  while (gCursor.idx < geminiItems.length || yCursor.idx < youtubeItems.length) {
    takeNextUnique(geminiItems, gCursor);
    takeNextUnique(youtubeItems, yCursor);
  }
  return merged;
}

/**
 * Enriches the default Home feed (FEwhat_to_watch) with Gemini recommendations generated from
 * the user's subscriptions, last N watched videos, and YouTube's home recommendations.
 * Fails open to the original feed when GEMINI_API_KEY is unset or Gemini fails/times out.
 */
export async function enrichHomeFeedWithGemini({
  feed,
  env,
  youtubeApiKey = null,
  baseUrl,
  innertubeApiKey,
  forwardHeaders,
  context,
  region = 'US'
}) {
  const apiKey = resolveGeminiApiKey(env);
  const authHeader = forwardHeaders?.get?.('Authorization') || '';
  if (!apiKey) {
    console.log('[Gemini]', JSON.stringify({ event: 'gemini_skipped', scope: 'home', reason: 'missing_api_key' }));
    return feed;
  }
  if (!authHeader || !feed?.items) {
    return feed;
  }

  const model = resolveGeminiModel(env);
  const historyLimit = resolveHistoryLimit(env);
  const cacheKey = await hashUserKey(authHeader, `home:${model}:${historyLimit}:${region}`);
  const cached = getBoundedCache(homeRecsCache, cacheKey);
  if (cached) {
    const merged = mergeRecommendations(feed.items, cached.geminiItems, {
      excludeIds: cached.watchedIds,
      pattern: 'youtube_weighted'
    });
    console.log('[Gemini]', JSON.stringify({
      event: 'gemini_cache_hit',
      scope: 'home',
      model,
      cachedCount: cached.geminiItems.length,
      mergedCount: merged.length
    }));
    return {
      ...feed,
      items: merged
    };
  }

  const taste = await fetchUserTasteContext({
    baseUrl,
    innertubeApiKey,
    forwardHeaders,
    context,
    historyLimit
  });

  const prompt = buildHomeRecommendationPrompt({
    subscriptions: taste.subscriptions,
    watchedVideos: taste.watchedVideos,
    youtubeRecommendations: feed.items
  });

  const plan = await callGeminiJson({ prompt, apiKey, model, scope: 'home' });
  if (!plan) return feed;

  const excludeIds = new Set(taste.watchedIds);
  for (const item of feed.items) {
    if (item?.id) excludeIds.add(item.id);
  }

  const geminiItems = await resolveGeminiVideoQueries({
    plan,
    region,
    youtubeApiKey,
    baseUrl,
    innertubeApiKey,
    forwardHeaders,
    context,
    excludeIds
  });

  const topicLabels = Array.isArray(plan.topicLabels) ? plan.topicLabels : [];

  if (geminiItems.length === 0) {
    if (topicLabels.length > 0) {
      setBoundedCache(homeRecsCache, cacheKey, {
        geminiItems: [],
        watchedIds: taste.watchedIds,
        topicLabels
      });
    }
    console.log('[Gemini]', JSON.stringify({
      event: 'gemini_merged',
      scope: 'home',
      subscriptionsCount: taste.subscriptions.length,
      watchedCount: taste.watchedVideos.length,
      youtubeCount: feed.items.length,
      geminiResolvedCount: 0,
      topicLabelsCount: topicLabels.length,
      mergedCount: feed.items.length
    }));
    return feed;
  }

  setBoundedCache(homeRecsCache, cacheKey, {
    geminiItems,
    watchedIds: taste.watchedIds,
    topicLabels
  });

  const merged = mergeRecommendations(feed.items, geminiItems, {
    excludeIds: taste.watchedIds,
    pattern: 'youtube_weighted'
  });

  console.log('[Gemini]', JSON.stringify({
    event: 'gemini_merged',
    scope: 'home',
    subscriptionsCount: taste.subscriptions.length,
    watchedCount: taste.watchedVideos.length,
    youtubeCount: feed.items.length,
    geminiResolvedCount: geminiItems.length,
    topicLabelsCount: topicLabels.length,
    mergedCount: merged.length
  }));

  return {
    ...feed,
    items: merged
  };
}

/**
 * Returns the cached Gemini-generated topicLabels for the current user's Home feed
 * so TypeSafe/Jev can classify and diversify candidates against them without extra calls.
 */
export async function getCachedHomeTopicLabels({ env, forwardHeaders, region = 'US' } = {}) {
  const authHeader = forwardHeaders?.get?.('Authorization') || '';
  if (!authHeader) return [];
  const model = resolveGeminiModel(env);
  const historyLimit = resolveHistoryLimit(env);
  const cacheKey = await hashUserKey(authHeader, `home:${model}:${historyLimit}:${region}`);
  const cached = getBoundedCache(homeRecsCache, cacheKey);
  return Array.isArray(cached?.topicLabels) ? cached.topicLabels : [];
}

/**
 * Enriches Search results with Gemini-generated video recommendations merged with
 * direct YouTube search results. Fails open to the original feed when GEMINI_API_KEY is unset.
 */
export async function enrichSearchWithGemini({
  feed,
  query,
  env,
  youtubeApiKey = null,
  baseUrl,
  innertubeApiKey,
  forwardHeaders,
  context,
  region = 'US'
}) {
  const apiKey = resolveGeminiApiKey(env);
  const trimmedQuery = sanitizePromptText(query, MAX_PROMPT_QUERY_LEN);
  if (!apiKey) {
    console.log('[Gemini]', JSON.stringify({ event: 'gemini_skipped', scope: 'search', reason: 'missing_api_key' }));
    return feed;
  }
  if (!trimmedQuery || !feed?.items) {
    return feed;
  }

  const model = resolveGeminiModel(env);
  const cacheKey = `${model}|${region}|${trimmedQuery.toLowerCase()}`;
  const cachedItems = getBoundedCache(searchRecsCache, cacheKey);
  if (cachedItems) {
    const merged = mergeRecommendations(feed.items, cachedItems.slice(), {
      pattern: 'append_after_top',
      topDirectCount: 3
    });
    console.log('[Gemini]', JSON.stringify({
      event: 'gemini_cache_hit',
      scope: 'search',
      model,
      cachedCount: cachedItems.length,
      mergedCount: merged.length
    }));
    return {
      ...feed,
      items: merged
    };
  }

  const prompt = buildSearchRecommendationPrompt({ query: trimmedQuery });
  const plan = await callGeminiJson({ prompt, apiKey, model, scope: 'search' });
  if (!plan) return feed;

  const excludeIds = new Set(feed.items.map((v) => v?.id).filter(Boolean));
  const geminiItems = await resolveGeminiVideoQueries({
    plan,
    region,
    youtubeApiKey,
    baseUrl,
    innertubeApiKey,
    forwardHeaders,
    context,
    excludeIds,
    maxQueries: 3
  });

  if (geminiItems.length === 0) {
    console.log('[Gemini]', JSON.stringify({
      event: 'gemini_merged',
      scope: 'search',
      youtubeCount: feed.items.length,
      geminiResolvedCount: 0,
      mergedCount: feed.items.length
    }));
    return feed;
  }

  setBoundedCache(searchRecsCache, cacheKey, geminiItems.slice(), SEARCH_CACHE_TTL_MS);

  const merged = mergeRecommendations(feed.items, geminiItems, {
    pattern: 'append_after_top',
    topDirectCount: 3
  });

  console.log('[Gemini]', JSON.stringify({
    event: 'gemini_merged',
    scope: 'search',
    youtubeCount: feed.items.length,
    geminiResolvedCount: geminiItems.length,
    mergedCount: merged.length
  }));

  return {
    ...feed,
    items: merged
  };
}
