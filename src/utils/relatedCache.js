const DEFAULT_MAX_ENTRIES = 25;

/**
 * Determines the navigation direction when handling a browser popstate event.
 */
export function resolvePopNavigation(prevIndex, eventState) {
  const nextIndex = typeof eventState?.historyIndex === 'number'
    ? eventState.historyIndex
    : 0;
  return {
    historyIndex: nextIndex,
    isBack: nextIndex < prevIndex
  };
}

/**
 * Creates a bounded history cache for Up Next recommendation snapshots,
 * keyed by browser history entry index.
 */
export function createRelatedHistoryCache({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = new Map();

  return {
    save(historyIndex, snapshot) {
      if (typeof historyIndex !== 'number' || !snapshot?.videoId) return;
      entries.delete(historyIndex);
      entries.set(historyIndex, {
        videoId: snapshot.videoId,
        relatedVideos: Array.isArray(snapshot.relatedVideos) ? snapshot.relatedVideos.slice() : [],
        buffer: Array.isArray(snapshot.buffer) ? snapshot.buffer.slice() : [],
        visibleCount: typeof snapshot.visibleCount === 'number' ? snapshot.visibleCount : 0,
        continuationToken: snapshot.continuationToken ?? null,
        creatorAvatar: snapshot.creatorAvatar ?? null,
        relatedError: snapshot.relatedError ?? null
      });

      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
    },

    get(historyIndex, videoId) {
      if (typeof historyIndex !== 'number' || !videoId) return null;
      const entry = entries.get(historyIndex);
      if (!entry || entry.videoId !== videoId) return null;
      return entry;
    },

    pruneForward(currentIndex) {
      if (typeof currentIndex !== 'number') return;
      for (const key of Array.from(entries.keys())) {
        if (key > currentIndex) {
          entries.delete(key);
        }
      }
    },

    size() {
      return entries.size;
    }
  };
}
