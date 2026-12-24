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

  it('filters videos with fewer than 1,000 views while keeping 1,000+ views', () => {
    assert.equal(normalizeVideoResource({
      id: 'low0',
      snippet: { title: 'No Views', categoryId: '28', channelTitle: 'C' },
      contentDetails: { duration: 'PT5M' },
      statistics: { viewCount: '0' }
    }), null);

    assert.equal(normalizeVideoResource({
      id: 'low999',
      snippet: { title: 'Almost', categoryId: '28', channelTitle: 'C' },
      contentDetails: { duration: 'PT5M' },
      statistics: { viewCount: '999' }
    }), null);

    const exact = normalizeVideoResource({
      id: 'ok1000',
      snippet: { title: 'Exact', categoryId: '28', channelTitle: 'C' },
      contentDetails: { duration: 'PT5M' },
      statistics: { viewCount: '1000' }
    });
    assert.ok(exact);
    assert.equal(exact.viewCount, 1000);
  });

  it('filters vertical thumbnails, square <=180s thumbnails, and #shorts tagged videos <=180s', () => {
    assert.equal(normalizeVideoResource({
      id: 'vert1',
      snippet: {
        title: 'Vertical Video',
        categoryId: '22',
        channelTitle: 'C',
        thumbnails: { high: { url: 'https://i.ytimg.com/v.jpg', width: 720, height: 1280 } }
      },
      contentDetails: { duration: 'PT2M30S' },
      statistics: { viewCount: '50000' }
    }), null);

    assert.equal(normalizeVideoResource({
      id: 'square_short',
      snippet: {
        title: 'Square Short',
        categoryId: '22',
        channelTitle: 'C',
        thumbnails: { high: { url: 'https://i.ytimg.com/s.jpg', width: 720, height: 720 } }
      },
      contentDetails: { duration: 'PT2M' },
      statistics: { viewCount: '50000' }
    }), null);

    assert.equal(normalizeVideoResource({
      id: 'tag_short',
      snippet: {
        title: 'Quick Tip',
        description: 'Daily tip #shorts',
        categoryId: '22',
        channelTitle: 'C'
      },
      contentDetails: { duration: 'PT2M' },
      statistics: { viewCount: '50000' }
    }), null);

    assert.equal(normalizeVideoResource({
      id: 'keyword_tag_short',
      snippet: {
        title: 'Two minute clip',
        tags: ['science', 'shorts'],
        categoryId: '22',
        channelTitle: 'C'
      },
      contentDetails: { duration: 'PT2M' },
      statistics: { viewCount: '50000' }
    }), null);

    // Long-form video (>180s) mentioning #shorts in description is preserved
    const longForm = normalizeVideoResource({
      id: 'long_ok',
      snippet: {
        title: 'Full Documentary',
        description: 'Check out my #shorts channel too!',
        categoryId: '28',
        channelTitle: 'C'
      },
      contentDetails: { duration: 'PT10M' },
      statistics: { viewCount: '50000' }
    });
    assert.ok(longForm);
  });

  it('probes /shorts/<id> for 60s-180s videos and drops HTTP 200 Shorts while keeping 303 regular videos', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const headUrls = [];
      globalThis.fetch = async (url, opts) => {
        const u = String(url);
        if (opts?.method === 'HEAD') {
          headUrls.push(u);
          if (u.includes('/shorts/vertical_2min')) {
            return new Response(null, { status: 200 });
          }
          return new Response(null, { status: 303, headers: { Location: 'https://www.youtube.com/watch?v=regular_2min' } });
        }
        if (u.includes('/search?')) {
          return new Response(JSON.stringify({
            items: [
              { id: { videoId: 'vertical_2min' } },
              { id: { videoId: 'regular_2min' } },
              { id: { videoId: 'low_views_vid' } },
              { id: { videoId: 'long_doc' } }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          items: [
            { id: 'vertical_2min', snippet: { title: 'Hidden Short', categoryId: '22', channelTitle: 'C1' }, contentDetails: { duration: 'PT2M' }, statistics: { viewCount: '50000' } },
            { id: 'regular_2min', snippet: { title: 'Music Video', categoryId: '10', channelTitle: 'C2' }, contentDetails: { duration: 'PT2M' }, statistics: { viewCount: '50000' } },
            { id: 'low_views_vid', snippet: { title: 'Tiny Video', categoryId: '28', channelTitle: 'C3' }, contentDetails: { duration: 'PT8M' }, statistics: { viewCount: '250' } },
            { id: 'long_doc', snippet: { title: 'Long Doc', categoryId: '28', channelTitle: 'C4' }, contentDetails: { duration: 'PT15M' }, statistics: { viewCount: '20000' } }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const res = await searchWithYouTubeDataApi({ query: 'vertical test unique', region: 'US', apiKey: 'test_key' });
      assert.deepEqual(res.items.map((i) => i.id), ['regular_2min', 'long_doc']);
      assert.equal(headUrls.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
