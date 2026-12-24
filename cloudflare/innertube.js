import { withCors } from './cors.js';
import { computeCacheKey, getCachedResponse, setCachedResponse } from './cache.js';
import {
  normalizeFeedResponse,
  normalizeWatchNextResponse,
  filterOutShortUrls
} from './normalizer.js';
import { curateWatchNext, curateFeed, curateSearch, resolveApiKey } from './curator.js';
import { resolveYouTubeApiKey, decodeSearchContinuation, searchWithYouTubeDataApi } from './youtubeSearch.js';
import {
  enrichHomeFeedWithGemini,
  enrichSearchWithGemini,
  fetchUserTasteContext,
  getCachedHomeTopicLabels,
  resolveHistoryLimit
} from './gemini.js';
import {
  YT_BASE_URL,
  YT_GOOGLE_APIS_BASE_URL,
  INNERTUBE_API_KEY,
  DESKTOP_USER_AGENT,
  MOBILE_USER_AGENT,
  TV_USER_AGENT,
  ALLOWED_ENDPOINTS,
  MAX_BODY_BYTES,
  MIN_VIDEO_VIEWS,
  MIN_RECOMMENDATION_VIEWS
} from './constants.js';

function isEligibleRecommendation(item) {
  if (item.isWatched) return false;
  if (typeof item.viewCount === 'number' && item.viewCount < MIN_RECOMMENDATION_VIEWS) return false;
  return true;
}

function isEligibleSearchItem(item) {
  if (typeof item.viewCount === 'number' && item.viewCount < MIN_VIDEO_VIEWS) return false;
  return true;
}

async function backfillItems({ items, continuationToken, targetCount, maxAttempts, seenIds, filterRecommendations, itemFilter = null, dropShortUrls = false, body, isTvClient, ytUrl, forwardHeaders }) {
  if (items.length >= targetCount || !continuationToken) return continuationToken;

  const predicate = itemFilter || (filterRecommendations ? isEligibleRecommendation : null);
  let attempts = 0;
  let currentToken = continuationToken;
  const reqBody = typeof body === 'string' && body ? JSON.parse(body) : {};
  const fallbackContext = {
    client: {
      clientName: isTvClient ? 'TVHTML5' : 'WEB',
      clientVersion: isTvClient ? '7.20240901.00.00' : '2.20240901.00.00'
    }
  };

  while (items.length < targetCount && currentToken && attempts < maxAttempts) {
    attempts++;
    const nextRes = await fetch(ytUrl, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify({
        context: reqBody.context || fallbackContext,
        continuation: currentToken
      })
    });
    if (nextRes.status !== 200) break;
    const nextJson = JSON.parse(await nextRes.text());
    const nextFeed = normalizeFeedResponse(nextJson);
    let candidates = predicate ? nextFeed.items.filter(predicate) : nextFeed.items;
    if (dropShortUrls) {
      candidates = await filterOutShortUrls(candidates);
    }

    for (const item of candidates) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        items.push(item);
      }
    }
    currentToken = nextFeed.continuationToken;
  }

  return currentToken;
}

