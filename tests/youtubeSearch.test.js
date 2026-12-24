import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveYouTubeApiKey,
  parseIsoDuration,
  formatViewCountLabel,
  encodeSearchContinuation,
  decodeSearchContinuation,
  normalizeVideoResource,
  searchWithYouTubeDataApi
} from '../cloudflare/youtubeSearch.js';

describe('YouTube Data API v3 Search Adapter', () => {
  it('resolves YOUTUBE_API_KEY from worker env', () => {
    assert.equal(resolveYouTubeApiKey({ YOUTUBE_API_KEY: ' key_123 ' }), 'key_123');
    assert.equal(resolveYouTubeApiKey({}), null);
  });

  it('parses ISO-8601 durations into formatted label and seconds', () => {
    assert.deepEqual(parseIsoDuration('PT45S'), { duration: '0:45', durationSeconds: 45 });
    assert.deepEqual(parseIsoDuration('PT12M5S'), { duration: '12:05', durationSeconds: 725 });
    assert.deepEqual(parseIsoDuration('PT1H2M9S'), { duration: '1:02:09', durationSeconds: 3729 });
    assert.deepEqual(parseIsoDuration(''), { duration: '', durationSeconds: null });
  });

  it('formats integer view counts into readable labels', () => {
    assert.equal(formatViewCountLabel(0), 'No views');
    assert.equal(formatViewCountLabel(1), '1 view');
    assert.equal(formatViewCountLabel(950), '950 views');
    assert.equal(formatViewCountLabel(1500), '1.5K views');
    assert.equal(formatViewCountLabel(12000), '12K views');
    assert.equal(formatViewCountLabel(2500000), '2.5M views');
    assert.equal(formatViewCountLabel(1200000000), '1.2B views');
  });

  it('round-trips continuation tokens safely', () => {
    const token = encodeSearchContinuation('space documentary', 'CAUQAA', 'US');
    assert.ok(token.startsWith('ytv3:'));
    assert.deepEqual(decodeSearchContinuation(token), {
      query: 'space documentary',
      pageToken: 'CAUQAA',
      region: 'US'
    });
    assert.equal(decodeSearchContinuation('invalid'), null);
  });

  it('filters Shorts (<60s) and Movies category (30) while preserving regular videos', () => {
    const short = normalizeVideoResource({
      id: 'short1',
      snippet: { title: 'Short Clip', categoryId: '22', channelTitle: 'Ch' },
      contentDetails: { duration: 'PT45S' },
      statistics: { viewCount: '5000' }
    });
    assert.equal(short, null);

    const movie = normalizeVideoResource({
      id: 'movie1',
      snippet: { title: 'Full Movie', categoryId: '30', channelTitle: 'Studio' },
      contentDetails: { duration: 'PT2H10M' },
      statistics: { viewCount: '100000' }
    });
    assert.equal(movie, null);

    const valid = normalizeVideoResource({
      id: 'vid123',
      snippet: {
        title: 'Space Doc',
        categoryId: '28',
        channelId: 'UCabc',
        channelTitle: 'Science',
        publishedAt: '2026-12-20T00:00:00Z',
        description: 'Desc',
        thumbnails: { high: { url: 'https://i.ytimg.com/vi/vid123/hqdefault.jpg' } }
      },
      contentDetails: { duration: 'PT14M20S' },
      statistics: { viewCount: '123456' }
    });
    assert.equal(valid.id, 'vid123');
    assert.equal(valid.duration, '14:20');
    assert.equal(valid.durationSeconds, 860);
    assert.equal(valid.views, '123K views');
    assert.equal(valid.viewCount, 123456);
    assert.equal(valid.channelId, 'UCabc');
  });

  it('calls search.list + videos.list, preserves relevance order, and encodes continuationToken', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const seenUrls = [];
      globalThis.fetch = async (url) => {
        seenUrls.push(String(url));
        if (String(url).includes('/search?')) {
          return new Response(JSON.stringify({
            nextPageToken: 'NEXT_PAGE_1',
            items: [
              { id: { videoId: 'v2' } },
              { id: { videoId: 'v_short' } },
              { id: { videoId: 'v1' } }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          items: [
            { id: 'v1', snippet: { title: 'First', categoryId: '28', channelTitle: 'C1' }, contentDetails: { duration: 'PT5M' }, statistics: { viewCount: '2000' } },
            { id: 'v_short', snippet: { title: 'Short', categoryId: '28', channelTitle: 'Cs' }, contentDetails: { duration: 'PT30S' }, statistics: { viewCount: '9000' } },
            { id: 'v2', snippet: { title: 'Second', categoryId: '28', channelTitle: 'C2' }, contentDetails: { duration: 'PT8M' }, statistics: { viewCount: '10000' } }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const res = await searchWithYouTubeDataApi({ query: 'quantum', region: 'US', apiKey: 'test_key' });
      assert.equal(seenUrls.length, 2);
      assert.deepEqual(res.items.map((i) => i.id), ['v2', 'v1']);
      assert.deepEqual(decodeSearchContinuation(res.continuationToken), {
        query: 'quantum',
        pageToken: 'NEXT_PAGE_1',
        region: 'US'
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
