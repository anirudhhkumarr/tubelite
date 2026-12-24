import React, { useState, useEffect, useCallback, useRef } from 'react';
import { callInnerTube, fetchContinuation, parseBrowseResponse, parseWatchNextResponse, buildNextPayload } from '../api/innertube.js';
import { store } from '../state/store.js';
import { getBrowserRegion } from '../utils/geo.js';
import {
  detectStreamDesync,
  sendPlayerCommand,
  sendListeningHandshake,
  isAllowedOrigin,
  logStreamEvent,
  logStreamWarning,
  getYouTubeErrorMessage,
  PLAYER_STATE_MAP
} from '../playback/streamManager.js';
import { fetchSponsorSegments, findActiveSponsorSegment } from '../playback/sponsorBlock.js';
import { createTelemetrySession } from '../playback/telemetryManager.js';
import { createRelatedHistoryCache } from '../utils/relatedCache.js';

const RELATED_PAGE_SIZE = 10;

export default function PlayerModal({
  video,
  onPlay,
  session,
  onClose = null,
  isMinimized = false,
  onExpand = null,
  navigation = null
}) {
  const [relatedVideos, setRelatedVideos] = useState([]);
  const [loadingRelated, setLoadingRelated] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [relatedError, setRelatedError] = useState(null);
  const [continuationToken, setContinuationToken] = useState(null);
  const [visibleCount, setVisibleCount] = useState(RELATED_PAGE_SIZE);
  const [sponsorSegments, setSponsorSegments] = useState([]);

  const [isPlaying, setIsPlaying] = useState(true);
  const [playerKey, setPlayerKey] = useState(0);
  const isPlayingRef = useRef(true);

  const [creatorAvatar, setCreatorAvatar] = useState(video?.channelThumbnailUrl || video?.channelThumbnail || null);

  useEffect(() => {
    setCreatorAvatar(video?.channelThumbnailUrl || video?.channelThumbnail || null);
  }, [video?.id, video?.channelThumbnailUrl, video?.channelThumbnail]);

  const relatedBufferRef = useRef([]);
  const relatedContinuationTokenRef = useRef(null);
  const relatedVideosRef = useRef([]);
  const visibleCountRef = useRef(RELATED_PAGE_SIZE);
  const creatorAvatarRef = useRef(video?.channelThumbnailUrl || video?.channelThumbnail || null);
  const relatedHistoryCacheRef = useRef(createRelatedHistoryCache());
  const relatedRequestIdRef = useRef(0);
  const loadedRelatedVideoIdRef = useRef(null);
  const loadedHistoryIndexRef = useRef(null);
  const loadRelatedRef = useRef(null);
  const isPrefetchingRelatedRef = useRef(false);
  const iframeRef = useRef(null);
  const lastCurrentTimeRef = useRef(0);
  const telemetryRef = useRef(null);

  useEffect(() => {
    creatorAvatarRef.current = creatorAvatar;
  }, [creatorAvatar]);

  // Initialize watch telemetry session for sync with YouTube account
  useEffect(() => {
    if (!video?.id) return;

    const sessionInstance = createTelemetrySession({
      videoId: video.id,
      getAccessToken: () => store.getValidAccessToken(),
      workerUrl: session?.workerUrl
    });
    telemetryRef.current = sessionInstance;
    sessionInstance.init();

    return () => {
      sessionInstance?.dispose(lastCurrentTimeRef.current);
      telemetryRef.current = null;
    };
  }, [video?.id, session?.workerUrl]);

  // Always scroll to top immediately when video opens or expands to full view
  useEffect(() => {
    if (video?.id && !isMinimized) {
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;

      const r1 = requestAnimationFrame(() => {
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
      });
      const t1 = setTimeout(() => {
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
      }, 50);
      const t2 = setTimeout(() => {
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
      }, 180);

      return () => {
        cancelAnimationFrame(r1);
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }
  }, [video?.id, isMinimized]);

  const togglePlayPause = () => {
    if (isPlayingRef.current) {
      sendPlayerCommand(iframeRef.current, 'pauseVideo');
      isPlayingRef.current = false;
      setIsPlaying(false);
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    } else {
      sendPlayerCommand(iframeRef.current, 'playVideo');
      isPlayingRef.current = true;
      setIsPlaying(true);
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    }
  };

  // Dynamic Island & Media Session Integration for iOS Native WebApp
  useEffect(() => {
    if (!video?.id) return;

    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: video.title || 'Playing on TubeLite',
          artist: video.channelTitle || 'TubeLite',
          album: 'TubeLite Focus Player',
          artwork: [
            { src: `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' },
            { src: `https://i.ytimg.com/vi/${video.id}/maxresdefault.jpg`, sizes: '1280x720', type: 'image/jpeg' }
          ]
        });

        navigator.mediaSession.setActionHandler('play', () => {
          sendPlayerCommand(iframeRef.current, 'playVideo');
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
        });

        navigator.mediaSession.setActionHandler('pause', () => {
          sendPlayerCommand(iframeRef.current, 'pauseVideo');
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'paused';
          }
        });

        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (typeof details?.seekTime === 'number') {
            sendPlayerCommand(iframeRef.current, 'seekTo', [details.seekTime, true]);
          }
        });

        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
          const skip = details?.seekOffset || 10;
          sendPlayerCommand(iframeRef.current, 'seekTo', [Math.max(0, (lastCurrentTimeRef.current || 0) - skip), true]);
        });

        navigator.mediaSession.setActionHandler('seekforward', (details) => {
          const skip = details?.seekOffset || 10;
          sendPlayerCommand(iframeRef.current, 'seekTo', [(lastCurrentTimeRef.current || 0) + skip, true]);
        });

        if (relatedVideos && relatedVideos.length > 0) {
          navigator.mediaSession.setActionHandler('nexttrack', () => {
            onPlay(relatedVideos[0]);
          });
        }
      } catch {}
    }

    return () => {
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'none';
        } catch {}
      }
    };
  }, [video?.id, video?.title, video?.channelTitle, relatedVideos, onPlay]);

  // Fetch native SponsorBlock segments for timeline skipping
  useEffect(() => {
    if (!video?.id) return;
    let isMounted = true;
    fetchSponsorSegments(video.id).then((segments) => {
      if (isMounted) {
        setSponsorSegments(segments);
      }
    });
    return () => { isMounted = false; };
  }, [video?.id]);

  // Monitor YouTube iframe postMessage events for stream status & native SponsorBlock
  useEffect(() => {
    if (!video?.id) return;

    const lastLoggedState = { playerState: null };

    const triggerHandshake = () => {
      if (iframeRef.current) {
        sendListeningHandshake(iframeRef.current);
      }
    };

    triggerHandshake();
    const t1 = setTimeout(triggerHandshake, 400);
    const t2 = setTimeout(triggerHandshake, 1200);
    const t3 = setTimeout(triggerHandshake, 2500);

    const handleMessage = (event) => {
      if (!event.origin || (!isAllowedOrigin(event.origin) && !event.origin.includes('youtube.com'))) return;

      let rawData = event.data;
      try {
        if (typeof rawData === 'string') rawData = JSON.parse(rawData);
      } catch {}

      const data = rawData;
      if (!data) return;

      const info = data.info || (data.event === 'infoDelivery' ? data : null);

      // Log YouTube API errors if any
      if (data.event === 'onError' || (info && info.errorCode !== undefined)) {
        const code = data.info || info?.errorCode;
        logStreamWarning('StreamManager', `YouTube Player reported error code ${code}: ${getYouTubeErrorMessage(code)}`, {
          errorCode: code,
          videoId: video.id
        });
      }

      if (info) {
        const stateKey = String(info.playerState);
        const stateName = PLAYER_STATE_MAP[stateKey] || (info.playerState !== undefined ? `STATE_${info.playerState}` : undefined);
        const streamTime = typeof info.currentTime === 'number' ? Number(info.currentTime.toFixed(2)) : undefined;
        const streamDuration = typeof info.duration === 'number' ? Number(info.duration.toFixed(2)) : undefined;

        if (stateName && stateName !== lastLoggedState.playerState) {
          lastLoggedState.playerState = stateName;
          const playing = stateName === 'PLAYING';
          isPlayingRef.current = playing;
          setIsPlaying(playing);

          telemetryRef.current?.onStateChange(stateName, streamTime);

          if ('mediaSession' in navigator) {
            if (playing) {
              navigator.mediaSession.playbackState = 'playing';
            } else if (stateName === 'PAUSED') {
              navigator.mediaSession.playbackState = 'paused';
            }
          }
        }

        if (typeof streamTime === 'number') {
          lastCurrentTimeRef.current = streamTime;
          telemetryRef.current?.onProgress(streamTime, isPlayingRef.current);

          if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && streamDuration > 0) {
            try {
              navigator.mediaSession.setPositionState({
                duration: streamDuration,
                playbackRate: 1.0,
                position: Math.min(streamTime, streamDuration)
              });
            } catch {}
          }
        }
      }

      const isDesync = detectStreamDesync(data, video.id);

      if (isDesync) {
        logStreamEvent('StreamManager', 'Stream desynchronization detected. Refreshing stream instance.');
        setPlayerKey(prev => prev + 1);
        return;
      } else if (typeof info?.currentTime === 'number' && sponsorSegments.length > 0) {
        const activeSegment = findActiveSponsorSegment(info.currentTime, sponsorSegments);
        if (activeSegment) {
          logStreamEvent('SponsorBlock', `Auto-skipping ${activeSegment.category} segment (${activeSegment.start.toFixed(1)}s → ${activeSegment.end.toFixed(1)}s) [UUID: ${activeSegment.UUID || 'native'}]`, {
            activeSegment,
            currentTime: info.currentTime
          });
          sendPlayerCommand(iframeRef.current, 'seekTo', [activeSegment.end, true]);
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
      window.removeEventListener('message', handleMessage);
    };
  }, [video?.id]);

  const persistRelatedSnapshot = useCallback((historyIndex, videoId, overrides = {}) => {
    if (typeof historyIndex !== 'number' || !videoId) return;
    relatedHistoryCacheRef.current.save(historyIndex, {
      videoId,
      relatedVideos: overrides.relatedVideos ?? relatedVideosRef.current,
      buffer: overrides.buffer ?? relatedBufferRef.current,
      visibleCount: overrides.visibleCount ?? visibleCountRef.current,
      continuationToken: overrides.continuationToken !== undefined
        ? overrides.continuationToken
        : relatedContinuationTokenRef.current,
      creatorAvatar: overrides.creatorAvatar !== undefined
        ? overrides.creatorAvatar
        : creatorAvatarRef.current,
      relatedError: overrides.relatedError !== undefined ? overrides.relatedError : null
    });
  }, []);

  const prefetchRelated = useCallback(async (
    targetCount,
    currentTokenOverride = null,
    requestId = relatedRequestIdRef.current,
    historyIndex = loadedHistoryIndexRef.current,
    videoId = loadedRelatedVideoIdRef.current
  ) => {
    if (isPrefetchingRelatedRef.current) return;
    const token = currentTokenOverride || relatedContinuationTokenRef.current;
    if (!token) return;
    if (relatedBufferRef.current.length >= targetCount) return;

    isPrefetchingRelatedRef.current = true;
    try {
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();
      let currentToken = token;
      let prevToken = null;
      let attempts = 0;
      const seenIds = new Set(relatedBufferRef.current.map(v => v.id));

      while (relatedBufferRef.current.length < targetCount && currentToken && attempts < 2) {
        if (relatedRequestIdRef.current !== requestId) return;
        if (currentToken === prevToken) break;
        prevToken = currentToken;
        attempts++;

        if (attempts > 1) {
          await new Promise(r => setTimeout(r, 250));
          if (relatedRequestIdRef.current !== requestId) return;
        }

        const accessToken = await store.getValidAccessToken();
        if (!accessToken || relatedRequestIdRef.current !== requestId) return;
        const contRaw = await fetchContinuation('next', currentToken, {
          workerUrl,
          region,
          clientName: 'TVHTML5',
          clientVersion: '7.20240901.00.00',
          accessToken
        });
        if (relatedRequestIdRef.current !== requestId) return;
        const contParsed = parseWatchNextResponse(contRaw);
        const newItems = contParsed.items.filter(v => !seenIds.has(v.id) && v.id !== videoId);
        for (const item of newItems) {
          seenIds.add(item.id);
        }

        if (newItems.length > 0) {
          relatedBufferRef.current = [...relatedBufferRef.current, ...newItems];
        }

        currentToken = contParsed.continuationToken || null;
        if (!currentToken) break;
      }

      if (relatedRequestIdRef.current !== requestId) return;
      relatedContinuationTokenRef.current = currentToken;
      setContinuationToken(currentToken);
      persistRelatedSnapshot(historyIndex, videoId, {
        buffer: relatedBufferRef.current,
        continuationToken: currentToken
      });
    } catch {
    } finally {
      if (relatedRequestIdRef.current === requestId) {
        isPrefetchingRelatedRef.current = false;
      }
    }
  }, [session, persistRelatedSnapshot]);

  // Load related recommended videos on forward navigation (or cache miss on back)
  const loadRelated = useCallback(async (videoId, historyIndex = loadedHistoryIndexRef.current) => {
    if (!videoId) return;
    const requestId = ++relatedRequestIdRef.current;
    isPrefetchingRelatedRef.current = false;
    loadedRelatedVideoIdRef.current = videoId;
    loadedHistoryIndexRef.current = historyIndex;

    setLoadingRelated(true);
    setRelatedError(null);
    setLoadMoreError(null);
    setIsLoadingMore(false);
    relatedContinuationTokenRef.current = null;
    setContinuationToken(null);
    relatedBufferRef.current = [];
    relatedVideosRef.current = [];
    setRelatedVideos([]);
    visibleCountRef.current = RELATED_PAGE_SIZE;
    setVisibleCount(RELATED_PAGE_SIZE);

    try {
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();

      const accessToken = await store.getValidAccessToken();
      if (relatedRequestIdRef.current !== requestId) return;
      if (!accessToken) {
        setLoadingRelated(false);
        return;
      }
      const payload = buildNextPayload({ videoId, region, clientType: 'TVHTML5' });
      const rawData = await callInnerTube('next', payload, { workerUrl, accessToken });
      if (relatedRequestIdRef.current !== requestId) return;

      const parsed = parseWatchNextResponse(rawData);
      const resolvedAvatar = parsed.details?.channelThumbnailUrl || creatorAvatarRef.current;
      if (parsed.details?.channelThumbnailUrl) {
        creatorAvatarRef.current = parsed.details.channelThumbnailUrl;
        setCreatorAvatar(parsed.details.channelThumbnailUrl);
      }

      let accumulated = [...parsed.items];
      let nextToken = parsed.continuationToken || null;

      // Accumulate until we reach at least RELATED_PAGE_SIZE videos, or no more tokens
      let attempts = 0;
      while (accumulated.length < RELATED_PAGE_SIZE && nextToken && attempts < 2) {
        attempts++;
        await new Promise(r => setTimeout(r, 200));
        if (relatedRequestIdRef.current !== requestId) return;
        try {
          const contRaw = await fetchContinuation('next', nextToken, {
            workerUrl,
            region,
            clientName: 'TVHTML5',
            clientVersion: '7.20240901.00.00',
            accessToken
          });
          if (relatedRequestIdRef.current !== requestId) return;
          const contParsed = parseWatchNextResponse(contRaw);
          const existingIds = new Set(accumulated.map(v => v.id));
          for (const item of contParsed.items) {
            if (!existingIds.has(item.id) && item.id !== videoId) {
              accumulated.push(item);
              existingIds.add(item.id);
            }
          }
          nextToken = contParsed.continuationToken || null;
        } catch {
          break;
        }
      }

      if (relatedRequestIdRef.current !== requestId) return;

      // Filter out currently active video from recommendations
      accumulated = accumulated.filter(v => v.id !== videoId);
      const initialSlice = accumulated.slice(0, RELATED_PAGE_SIZE);
      const initialVisible = Math.min(RELATED_PAGE_SIZE, accumulated.length);

      relatedBufferRef.current = accumulated;
      relatedVideosRef.current = initialSlice;
      visibleCountRef.current = initialVisible;
      setRelatedVideos(initialSlice);
      setVisibleCount(initialVisible);
      relatedContinuationTokenRef.current = nextToken;
      setContinuationToken(nextToken);
      setLoadingRelated(false);

      persistRelatedSnapshot(historyIndex, videoId, {
        relatedVideos: initialSlice,
        buffer: accumulated,
        visibleCount: initialVisible,
        continuationToken: nextToken,
        creatorAvatar: resolvedAvatar,
        relatedError: null
      });

      // PREFETCH: Quietly fetch the next 10 recommendations into the buffer in background
      if (nextToken) {
        prefetchRelated(RELATED_PAGE_SIZE + RELATED_PAGE_SIZE, nextToken, requestId, historyIndex, videoId);
      }
    } catch (err) {
      if (relatedRequestIdRef.current !== requestId) return;
      relatedBufferRef.current = [];
      relatedVideosRef.current = [];
      setRelatedVideos([]);
      relatedContinuationTokenRef.current = null;
      setContinuationToken(null);
      setRelatedError(err.message || 'Failed to load recommendations. Please check your connection.');
      setLoadingRelated(false);
    }
  }, [session, prefetchRelated, persistRelatedSnapshot]);

  loadRelatedRef.current = loadRelated;

  const navHistoryIndex = typeof navigation?.historyIndex === 'number' ? navigation.historyIndex : 0;
  const navIsBack = Boolean(navigation?.isBack);
  const navPreserveCurrent = Boolean(navigation?.preserveCurrent);
  const navSeq = navigation?.seq ?? 0;

  useEffect(() => {
    if (!video?.id) return;

    // Expanding mini-player for the already-active video: preserve current Up Next list
    if (navPreserveCurrent && loadedRelatedVideoIdRef.current === video.id) {
      loadedHistoryIndexRef.current = navHistoryIndex;
      if (relatedVideosRef.current.length > 0) {
        persistRelatedSnapshot(navHistoryIndex, video.id);
      }
      return;
    }

    // Already displaying this exact history entry and video
    if (loadedRelatedVideoIdRef.current === video.id && loadedHistoryIndexRef.current === navHistoryIndex) {
      return;
    }

    // Returning via browser Back: restore cached Up Next without refreshing
    if (navIsBack) {
      const cached = relatedHistoryCacheRef.current.get(navHistoryIndex, video.id);
      if (cached) {
        relatedRequestIdRef.current += 1;
        isPrefetchingRelatedRef.current = false;
        loadedRelatedVideoIdRef.current = video.id;
        loadedHistoryIndexRef.current = navHistoryIndex;

        relatedBufferRef.current = cached.buffer.slice();
        relatedVideosRef.current = cached.relatedVideos.slice();
        visibleCountRef.current = cached.visibleCount;
        relatedContinuationTokenRef.current = cached.continuationToken;

        setRelatedVideos(relatedVideosRef.current);
        setVisibleCount(cached.visibleCount);
        setContinuationToken(cached.continuationToken);
        setRelatedError(cached.relatedError);
        setLoadMoreError(null);
        setIsLoadingMore(false);
        setLoadingRelated(false);
        if (cached.creatorAvatar) {
          creatorAvatarRef.current = cached.creatorAvatar;
          setCreatorAvatar(cached.creatorAvatar);
        }
        return;
      }
    } else {
      relatedHistoryCacheRef.current.pruneForward(navHistoryIndex - 1);
    }

    loadRelated(video.id, navHistoryIndex);
  }, [video?.id, navHistoryIndex, navIsBack, navPreserveCurrent, navSeq, loadRelated, persistRelatedSnapshot]);

  const handleLoadMoreRelated = async () => {
    if (isLoadingMore) return;
    setLoadMoreError(null);

    const requestId = relatedRequestIdRef.current;
    const historyIndex = loadedHistoryIndexRef.current;
    const targetCount = visibleCount + RELATED_PAGE_SIZE;

    // CASE 1: Instant reveal from prefetched buffer!
    if (relatedBufferRef.current.length >= targetCount) {
      const nextSlice = relatedBufferRef.current.slice(0, targetCount);
      visibleCountRef.current = targetCount;
      relatedVideosRef.current = nextSlice;
      setVisibleCount(targetCount);
      setRelatedVideos(nextSlice);
      persistRelatedSnapshot(historyIndex, video.id, {
        relatedVideos: nextSlice,
        buffer: relatedBufferRef.current,
        visibleCount: targetCount
      });
      // Queue next prefetch
      prefetchRelated(targetCount + RELATED_PAGE_SIZE, null, requestId, historyIndex, video.id);
      return;
    }

    // CASE 2: Partial buffer reveal
    if (relatedBufferRef.current.length > visibleCount) {
      const availableCount = relatedBufferRef.current.length;
      const nextSlice = relatedBufferRef.current.slice(0, availableCount);
      visibleCountRef.current = availableCount;
      relatedVideosRef.current = nextSlice;
      setVisibleCount(availableCount);
      setRelatedVideos(nextSlice);
      persistRelatedSnapshot(historyIndex, video.id, {
        relatedVideos: nextSlice,
        buffer: relatedBufferRef.current,
        visibleCount: availableCount
      });
      if (!relatedContinuationTokenRef.current) return;
    }

    // CASE 3: Fetch continuation from network
    setIsLoadingMore(true);
    let currentToken = relatedContinuationTokenRef.current || continuationToken;
    let prevToken = null;

    try {
      const workerUrl = session?.workerUrl || undefined;
      const region = getBrowserRegion();

      let attempts = 0;
      const seenIds = new Set(relatedBufferRef.current.map(v => v.id));

      while (relatedBufferRef.current.length < targetCount && currentToken && attempts < 2) {
        if (relatedRequestIdRef.current !== requestId) return;
        if (currentToken === prevToken) break;
        prevToken = currentToken;
        attempts++;
        const accessToken = await store.getValidAccessToken();
        if (!accessToken || relatedRequestIdRef.current !== requestId) return;
        const contRaw = await fetchContinuation('next', currentToken, {
          workerUrl,
          region,
          clientName: 'TVHTML5',
          clientVersion: '7.20240901.00.00',
          accessToken
        });
        if (relatedRequestIdRef.current !== requestId) return;
        const contParsed = parseWatchNextResponse(contRaw);
        const newItems = contParsed.items.filter(v => !seenIds.has(v.id) && v.id !== video.id);
        for (const item of newItems) {
          seenIds.add(item.id);
        }
        relatedBufferRef.current = [...relatedBufferRef.current, ...newItems];

        currentToken = contParsed.continuationToken || null;
        if (!currentToken) break;
      }

      if (relatedRequestIdRef.current !== requestId) return;

      const newVisible = Math.min(targetCount, relatedBufferRef.current.length);
      const nextSlice = relatedBufferRef.current.slice(0, newVisible);
      visibleCountRef.current = newVisible;
      relatedVideosRef.current = nextSlice;
      setVisibleCount(newVisible);
      setRelatedVideos(nextSlice);
      relatedContinuationTokenRef.current = currentToken;
      setContinuationToken(currentToken);

      persistRelatedSnapshot(historyIndex, video.id, {
        relatedVideos: nextSlice,
        buffer: relatedBufferRef.current,
        visibleCount: newVisible,
        continuationToken: currentToken
      });

      if (currentToken) {
        prefetchRelated(newVisible + RELATED_PAGE_SIZE, currentToken, requestId, historyIndex, video.id);
      }
    } catch (err) {
      if (relatedRequestIdRef.current === requestId) {
        setLoadMoreError(err.message);
      }
    } finally {
      if (relatedRequestIdRef.current === requestId) {
        setIsLoadingMore(false);
      }
    }
  };

  if (!video) return null;

  const playerSrc = `https://www.youtube.com/embed/${video.id}?enablejsapi=1&autoplay=1&rel=0&iv_load_policy=3&playsinline=1&modestbranding=1&controls=1&cc_load_policy=1`;
  const hasMoreRelated = relatedBufferRef.current.length > visibleCount || Boolean(relatedContinuationTokenRef.current || continuationToken);

  return (
    <>
      <main
        className={`player-page-view ${isMinimized ? 'player-page-view-minimized' : ''}`}
        aria-hidden={isMinimized ? 'true' : 'false'}
      >
        <div className="player-container watch-theater-container">
          <div className="watch-columns">
            {/* Main Player Column */}
            <div className="watch-main-col">
              <div className="watch-player-wrapper">
                <div className="video-frame-wrap">
                  <iframe
                    key={playerKey}
                    ref={iframeRef}
                    src={playerSrc}
                    title={video.title}
                    className="native-video-el"
                    tabIndex={-1}
                    aria-hidden="false"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowFullScreen
                    onLoad={() => sendListeningHandshake(iframeRef.current)}
                  />
                </div>
              </div>

              <div className="player-meta">
                <h1 className="player-title">{video.title}</h1>

                <div className="player-creator-row">
                  <div className="player-creator-info">
                    <div className="channel-avatar">
                      {(creatorAvatar || video.channelThumbnailUrl || video.channelThumbnail) ? (
                        <img src={creatorAvatar || video.channelThumbnailUrl || video.channelThumbnail} alt={video.channelTitle} />
                      ) : (
                        (video.channelTitle || 'T')[0].toUpperCase()
                      )}
                    </div>
                    <div className="player-creator-text">
                      <div className="player-creator-name">{video.channelTitle}</div>
                      {(video.views || video.publishedTime || video.publishedAt) && (
                        <div className="player-creator-stats">
                          {video.views}
                          {video.views && (video.publishedTime || video.publishedAt) && ' · '}
                          {video.publishedTime || video.publishedAt}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>

          {/* Related Recommended Videos Column */}
          <aside className="watch-sidebar-col">
            <div className="sidebar-header">
              <h3>Up Next</h3>
            </div>

            {loadingRelated ? (
              <div className="related-skeletons">
                {Array.from({ length: 7 }).map((_, i) => (
                  <div key={i} className="related-skeleton-card">
                    <div className="skeleton related-thumb-wrap" />
                    <div className="related-details skeleton-meta">
                      <div className="skeleton skeleton-line skeleton-line-lg" />
                      <div className="skeleton skeleton-line skeleton-line-md" />
                      <div className="skeleton skeleton-line skeleton-line-sm" />
                    </div>
                  </div>
                ))}
              </div>
            ) : relatedError && relatedVideos.length === 0 ? (
              <div className="empty-state error-state" style={{ padding: '32px 16px' }}>
                <p className="error-title" style={{ fontSize: '15px' }}>Unable to load recommendations</p>
                <p className="error-desc" style={{ fontSize: '13px', marginBottom: 8 }}>{relatedError}</p>
                <button
                  type="button"
                  className="load-more-btn related-load-more"
                  onClick={() => loadRelated(video.id)}
                  style={{ width: 'auto', padding: '10px 24px' }}
                >
                  Retry Recommendations
                </button>
              </div>
            ) : relatedVideos.length === 0 ? (
              <div className="empty-state" style={{ padding: '24px 0' }}>
                <p>No related videos found</p>
              </div>
            ) : (
              <div className="related-list">
                {relatedVideos.map((rVid) => {
                  const thumb =
                    rVid.thumbnailUrl ||
                    rVid.thumbnail ||
                    (rVid.thumbnails && rVid.thumbnails.length > 0
                      ? rVid.thumbnails[rVid.thumbnails.length - 1].url
                      : null) ||
                    `https://i.ytimg.com/vi/${rVid.id}/mqdefault.jpg`;
                  const rPublished = rVid.publishedTime || rVid.publishedAt || '';

                  return (
                    <article
                      key={rVid.id}
                      className="related-video-card"
                      onClick={() => onPlay(rVid)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onPlay(rVid);
                        }
                      }}
                    >
                      <div className="related-thumb-wrap">
                        <img
                          src={thumb}
                          alt={rVid.title}
                          className="related-thumb-img"
                          loading="lazy"
                          decoding="async"
                        />
                        {rVid.duration && (
                          <span className="duration-badge">{rVid.duration}</span>
                        )}
                      </div>

                      <div className="related-details">
                        <h4 className="related-title" title={rVid.title}>
                          {rVid.title}
                        </h4>
                        <div className="related-channel">{rVid.channelTitle}</div>
                        {(rVid.views || rPublished) && (
                          <div className="related-stats">
                            {rVid.views && <span>{rVid.views}</span>}
                            {rVid.views && rPublished && <span> · </span>}
                            {rPublished && <span>{rPublished}</span>}
                          </div>
                        )}
                      </div>

                    </article>
                  );
                })}

                {(hasMoreRelated || loadMoreError) && (
                  <div className="pagination-wrap" style={{ marginTop: 12 }}>
                    {loadMoreError && (
                      <div className="load-more-error">
                        {loadMoreError}
                      </div>
                    )}
                    <button
                      type="button"
                      className="load-more-btn related-load-more"
                      onClick={handleLoadMoreRelated}
                      disabled={isLoadingMore}
                    >
                      {isLoadingMore ? (
                        <>
                          <span className="btn-spinner" />
                          <span>Loading more...</span>
                        </>
                      ) : (
                        loadMoreError ? 'Retry Load More' : 'Load More Recommended'
                      )}
                    </button>
                  </div>
                )}
              </div>
            )}
          </aside>
        </div>
      </div>
    </main>

    {isMinimized && (
      <aside className="mini-player-dock" onClick={onExpand} aria-label="Mini floating player">
        <div className="mini-player-content">
          <div className="mini-player-thumb-wrap">
            <img
              src={`https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`}
              alt={video.title}
              className="mini-player-thumb"
            />
            {isPlaying && <div className="mini-player-pulse-dot" />}
          </div>

          <div className="mini-player-meta">
            <div className="mini-player-title">{video.title}</div>
            <div className="mini-player-channel">{video.channelTitle}</div>
          </div>

          <div className="mini-player-controls" onClick={(e) => e.stopPropagation()}>

            <button
              type="button"
              className="mini-player-icon-btn play-btn"
              onClick={togglePlayPause}
              title={isPlaying ? 'Pause' : 'Play'}
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                </svg>
              ) : (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M8 5v14l11-7z" />
                </svg>
              )}
            </button>

            <button
              type="button"
              className="mini-player-icon-btn"
              onClick={onExpand}
              title="Expand Full Player"
              aria-label="Expand Full Player"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            </button>

            {onClose && (
              <button
                type="button"
                className="mini-player-icon-btn close"
                onClick={onClose}
                title="Close Player"
                aria-label="Close Player"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </aside>
    )}
  </>
  );
}