export async function handleInnerTubeRequest(request, url, env, ctx) {
  const endpoint = url.pathname.replace(/^\/api\/innertube\//, '');
  if (!endpoint || !ALLOWED_ENDPOINTS.has(endpoint)) {
    return withCors(
      new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      }),
      request
    );
  }

  const hasAuth = request.headers.has('Authorization');
  const baseUrl = hasAuth ? YT_GOOGLE_APIS_BASE_URL : YT_BASE_URL;
  const ytUrl = `${baseUrl}/${endpoint}?key=${INNERTUBE_API_KEY}`;
  const geoCountry = request.cf?.country || 'US';

  const clientName = request.headers.get('X-YouTube-Client-Name') || '1';
  let clientNameHeader = clientName;
  if (clientName === 'WEB') clientNameHeader = '1';
  if (clientName === 'TVHTML5') clientNameHeader = '7';
  
  const isTvClient = clientNameHeader === '7';
  const clientVersion = request.headers.get('X-YouTube-Client-Version') || (isTvClient ? '7.20240901.00.00' : '2.20240901.00.00');

  const incomingUa = request.headers.get('User-Agent');
  let defaultUa = DESKTOP_USER_AGENT;
  if (clientName === '2') defaultUa = MOBILE_USER_AGENT;
  if (isTvClient) defaultUa = TV_USER_AGENT;
  
  const forwardUa = (incomingUa && !incomingUa.includes('node') && !incomingUa.includes('undici')) ? incomingUa : defaultUa;

  const forwardHeaders = new Headers();
  forwardHeaders.set('Content-Type', 'application/json');
  forwardHeaders.set('User-Agent', forwardUa);
  forwardHeaders.set('Origin', 'https://www.youtube.com');
  forwardHeaders.set('Referer', isTvClient ? 'https://www.youtube.com/tv' : 'https://www.youtube.com');
  forwardHeaders.set('X-YouTube-Client-Name', clientNameHeader);
  forwardHeaders.set('X-YouTube-Client-Version', clientVersion);

  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) {
    forwardHeaders.set('X-Forwarded-For', clientIp);
  }

  if (request.headers.has('Authorization')) {
    forwardHeaders.set('Authorization', request.headers.get('Authorization'));
  }

  // Use official YouTube Data API v3 for search when YOUTUBE_API_KEY is configured
  const youtubeApiKey = endpoint === 'search' ? resolveYouTubeApiKey(env) : null;
  if (youtubeApiKey) {
    let query = '';
    let pageToken = null;
    let region = geoCountry;

    if (request.method === 'GET' || request.method === 'HEAD') {
      query = url.searchParams.get('q') || url.searchParams.get('query') || '';
    } else {
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        return withCors(
          new Response(JSON.stringify({ error: 'Payload Too Large' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json' }
          }),
          request
        );
      }
      if (rawBody) {
        try {
          const parsed = JSON.parse(rawBody);
          const gl = parsed.context?.client?.gl;
          if (gl && gl !== 'AUTO') region = gl;
          if (parsed.continuation) {
            const decoded = decodeSearchContinuation(parsed.continuation);
            if (!decoded) {
              return withCors(
                new Response(JSON.stringify({ items: [], continuationToken: null }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' }
                }),
                request
              );
            }
            query = decoded.query;
            pageToken = decoded.pageToken;
            region = decoded.region || region;
          } else {
            query = parsed.query || '';
          }
        } catch {}
      }
    }

    try {
      let feed = await searchWithYouTubeDataApi({ query, pageToken, region, apiKey: youtubeApiKey });
      if (!pageToken && query) {
        feed = await enrichSearchWithGemini({
          feed,
          query,
          env,
          youtubeApiKey,
          baseUrl,
          innertubeApiKey: INNERTUBE_API_KEY,
          forwardHeaders,
          region
        });
        feed = await curateSearch(feed, query, env);
      }
      return withCors(
        new Response(JSON.stringify(feed), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, max-age=300'
          }
        }),
        request
      );
    } catch (err) {
      return withCors(
        new Response(JSON.stringify({ error: err.message }), {
          status: err.status || 502,
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }
  }

  let forwardMethod = request.method;
  let body;

  if (request.method === 'GET' || request.method === 'HEAD') {
    forwardMethod = 'POST';
    forwardHeaders.set('X-YouTube-Client-Name', '1');
    if (endpoint === 'search') {
      const q = url.searchParams.get('q') || url.searchParams.get('query') || '';
      body = JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20240901.00.00', hl: 'en', gl: geoCountry } },
        query: q,
        params: 'EgIQAQ=='
      });
    } else if (endpoint === 'browse') {
      const browseId = url.searchParams.get('browseId') || 'FEwhat_to_watch';
      body = JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20240901.00.00', hl: 'en', gl: geoCountry } },
        browseId
      });
    }
  } else {
    body = await request.text();
    if (body && body.length > MAX_BODY_BYTES) {
      return withCors(
        new Response(JSON.stringify({ error: 'Payload Too Large' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json' }
        }),
        request
      );
    }
    if (body) {
      try {
        const parsed = JSON.parse(body);
        let modified = false;
        if (geoCountry && parsed.context?.client && (!parsed.context.client.gl || parsed.context.client.gl === 'AUTO')) {
          parsed.context.client.gl = geoCountry;
          modified = true;
        }
        // Apply YouTube native "Type: Video" search filter (EgIQAQ==) if not already specified
        if (endpoint === 'search' && parsed.query && !parsed.params && !parsed.continuation) {
          parsed.params = 'EgIQAQ==';
          modified = true;
        }
        if (modified) {
          body = JSON.stringify(parsed);
        }
      } catch {}
    }
  }

  // 1. Check edge cache (per client IP)
  const cacheKey = await computeCacheKey(
    endpoint,
    forwardMethod,
    body,
    request.headers.get('Authorization'),
    '',
    clientIp
  );

  const cached = await getCachedResponse(cacheKey);
  if (cached) {
    return withCors(cached, request);
  }

  // 2. Fetch upstream from YouTube
  let ytResponse = null;
  let responseBodyText = '';

  try {
    ytResponse = await fetch(ytUrl, {
      method: forwardMethod,
      headers: forwardHeaders,
      body
    });

    responseBodyText = await ytResponse.text();
  } catch (err) {
    return withCors(
      new Response(JSON.stringify({ error: err.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      }),
      request
    );
  }

  const isPersonalized = forwardHeaders.has('Authorization');
  const responseHeaders = new Headers(ytResponse.headers);
  if (isPersonalized) {
    responseHeaders.set('Cache-Control', 'private, no-cache, no-store');
  } else {
    responseHeaders.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=15');
  }
  responseHeaders.set('X-LiteTube-Cache', 'MISS');

  let responseBodyToReturn = responseBodyText;

  // Normalize, filter, and backfill (for browse, search, next)
  if (ytResponse.status === 200 && (endpoint === 'browse' || endpoint === 'search' || endpoint === 'next')) {
    try {
      const jsonObj = JSON.parse(responseBodyText);

      if (endpoint === 'next') {
        const watchNext = normalizeWatchNextResponse(jsonObj);
        watchNext.items = watchNext.items.filter(isEligibleRecommendation);
        const seenIds = new Set(watchNext.items.map(v => v.id));
        if (watchNext.details?.id) seenIds.add(watchNext.details.id);

        watchNext.continuationToken = await backfillItems({
          items: watchNext.items,
          continuationToken: watchNext.continuationToken,
          targetCount: 8,
          maxAttempts: 2,
          seenIds,
          filterRecommendations: true,
          body,
          isTvClient,
          ytUrl,
          forwardHeaders
        });
        responseBodyToReturn = JSON.stringify(await curateWatchNext(watchNext, env));
      } else {
        const feed = normalizeFeedResponse(jsonObj);
        const isSearch = endpoint === 'search';
        const filterRecommendations = endpoint === 'browse';
        const itemFilter = isSearch ? isEligibleSearchItem : (filterRecommendations ? isEligibleRecommendation : null);
        if (itemFilter) {
          feed.items = feed.items.filter(itemFilter);
        }
        if (isSearch) {
          feed.items = await filterOutShortUrls(feed.items);
        }
        const seenIds = new Set(feed.items.map(v => v.id));

        feed.continuationToken = await backfillItems({
          items: feed.items,
          continuationToken: feed.continuationToken,
          targetCount: 12,
          maxAttempts: 3,
          seenIds,
          filterRecommendations,
          itemFilter,
          dropShortUrls: isSearch,
          body,
          isTvClient,
          ytUrl,
          forwardHeaders
        });

        let reqParsed = {};
        if (typeof body === 'string' && body) {
          try { reqParsed = JSON.parse(body); } catch {}
        }
        const reqRegion = (reqParsed.context?.client?.gl && reqParsed.context.client.gl !== 'AUTO')
          ? reqParsed.context.client.gl
          : geoCountry;

        let outputFeed = feed;
        const isInitialHomeBrowse =
          endpoint === 'browse' &&
          !reqParsed.continuation &&
          (!reqParsed.browseId || reqParsed.browseId === 'FEwhat_to_watch');
        const isInitialSearch =
          isSearch &&
          !reqParsed.continuation &&
          Boolean(reqParsed.query);

        if (isInitialHomeBrowse) {
          outputFeed = await enrichHomeFeedWithGemini({
            feed: outputFeed,
            env,
            youtubeApiKey: resolveYouTubeApiKey(env),
            baseUrl,
            innertubeApiKey: INNERTUBE_API_KEY,
            forwardHeaders,
            context: reqParsed.context,
            region: reqRegion
          });
          const tasteContext = resolveApiKey(env)
            ? await fetchUserTasteContext({
                baseUrl,
                innertubeApiKey: INNERTUBE_API_KEY,
                forwardHeaders,
                context: reqParsed.context,
                historyLimit: resolveHistoryLimit(env)
              })
            : null;
          const topicLabels = resolveApiKey(env)
            ? await getCachedHomeTopicLabels({ env, forwardHeaders, region: reqRegion })
            : [];
          outputFeed = await curateFeed(outputFeed, env, tasteContext, topicLabels);
        } else if (filterRecommendations) {
          outputFeed = await curateFeed(outputFeed, env);
        } else if (isInitialSearch) {
          outputFeed = await enrichSearchWithGemini({
            feed: outputFeed,
            query: reqParsed.query,
            env,
            youtubeApiKey: null,
            baseUrl,
            innertubeApiKey: INNERTUBE_API_KEY,
            forwardHeaders,
            context: reqParsed.context,
            region: reqRegion
          });
          outputFeed = await curateSearch(outputFeed, reqParsed.query, env);
        }

        responseBodyToReturn = JSON.stringify(outputFeed);
      }
    } catch (e) {
      console.error("Normalizer/Sanitization error:", e);
      // Fallback to original response on error
    }
  }

  const finalResponse = withCors(
    new Response(responseBodyToReturn, {
      status: ytResponse.status,
      statusText: ytResponse.statusText,
      headers: responseHeaders
    }),
    request
  );

  // 3. Cache successful public responses (protect personalized session data)
  if (ytResponse.status === 200 && !isPersonalized) {
    await setCachedResponse(cacheKey, finalResponse, responseBodyToReturn, ctx);
  }

  return finalResponse;
}
