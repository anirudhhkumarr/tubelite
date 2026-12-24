import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRelatedHistoryCache, resolvePopNavigation } from '../src/utils/relatedCache.js';

describe('Up Next History Cache & Navigation Direction', () => {
  it('detects back and forward navigation from historyIndex', () => {
    assert.deepStrictEqual(resolvePopNavigation(2, { historyIndex: 1 }), {
      historyIndex: 1,
      isBack: true
    });
    assert.deepStrictEqual(resolvePopNavigation(1, { historyIndex: 2 }), {
      historyIndex: 2,
      isBack: false
    });
    assert.deepStrictEqual(resolvePopNavigation(1, null), {
      historyIndex: 0,
      isBack: true
    });
    assert.deepStrictEqual(resolvePopNavigation(0, undefined), {
      historyIndex: 0,
      isBack: false
    });
  });

  it('saves and restores snapshots only for matching videoId and historyIndex', () => {
    const cache = createRelatedHistoryCache();
    const vidsA = [{ id: 'r1', title: 'One' }, { id: 'r2', title: 'Two' }];

    cache.save(0, {
      videoId: 'vidA',
      relatedVideos: vidsA,
      buffer: vidsA,
      visibleCount: 2,
      continuationToken: 'tokA',
      creatorAvatar: 'https://example.com/a.jpg',
      relatedError: null
    });

    const restored = cache.get(0, 'vidA');
    assert.ok(restored);
    assert.deepStrictEqual(restored.relatedVideos, vidsA);
    assert.strictEqual(restored.continuationToken, 'tokA');
    assert.strictEqual(restored.creatorAvatar, 'https://example.com/a.jpg');
    assert.strictEqual(restored.visibleCount, 2);

    assert.strictEqual(cache.get(0, 'vidB'), null);
    assert.strictEqual(cache.get(1, 'vidA'), null);
  });

  it('keeps separate snapshots per history entry when revisiting the same video forward', () => {
    const cache = createRelatedHistoryCache();
    cache.save(0, {
      videoId: 'vidA',
      relatedVideos: [{ id: 'orig1' }],
      buffer: [{ id: 'orig1' }],
      visibleCount: 1
    });
    cache.save(1, {
      videoId: 'vidB',
      relatedVideos: [{ id: 'b1' }],
      buffer: [{ id: 'b1' }],
      visibleCount: 1
    });
    cache.save(2, {
      videoId: 'vidA',
      relatedVideos: [{ id: 'refreshed1' }],
      buffer: [{ id: 'refreshed1' }],
      visibleCount: 1
    });

    assert.deepStrictEqual(cache.get(2, 'vidA').relatedVideos, [{ id: 'refreshed1' }]);
    assert.deepStrictEqual(cache.get(1, 'vidB').relatedVideos, [{ id: 'b1' }]);
    assert.deepStrictEqual(cache.get(0, 'vidA').relatedVideos, [{ id: 'orig1' }]);
  });

  it('prunes forward entries and caps cache size', () => {
    const cache = createRelatedHistoryCache({ maxEntries: 2 });
    cache.save(0, { videoId: 'a', relatedVideos: [], buffer: [], visibleCount: 0 });
    cache.save(1, { videoId: 'b', relatedVideos: [], buffer: [], visibleCount: 0 });
    cache.save(2, { videoId: 'c', relatedVideos: [], buffer: [], visibleCount: 0 });

    assert.strictEqual(cache.size(), 2);
    assert.strictEqual(cache.get(0, 'a'), null);
    assert.ok(cache.get(1, 'b'));
    assert.ok(cache.get(2, 'c'));

    cache.pruneForward(1);
    assert.strictEqual(cache.size(), 1);
    assert.ok(cache.get(1, 'b'));
    assert.strictEqual(cache.get(2, 'c'), null);
  });

  it('defensively copies arrays on save so later mutations do not corrupt cached state', () => {
    const cache = createRelatedHistoryCache();
    const list = [{ id: 'r1' }];
    cache.save(0, {
      videoId: 'vidA',
      relatedVideos: list,
      buffer: list,
      visibleCount: 1
    });

    list.push({ id: 'r2' });
    assert.strictEqual(cache.get(0, 'vidA').relatedVideos.length, 1);
    assert.strictEqual(cache.get(0, 'vidA').buffer.length, 1);
  });
});
