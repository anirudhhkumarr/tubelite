import React, { useState, useEffect, useCallback, useRef } from 'react';
import Navbar from './components/Navbar.jsx';
import VideoGrid from './components/VideoGrid.jsx';
import PlayerModal from './components/PlayerModal.jsx';
import AccountModal from './components/AccountModal.jsx';

import { store } from './state/store.js';
import {
  callInnerTube,
  fetchContinuation,
  parseBrowseResponse,
  parseWatchNextResponse,
  buildBrowsePayload,
  buildSearchPayload,
  buildNextPayload,
  getBrowserRegion
} from './api/innertube.js';
import { resolvePopNavigation } from './utils/relatedCache.js';

const PAGE_SIZE = 12;

export default function App() {

  const [session, setSession] = useState(store.getSession());

  const [videos, setVideos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [continuationToken, setContinuationToken] = useState(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [activeEndpoint, setActiveEndpoint] = useState('browse');

  // Read initial query parameters synchronously to avoid flash of content
  const initialUrlParams = typeof window !== 'undefined' && window.location?.search
    ? new URLSearchParams(window.location.search)
    : null;
  const initialVideoId = initialUrlParams?.get('v') || null;
  const initialQuery = initialUrlParams?.get('q') || '';

  const [searchQuery, setSearchQuery] = useState(initialQuery);
  const [appliedQuery, setAppliedQuery] = useState(initialQuery);
  const [activeVideo, setActiveVideo] = useState(
    initialVideoId
      ? {
          id: initialVideoId,
          title: 'Loading video...',
          channelTitle: '',
          views: '',
          publishedTime: ''
        }
      : null
  );
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [feedError, setFeedError] = useState(null);

  const [showAccountModal, setShowAccountModal] = useState(false);
  const [isPlayerMinimized, setIsPlayerMinimized] = useState(false);

  const initialHistoryIndex = typeof window !== 'undefined' && typeof window.history?.state?.historyIndex === 'number'
    ? window.history.state.historyIndex
    : 0;
  const [watchNav, setWatchNav] = useState({
    historyIndex: initialHistoryIndex,
    isBack: false,
    preserveCurrent: false,
    seq: 0
  });

  const currentHistoryIndexRef = useRef(initialHistoryIndex);
  const feedBufferRef = useRef([]);
  const continuationTokenRef = useRef(null);
  const isPrefetchingRef = useRef(false);
  const rateLimitCooldownRef = useRef(0);
  const hasHydratedRef = useRef(false);
  const loadFeedRef = useRef(null);
  const hasBridgedToSubscriptionsRef = useRef(false);

  const pushHistoryEntry = useCallback((state, url) => {
    const nextIndex = currentHistoryIndexRef.current + 1;
    currentHistoryIndexRef.current = nextIndex;
    try {
      window.history.pushState({ ...state, historyIndex: nextIndex }, '', url);
    } catch {}
    return nextIndex;
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      try {
        window.history.scrollRestoration = 'manual';
      } catch {}
    }
    return store.subscribe(() => {
      setSession(store.getSession());
    });
  }, []);

  const prefetchBuffer = useCallback(async (targetCount, currentTokenOverride = null) => {
    if (isPrefetchingRef.current) return;
    if (Date.now() < rateLimitCooldownRef.current) return;
    const token = currentTokenOverride || continuationTokenRef.current;
    if (!token) return;
    if (feedBufferRef.current.length >= targetCount) return;

    isPrefetchingRef.current = true;
    try {
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();
      const accessToken = await store.getValidAccessToken();
      if (!accessToken) return;
      const isTv = activeEndpoint === 'browse';

      let currentToken = token;
      let prevToken = null;
      let attempts = 0;
      const MAX_PREFETCH_ATTEMPTS = 2;
      const seenIds = new Set(feedBufferRef.current.map((v) => v.id));

      while (feedBufferRef.current.length < targetCount && currentToken && attempts < MAX_PREFETCH_ATTEMPTS) {
        if (currentToken === prevToken) break;
        prevToken = currentToken;
        attempts++;

        if (attempts > 1) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }

        const rawData = await fetchContinuation(activeEndpoint, currentToken, {
          workerUrl,
          region,
          clientName: 'TVHTML5',
          clientVersion: '7.20240901.00.00',
          accessToken
        });

        const parsed = parseBrowseResponse(rawData);
        const newItems = [];
        for (const item of parsed.videos) {
          if (!seenIds.has(item.id)) {
            newItems.push(item);
            seenIds.add(item.id);
          }
        }

        if (newItems.length > 0) {
          feedBufferRef.current = [...feedBufferRef.current, ...newItems];
        }

        currentToken = parsed.continuationToken || null;
        if (!currentToken) break;
      }

      // Auto-extend via Subscriptions if recommendations continuation ran out
      if (isTv && !currentToken && feedBufferRef.current.length < targetCount && !hasBridgedToSubscriptionsRef.current) {
        hasBridgedToSubscriptionsRef.current = true;
        try {
          const subRaw = await callInnerTube('browse', buildBrowsePayload({
            browseId: 'FEsubscriptions',
            region,
            clientType: 'TVHTML5'
          }), { workerUrl, accessToken });
          const subParsed = parseBrowseResponse(subRaw);
          const subItems = [];
          for (const item of subParsed.videos) {
            if (!seenIds.has(item.id)) {
              subItems.push(item);
              seenIds.add(item.id);
            }
          }

          if (subItems.length > 0) {
            feedBufferRef.current = [...feedBufferRef.current, ...subItems];
          }
          currentToken = subParsed.continuationToken || null;
        } catch (err) {
          console.warn('[Prefetch] Auto-extend via subscriptions failed:', err);
        }
      }

      continuationTokenRef.current = currentToken;
      setContinuationToken(currentToken);
    } catch (err) {
      if (err.message && (err.message.includes('rate-limit') || err.message.includes('429'))) {
        rateLimitCooldownRef.current = Date.now() + 30000;
      }
    } finally {
      isPrefetchingRef.current = false;
    }
  }, [activeEndpoint, session]);

  const loadFeed = useCallback(async (query = null) => {
    setLoading(true);
    setVideos([]);
    setFeedError(null);
    continuationTokenRef.current = null;
    setContinuationToken(null);
    feedBufferRef.current = [];
    setVisibleCount(PAGE_SIZE);
    hasBridgedToSubscriptionsRef.current = false;

    try {
      let rawData;
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();
      const accessToken = await store.getValidAccessToken();
      const endpoint = query ? 'search' : 'browse';
      setActiveEndpoint(endpoint);
      setAppliedQuery(query || '');

      if (!accessToken) {
        setFeedError(query ? 'Please sign in to search videos.' : 'Please sign in to view recommendations.');
        setLoading(false);
        return;
      }

      if (query) {
        try {
          const payload = buildSearchPayload({ query, region, clientType: 'TVHTML5' });
          rawData = await callInnerTube('search', payload, { workerUrl, accessToken });
        } catch (err) {
          if (err.message?.includes('401') || err.status === 401) {
            store.clearSession();
            setFeedError('Session expired. Please sign in again.');
            setLoading(false);
            return;
          } else {
            throw err;
          }
        }
      } else {
        try {
          rawData = await callInnerTube('browse', buildBrowsePayload({
            browseId: 'FEwhat_to_watch',
            region,
            clientType: 'TVHTML5'
          }), { workerUrl, accessToken });
        } catch (err) {
          if (err.message?.includes('401') || err.status === 401) {
            store.clearSession();
            setFeedError('Session expired. Please sign in again.');
            setLoading(false);
            return;
          } else {
            throw err;
          }
        }
      }

      const parsed = parseBrowseResponse(rawData);
      const accumulated = [...parsed.videos];

      let nextToken = parsed.continuationToken || null;
      let prevToken = null;

      // Accumulate up to PAGE_SIZE (12) items, capped at at most 2 safe attempts
      let attempts = 0;
      const MAX_ACCUMULATION_ATTEMPTS = 2;
      const isTv = endpoint === 'browse';
      const seenIds = new Set(accumulated.map((v) => v.id));

      while (accumulated.length < PAGE_SIZE && nextToken && attempts < MAX_ACCUMULATION_ATTEMPTS) {
        if (nextToken === prevToken) {
          break;
        }
        prevToken = nextToken;
        attempts++;
        await new Promise((resolve) => setTimeout(resolve, 250));

        try {
          const contRaw = await fetchContinuation(endpoint, nextToken, {
            workerUrl,
            region,
            clientName: 'TVHTML5',
            clientVersion: '7.20240901.00.00',
            accessToken
          });
          const contParsed = parseBrowseResponse(contRaw);
          for (const item of contParsed.videos) {
            if (!seenIds.has(item.id)) {
              accumulated.push(item);
              seenIds.add(item.id);
            }
          }
          nextToken = contParsed.continuationToken || null;
        } catch (err) {
          if (err.message && (err.message.includes('rate-limit') || err.message.includes('429'))) {
            rateLimitCooldownRef.current = Date.now() + 30000;
          }
          break;
        }
      }

      // Seamless Auto-Extend via Subscriptions:
      // If signed-in and FEwhat_to_watch runs out of items or continuation before PAGE_SIZE,
      // bridge to latest subscription videos so the feed never feels empty or limited.
      if (isTv && accumulated.length < PAGE_SIZE && !hasBridgedToSubscriptionsRef.current) {
        hasBridgedToSubscriptionsRef.current = true;
        try {
          const subRaw = await callInnerTube('browse', buildBrowsePayload({
            browseId: 'FEsubscriptions',
            region,
            clientType: 'TVHTML5'
          }), { workerUrl, accessToken });
          const subParsed = parseBrowseResponse(subRaw);
          for (const item of subParsed.videos) {
            if (!seenIds.has(item.id)) {
              accumulated.push(item);
              seenIds.add(item.id);
            }
          }
          if (!nextToken && subParsed.continuationToken) {
            nextToken = subParsed.continuationToken;
          }
        } catch (err) {
          console.warn('[Feed] Auto-extend via subscriptions failed:', err);
        }
      }

      feedBufferRef.current = accumulated;
      const initialVisible = Math.min(PAGE_SIZE, accumulated.length);
      setVisibleCount(initialVisible);
      setVideos(accumulated.slice(0, initialVisible));
      continuationTokenRef.current = nextToken;
      setContinuationToken(nextToken);
      setLoading(false);

      // PREFETCH: Fetch next 12 into buffer in background only if not rate-limited
      if (nextToken && Date.now() >= rateLimitCooldownRef.current) {
        prefetchBuffer(initialVisible + PAGE_SIZE, nextToken);
      }
    } catch (err) {
      if (err.message && (err.message.includes('rate-limit') || err.message.includes('429'))) {
        rateLimitCooldownRef.current = Date.now() + 30000;
      }
      feedBufferRef.current = [];
      setVideos([]);
      continuationTokenRef.current = null;
      setContinuationToken(null);
      setFeedError(err.message || 'Failed to load videos. Please check your connection.');
      setLoading(false);
    }
  }, [session, prefetchBuffer]);

  loadFeedRef.current = loadFeed;

  const handleLoadMore = useCallback(async () => {
    if (isLoadingMore) return;
    setLoadMoreError(null);

    const targetCount = visibleCount + PAGE_SIZE;

    // CASE 1: Instant reveal from prefetched buffer!
    if (feedBufferRef.current.length >= targetCount) {
      setVisibleCount(targetCount);
      setVideos(feedBufferRef.current.slice(0, targetCount));
      // Immediately queue background prefetch for the NEXT 12 hidden videos
      prefetchBuffer(targetCount + PAGE_SIZE);
      return;
    }

    // CASE 2: Buffer has some videos but fewer than targetCount
    if (feedBufferRef.current.length > visibleCount) {
      const availableCount = feedBufferRef.current.length;
      setVisibleCount(availableCount);
      setVideos(feedBufferRef.current.slice(0, availableCount));
      if (!continuationToken) return;
    }

    // CASE 3: Fetch continuation from network to reach targetCount
    setIsLoadingMore(true);
    let currentToken = continuationToken;
    let prevToken = null;

    try {
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();
      const accessToken = await store.getValidAccessToken();
      if (!accessToken) {
        setIsLoadingMore(false);
        return;
      }
      const isTv = activeEndpoint === 'browse';

      let attempts = 0;
      const MAX_CONTINUATION_ATTEMPTS = 10;
      const seenIds = new Set(feedBufferRef.current.map((v) => v.id));

      // If the buffer has fewer items than targetCount, fetch continuation until we have 12 more unique items after filtering
      while (feedBufferRef.current.length < targetCount && currentToken && attempts < MAX_CONTINUATION_ATTEMPTS) {
        if (currentToken === prevToken) {
          break;
        }
        prevToken = currentToken;
        attempts++;

        const rawData = await fetchContinuation(activeEndpoint, currentToken, {
          workerUrl,
          region,
          clientName: 'TVHTML5',
          clientVersion: '7.20240901.00.00',
          accessToken
        });

        const parsed = parseBrowseResponse(rawData);
        const newItems = [];
        for (const item of parsed.videos) {
          if (!seenIds.has(item.id)) {
            newItems.push(item);
            seenIds.add(item.id);
          }
        }

        if (newItems.length > 0) {
          feedBufferRef.current = [...feedBufferRef.current, ...newItems];
        }

        currentToken = parsed.continuationToken || null;
        if (!currentToken) break;
      }

      // If continuation for FEwhat_to_watch ran out, seamlessly extend via FEsubscriptions
      if (isTv && !currentToken && !hasBridgedToSubscriptionsRef.current) {
        hasBridgedToSubscriptionsRef.current = true;
        try {
          const subRaw = await callInnerTube('browse', buildBrowsePayload({
            browseId: 'FEsubscriptions',
            region,
            clientType: 'TVHTML5'
          }), { workerUrl, accessToken });
          const subParsed = parseBrowseResponse(subRaw);
          const subItems = [];
          for (const item of subParsed.videos) {
            if (!seenIds.has(item.id)) {
              subItems.push(item);
              seenIds.add(item.id);
            }
          }

          if (subItems.length > 0) {
            feedBufferRef.current = [...feedBufferRef.current, ...subItems];
          }
          currentToken = subParsed.continuationToken || null;
        } catch (err) {
          console.warn('[Feed] LoadMore auto-extend via subscriptions failed:', err);
        }
      }

      const newVisible = Math.min(targetCount, feedBufferRef.current.length);
      setVisibleCount(newVisible);
      setVideos(feedBufferRef.current.slice(0, newVisible));
      setContinuationToken(currentToken);

      // Trigger prefetch for the NEXT 12 hidden videos
      if (currentToken) {
        prefetchBuffer(newVisible + PAGE_SIZE, currentToken);
      }
    } catch (err) {
      setLoadMoreError(err.message);
    } finally {
      setIsLoadingMore(false);
    }
  }, [continuationToken, isLoadingMore, visibleCount, activeEndpoint, session, prefetchBuffer]);

  // Hydrates page view and player state directly from URL query parameters (?v= and ?q=)
  const hydrateFromUrl = useCallback(async (isInitial = false, popEvent = null) => {
    try {
      const params = new URLSearchParams(window.location.search);
      const urlVideoId = params.get('v');
      const urlQuery = params.get('q');

      let navUpdate = null;
      if (popEvent) {
        const nav = resolvePopNavigation(currentHistoryIndexRef.current, popEvent.state);
        currentHistoryIndexRef.current = nav.historyIndex;
        navUpdate = nav;
      }

      if (urlVideoId) {
        // Watch / Player Page
        if (navUpdate) {
          setWatchNav((prev) => ({
            historyIndex: navUpdate.historyIndex,
            isBack: navUpdate.isBack,
            preserveCurrent: false,
            seq: prev.seq + 1
          }));
        }
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
        const found = feedBufferRef.current.find((v) => v.id === urlVideoId);
        if (found) {
          setActiveVideo(found);
        } else {
          setActiveVideo((prev) => (prev?.id === urlVideoId ? prev : {
            id: urlVideoId,
            title: 'Loading video...',
            channelTitle: '',
            views: '',
            publishedTime: ''
          }));

          // Asynchronously fetch watch next metadata to fill in title and author
          try {
            const workerUrl = session?.workerUrl || undefined;
            const region = getBrowserRegion();
            const accessToken = await store.getValidAccessToken();
            if (!accessToken) return;
            const payload = buildNextPayload({ videoId: urlVideoId, region, clientType: 'TVHTML5' });
            const rawData = await callInnerTube('next', payload, { workerUrl, accessToken });
            const parsed = parseWatchNextResponse(rawData);

            if (parsed.details?.title) {
              setActiveVideo((prev) => (prev?.id === urlVideoId ? {
                ...prev,
                title: parsed.details.title || prev.title,
                channelTitle: parsed.details.channelTitle || prev.channelTitle,
                channelThumbnail: parsed.details.channelThumbnailUrl || prev?.channelThumbnail || ''
              } : prev));
            }
          } catch {}
        }
      } else {
        // Navigating away from watch URL: minimize player to mini dock
        setIsPlayerMinimized(true);
      }

      if (urlQuery !== null && urlQuery !== appliedQuery) {
        setSearchQuery(urlQuery || '');
        setAppliedQuery(urlQuery || '');
        if (loadFeedRef.current) loadFeedRef.current(urlQuery || null);
      } else if (!urlVideoId && isInitial && !urlQuery) {
        if (loadFeedRef.current) loadFeedRef.current(null);
      }
    } catch {}
  }, [appliedQuery, session]);

  // Listen to browser Back and Forward arrow navigation
  useEffect(() => {
    const handlePopState = (event) => {
      hydrateFromUrl(false, event);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [hydrateFromUrl]);

  // Initial page hydration on mount: runs exactly once!
  useEffect(() => {
    if (!hasHydratedRef.current) {
      hasHydratedRef.current = true;
      hydrateFromUrl(true);
    }
  }, []);

  const handleSearchSubmit = (e) => {
    e?.preventDefault?.();
    const query = searchQuery.trim();
    if (query) {
      if (activeVideo) {
        setIsPlayerMinimized(true);
      }
      setVideos([]);
      setLoading(true);
      setAppliedQuery(query);
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('q', query);
        url.searchParams.delete('v');
        pushHistoryEntry({ page: 'search', query }, url.pathname + url.search);
      } catch {}
      window.scrollTo({ top: 0, behavior: 'smooth' });
      loadFeed(query);
    } else {
      handleClearSearch();
    }
  };

  const handleGoHome = useCallback(() => {
    if (activeVideo) {
      setIsPlayerMinimized(true);
    }
    setSearchQuery('');
    setAppliedQuery('');
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('v');
      url.searchParams.delete('q');
      const cleanUrl = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '');
      pushHistoryEntry({ page: 'home' }, cleanUrl);
    } catch {}
    window.scrollTo({ top: 0, behavior: 'smooth' });
    loadFeed(null);
  }, [loadFeed, activeVideo, pushHistoryEntry]);

  const handleClearSearch = () => {
    if (activeVideo) {
      setIsPlayerMinimized(true);
    }
    setSearchQuery('');
    setAppliedQuery('');
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('q');
      url.searchParams.delete('v');
      const cleanUrl = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '');
      pushHistoryEntry({ page: 'home' }, cleanUrl);
    } catch {}
    window.scrollTo({ top: 0, behavior: 'smooth' });
    loadFeed();
  };

  const handlePlayVideo = (video) => {
    if (video?.id) {
      let nextIndex = currentHistoryIndexRef.current + 1;
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('v', video.id);
        nextIndex = pushHistoryEntry({ page: 'watch', videoId: video.id }, url.pathname + url.search);
      } catch {}
      setWatchNav((prev) => ({
        historyIndex: nextIndex,
        isBack: false,
        preserveCurrent: false,
        seq: prev.seq + 1
      }));
      setActiveVideo(video);
      setIsPlayerMinimized(false);
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  };

  const handleExpandPlayer = () => {
    setIsPlayerMinimized(false);
    if (activeVideo?.id) {
      let nextIndex = currentHistoryIndexRef.current + 1;
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('v', activeVideo.id);
        nextIndex = pushHistoryEntry({ page: 'watch', videoId: activeVideo.id }, url.pathname + url.search);
      } catch {}
      setWatchNav((prev) => ({
        historyIndex: nextIndex,
        isBack: false,
        preserveCurrent: true,
        seq: prev.seq + 1
      }));
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  };

  const handleClosePlayer = () => {
    setActiveVideo(null);
    setIsPlayerMinimized(false);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('v');
      const cleanUrl = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '');
      pushHistoryEntry({}, cleanUrl);
    } catch {}
  };

  const handleSaveSession = (sessionData) => {
    store.setSession(sessionData);
    setShowAccountModal(false);
    loadFeed();
  };

  const handleClearSession = () => {
    store.clearSession();
    loadFeed();
  };

  const hasMore =
    feedBufferRef.current.length > visibleCount ||
    Boolean(continuationToken) ||
    (store.hasSession() && !appliedQuery && !hasBridgedToSubscriptionsRef.current);

  return (
    <div>
      <Navbar
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleSearchSubmit}
        onClearSearch={handleClearSearch}
        onLogoClick={handleGoHome}
        onOpenAccount={() => setShowAccountModal(true)}
        onSignIn={() => setShowAccountModal(true)}
        hasSession={store.hasSession()}
        loading={loading}
      />

      {(!activeVideo || isPlayerMinimized) && (
        <main className="main-content">
          {appliedQuery && (
            <div className="search-banner">
              <div className="search-banner-info">
                <h2 className="search-banner-heading">{appliedQuery}</h2>
                <span className="search-badge-count">
                  {loading ? 'Searching…' : `${videos.length} ${videos.length === 1 ? 'video' : 'videos'}`}
                </span>
              </div>
              <button
                type="button"
                className="search-banner-clear"
                onClick={handleClearSearch}
              >
                Clear
              </button>
            </div>
          )}

          <VideoGrid
            videos={videos}
            loading={loading}
            onPlay={handlePlayVideo}
            hasMore={hasMore}
            onLoadMore={handleLoadMore}
            isLoadingMore={isLoadingMore}
            loadMoreError={loadMoreError}
            feedError={feedError}
            onRetryFeed={() => loadFeed(appliedQuery || null)}
            isGuestHome={!store.hasSession() && !appliedQuery}
            onSignIn={() => setShowAccountModal(true)}
          />
        </main>
      )}

      {activeVideo && (
        <PlayerModal
          video={activeVideo}
          onPlay={handlePlayVideo}
          session={session}
          onClose={handleClosePlayer}
          isMinimized={isPlayerMinimized}
          onExpand={handleExpandPlayer}
          navigation={watchNav}
        />
      )}

      <AccountModal
        isOpen={showAccountModal}
        onClose={() => setShowAccountModal(false)}
        currentSession={session}
        onSaveSession={handleSaveSession}
        onClearSession={handleClearSession}
      />


    </div>
  );
}
