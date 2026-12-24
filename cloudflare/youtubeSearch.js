// youtubeSearch.js
// Official YouTube Data API v3 search adapter for Cloudflare Worker Gateway.
// Returns standardized FeedResponse payloads with zero client-side AST parsing.

import {
  formatRelativeDate,
  hasShortsHashtag,
  hasPortraitThumbnail,
  filterOutShortUrls
} from './normalizer.js';
import {
  MIN_VIDEO_VIEWS,
  MAX_SHORTS_DURATION_SECONDS,
  YT_DATA_API_BASE,
  SEARCH_TOKEN_PREFIX as TOKEN_PREFIX,
  SEARCH_CACHE_TTL_MS
} from './constants.js';

const searchCache = new Map();

export function resolveYouTubeApiKey(env) {
  if (env?.YOUTUBE_API_KEY && typeof env.YOUTUBE_API_KEY === 'string') {
    return env.YOUTUBE_API_KEY.trim();
  }
  if (typeof process !== 'undefined' && process.env?.YOUTUBE_API_KEY) {
    return process.env.YOUTUBE_API_KEY.trim();
  }
  return null;
}

export function parseIsoDuration(iso) {
  if (!iso || typeof iso !== 'string') return { duration: '', durationSeconds: null };
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return { duration: '', durationSeconds: null };

  const hours = parseInt(match[1] || '0', 10);
  const minutes = parseInt(match[2] || '0', 10);
  const seconds = parseInt(match[3] || '0', 10);
  const total = hours * 3600 + minutes * 60 + seconds;

  const pad = (n) => String(n).padStart(2, '0');
  const duration = hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${minutes}:${pad(seconds)}`;

  return { duration, durationSeconds: total };
}

export function formatViewCountLabel(count) {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return '';
  if (count === 0) return 'No views';
  if (count >= 1_000_000_000) {
    const val = (count / 1_000_000_000).toFixed(count >= 10_000_000_000 ? 0 : 1).replace(/\.0$/, '');
    return `${val}B views`;
  }
  if (count >= 1_000_000) {
    const val = (count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1).replace(/\.0$/, '');
    return `${val}M views`;
  }
  if (count >= 1_000) {
    const val = (count / 1_000).toFixed(count >= 10_000 ? 0 : 1).replace(/\.0$/, '');
    return `${val}K views`;
  }
  return `${count} ${count === 1 ? 'view' : 'views'}`;
}

export function encodeSearchContinuation(query, pageToken, region = 'US') {
  if (!pageToken || !query) return null;
  const raw = JSON.stringify({ q: query, p: pageToken, g: region });
  const bytes = new TextEncoder().encode(raw);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${TOKEN_PREFIX}${b64}`;
}

export function decodeSearchContinuation(token) {
  if (!token || typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) {
    return null;
  }
  try {
    const b64 = token.slice(TOKEN_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.q !== 'string' || typeof parsed?.p !== 'string') return null;
    return {
      query: parsed.q,
      pageToken: parsed.p,
      region: typeof parsed.g === 'string' ? parsed.g : 'US'
    };
  } catch {
    return null;
  }
}

export function normalizeVideoResource(video) {
  const id = video?.id;
  if (!id || typeof id !== 'string') return null;

  const snippet = video.snippet || {};
  // Exclude official Movies category (categoryId 30)
  if (String(snippet.categoryId || '') === '30') return null;

  const { duration, durationSeconds } = parseIsoDuration(video.contentDetails?.duration);
  // Exclude Shorts (< 60s)
  if (durationSeconds !== null && durationSeconds > 0 && durationSeconds < 60) {
    return null;
  }

  const rawViewCount = video.statistics?.viewCount;
  const viewCount = rawViewCount !== undefined && rawViewCount !== null ? parseInt(rawViewCount, 10) : null;
  const validViewCount = Number.isFinite(viewCount) ? viewCount : null;
  // Exclude low-view videos (< 1,000 views)
  if (validViewCount !== null && validViewCount < MIN_VIDEO_VIEWS) {
    return null;
  }

  const thumbs = snippet.thumbnails || {};
  const thumbnailList = Object.values(thumbs).filter(Boolean);
  if (hasPortraitThumbnail(thumbnailList, durationSeconds)) {
    return null;
  }

  // Exclude 60s-180s videos explicitly tagged as Shorts
  if (durationSeconds !== null && durationSeconds <= MAX_SHORTS_DURATION_SECONDS) {
    const tags = Array.isArray(snippet.tags) ? snippet.tags : [];
    const hasShortTag = tags.some((tag) => /^#?shorts?$/i.test(String(tag || '').trim()));
    if (hasShortTag || hasShortsHashtag(snippet.title) || hasShortsHashtag(snippet.description)) {
      return null;
    }
  }

  const views = validViewCount !== null ? formatViewCountLabel(validViewCount) : '';
  const publishedAt = formatRelativeDate(snippet.publishedAt || '');

  const thumbnailUrl =
    thumbs.maxres?.url ||
    thumbs.standard?.url ||
    thumbs.high?.url ||
    thumbs.medium?.url ||
    thumbs.default?.url ||
    `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

  return {
    id,
    title: snippet.title || '',
    channelTitle: snippet.channelTitle || '',
    channelId: snippet.channelId || null,
    duration,
    durationSeconds,
    views,
    viewCount: validViewCount,
    publishedAt,
    publishedTime: publishedAt,
    thumbnailUrl,
    channelThumbnailUrl: null,
    isWatched: false,
    percentDurationWatched: null,
    videoDescription: snippet.description || '',
    badge: null,
    feedbackToken: null,
    channelFeedbackToken: null,
    type: 'videoRenderer',
    contentType: 'LOCKUP_CONTENT_TYPE_VIDEO'
  };
}

export async function searchWithYouTubeDataApi({ query, pageToken = null, region = 'US', apiKey }) {
  const normalizedQuery = String(query || '').trim();
  if (!normalizedQuery) {
    return { items: [], continuationToken: null };
  }

  const cacheKey = `${region}|${normalizedQuery.toLowerCase()}|${pageToken || ''}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  const searchParams = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    maxResults: '50',
    q: normalizedQuery,
    regionCode: region || 'US',
    relevanceLanguage: 'en',
    key: apiKey
  });
  if (pageToken) {
    searchParams.set('pageToken', pageToken);
  }

  const searchRes = await fetch(`${YT_DATA_API_BASE}/search?${searchParams.toString()}`);
  if (!searchRes.ok) {
    const err = new Error(`YouTube Data API search failed (${searchRes.status})`);
    err.status = searchRes.status;
    throw err;
  }

  const searchData = await searchRes.json();
  const videoIds = (searchData.items || [])
    .map((item) => item?.id?.videoId)
    .filter((id) => typeof id === 'string' && id.length > 0);

  let items = [];
  if (videoIds.length > 0) {
    const videosParams = new URLSearchParams({
      part: 'snippet,contentDetails,statistics',
      id: videoIds.join(','),
      key: apiKey
    });

    const videosRes = await fetch(`${YT_DATA_API_BASE}/videos?${videosParams.toString()}`);
    if (!videosRes.ok) {
      const err = new Error(`YouTube Data API videos lookup failed (${videosRes.status})`);
      err.status = videosRes.status;
      throw err;
    }

    const videosData = await videosRes.json();
    const byId = new Map();
    for (const v of videosData.items || []) {
      const normalized = normalizeVideoResource(v);
      if (normalized) byId.set(normalized.id, normalized);
    }

    // Preserve search relevance order
    for (const id of videoIds) {
      const item = byId.get(id);
      if (item) items.push(item);
    }

    // Catch 60s-180s vertical Shorts that lack explicit #shorts tags or portrait thumbnails
    items = await filterOutShortUrls(items);
  }

  const continuationToken = encodeSearchContinuation(normalizedQuery, searchData.nextPageToken, region);
  const result = { items, continuationToken };

  if (searchCache.size >= 100) {
    const oldestKey = searchCache.keys().next().value;
    searchCache.delete(oldestKey);
  }
  searchCache.set(cacheKey, { data: result, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });

  return result;
}
