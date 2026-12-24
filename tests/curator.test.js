import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveApiKey,
  buildWatchNextPayload,
  buildFeedPayload,
  curateWatchNext,
  curateFeed,
  buildSearchPayload,
  curateSearch,
  buildSameTopicPayload,
  arrangeByModelLabels,
  executeJevQuery
} from '../cloudflare/curator.js';

describe('TypeSafe Jev Recommendation & Feed Curator Engine', () => {
  describe('API Key Resolution & Hygiene', () => {
    it('resolves key from env.TYPESAFE_API_KEY', () => {
      const key = resolveApiKey({ TYPESAFE_API_KEY: 'apikey_test_123' });
      assert.equal(key, 'apikey_test_123');
    });

    it('resolves key from env.JEV_API_KEY as secondary option', () => {
      const key = resolveApiKey({ JEV_API_KEY: 'apikey_test_456' });
      assert.equal(key, 'apikey_test_456');
    });

    it('returns null when env has no API key', () => {
      const key = resolveApiKey({});
      assert.equal(key, null);
    });

    it('returns null when env is undefined', () => {
      const key = resolveApiKey(undefined);
      assert.equal(key, null);
    });
  });

  describe('Payload Builders', () => {
    it('buildWatchNextPayload constructs valid SystemOne schema with context', () => {
      const current = { title: 'SwiftUI Advanced Layouts', channelTitle: 'Apple Dev' };
      const candidates = [
        { title: 'CoreAudio in Swift', channelTitle: 'Audio Dev' },
        { title: 'Celebrity Drama Video', channelTitle: 'ClickDaily' }
      ];

      const payload = buildWatchNextPayload(current, candidates);
      assert.equal(payload.model, 'jev-preview');
      assert.ok(payload.state.includes('Current Video:'));
      assert.ok(payload.state.includes('SwiftUI Advanced Layouts'));
      assert.ok(payload.state.includes('CoreAudio in Swift'));
      assert.ok(payload.questions['rec_0']);
      assert.ok(payload.questions['rec_1']);
      assert.equal(payload.questions['rec_0'].type, 'score');
      assert.deepEqual(payload.questions['rec_0'].criteria, ['1', '2', '3', '4', '5']);
    });

    it('buildFeedPayload constructs valid SystemOne schema for feed curation', () => {
      const candidates = [
        { title: 'Transformer Architecture Explained', channelTitle: 'AI Research' },
        { title: 'You will NOT believe this!', channelTitle: 'Sensationalism' }
      ];

      const payload = buildFeedPayload(candidates);
      assert.equal(payload.model, 'jev-preview');
      assert.ok(payload.state.includes('Feed Candidates:'));
      assert.ok(payload.questions['feed_0']);
      assert.ok(payload.questions['feed_1']);
      assert.equal(payload.questions['feed_0'].type, 'score');
      assert.ok(payload.questions['feed_0'].instructions.includes('low-quality, AI-generated, or clickbait'));
      assert.ok(!payload.questions['feed_0'].instructions.includes('educational'));
    });

    it('buildFeedPayload includes user subscriptions and watch history when provided', () => {
      const payload = buildFeedPayload(
        [{ title: 'Grade 8 Geography Exam', channelTitle: 'SchoolPrep' }],
        {
          subscriptions: ['MKBHD', 'Fireship'],
          watchedVideos: [{ title: 'New Mac Review', channelTitle: 'MKBHD' }]
        }
      );
      assert.ok(payload.state.includes('User Subscriptions:'));
      assert.ok(payload.state.includes('- MKBHD'));
      assert.ok(payload.state.includes('Recently Watched:'));
      assert.ok(payload.state.includes('- New Mac Review — MKBHD'));
      assert.ok(payload.questions['feed_0'].instructions.includes('irrelevant to the user'));
      assert.ok(payload.questions['feed_0'].instructions.includes('low-quality, AI-generated, clickbait'));
    });
  });

  describe('Graceful Fail-Open Behavior', () => {
    it('curateWatchNext fails open to original input when no API key is set', async () => {
      const input = {
        details: { id: 'v0', title: 'Video 0' },
        items: [
          { id: 'v1', title: 'Video 1' },
          { id: 'v2', title: 'Video 2' }
        ]
      };

      const result = await curateWatchNext(input, {});
      assert.deepEqual(result, input);
    });

    it('curateFeed fails open to original input when no API key is set', async () => {
      const input = {
        items: [
          { id: 'v1', title: 'Video 1' },
          { id: 'v2', title: 'Video 2' }
        ]
      };

      const result = await curateFeed(input, {});
      assert.deepEqual(result, input);
    });

    it('executeJevQuery returns null on invalid or unreachable endpoint', async () => {
      const result = await executeJevQuery(
        { state: 'test', questions: {} },
        'apikey_invalid_test',
        50 // Very short timeout
      );
      assert.equal(result, null);
    });
  });

  describe('Re-Ranking and Scoring Logic', () => {
    it('curateWatchNext re-ranks items according to Jev answer scores and confidence', async () => {
      const originalFetch = globalThis.fetch;
      try {
        // Mock Jev response elevating high-signal candidate (index 1) over low-signal candidate (index 0)
        globalThis.fetch = async () => {
          return new Response(JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              rec_0: { type: 'score', score: 0.1, confidence: 0.95 }, // Clickbait
              rec_1: { type: 'score', score: 3.8, confidence: 0.90 }  // High relevance
            }
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        };

        const watchNext = {
          details: { id: 'v0', title: 'Building Apple TV Apps', channelTitle: 'Dev' },
          items: [
            { id: 'v_clickbait', title: 'SHOCKING SECRET!' },
            { id: 'v_relevant', title: 'SwiftUI TV Performance Optimization' }
          ]
        };

        const env = { TYPESAFE_API_KEY: 'apikey_mock_test' };
        const curated = await curateWatchNext(watchNext, env);

        assert.equal(curated.items[0].id, 'v_relevant');
        assert.equal(curated.items[1].id, 'v_clickbait');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('curateFeed re-ranks items according to substance scores', async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async () => {
          return new Response(JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              feed_0: { type: 'score', score: 0.2, confidence: 0.8 },
              feed_1: { type: 'score', score: 3.5, confidence: 0.85 }
            }
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        };

        const feed = {
          items: [
            { id: 'f_low', title: 'Random Gossip' },
            { id: 'f_high', title: 'Deep Tech Documentary' }
          ]
        };

        const env = { TYPESAFE_API_KEY: 'apikey_mock_test' };
        const curated = await curateFeed(feed, env);

        assert.equal(curated.items[0].id, 'f_high');
        assert.equal(curated.items[1].id, 'f_low');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('preserves items beyond MAX_CURATION_ITEMS in their original order', async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async () => {
          const answers = {};
          for (let i = 0; i < 25; i++) {
            answers[`rec_${i}`] = { type: 'score', score: 25 - i, confidence: 1 };
          }
          return new Response(JSON.stringify({ model: 'jev-1.13.0', answers }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        };

        const items = [];
        for (let i = 0; i < 30; i++) {
          items.push({ id: `item_${i}`, title: `Title ${i}` });
        }

        const watchNext = { details: { id: 'main', title: 'Main' }, items };
        const env = { TYPESAFE_API_KEY: 'apikey_mock_test' };
        const curated = await curateWatchNext(watchNext, env);

        assert.equal(curated.items.length, 30);
        // Top 25 should be re-ranked (item_0 had highest score 25, so it remains first)
        assert.equal(curated.items[0].id, 'item_0');
        // Trailing items 25..29 should remain untouched at index 25..29
        assert.equal(curated.items[25].id, 'item_25');
        assert.equal(curated.items[29].id, 'item_29');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('ensures API key is never exposed on the returned FeedResponse or WatchNextResponse objects', async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async () => {
          return new Response(JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              rec_0: { type: 'score', score: 3.0, confidence: 0.9 },
              rec_1: { type: 'score', score: 2.0, confidence: 0.9 }
            }
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        };

        const SECRET_KEY = 'apikey_super_private_secret_never_leak';
        const watchNext = {
          details: { id: 'v0', title: 'Test Video' },
          items: [
            { id: 'v1', title: 'Rec 1' },
            { id: 'v2', title: 'Rec 2' }
          ]
        };

        const curated = await curateWatchNext(watchNext, { TYPESAFE_API_KEY: SECRET_KEY });
        const serialized = JSON.stringify(curated);

        assert.ok(!serialized.includes(SECRET_KEY), 'Curated response must not leak API key');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('ranks merged search results against the query using System One scores', async () => {
      const payload = buildSearchPayload('fusion reactor', [
        { id: 's1', title: 'Unrelated Vlog', channelTitle: 'Daily' },
        { id: 's2', title: 'Inside ITER Fusion Reactor', channelTitle: 'Real Engineering' }
      ]);
      assert.ok(payload.state.includes('fusion reactor'));
      assert.ok(payload.questions.search_0);
      assert.ok(payload.questions.search_1);

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async () =>
          new Response(JSON.stringify({
            answers: {
              search_0: { type: 'score', score: 1.5, confidence: 0.9 },
              search_1: { type: 'score', score: 4.8, confidence: 0.95 }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });

        const feed = {
          items: [
            { id: 's1', title: 'Unrelated Vlog', channelTitle: 'Daily' },
            { id: 's2', title: 'Inside ITER Fusion Reactor', channelTitle: 'Real Engineering' }
          ],
          continuationToken: 'tok_search'
        };
        const curated = await curateSearch(feed, 'fusion reactor', { TYPESAFE_API_KEY: 'test_key' });
        assert.deepEqual(curated.items.map((v) => v.id), ['s2', 's1']);
        assert.equal(curated.continuationToken, 'tok_search');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('buildFeedPayload attaches Jev Choice questions from dynamic Gemini topicLabels', () => {
      const candidates = [
        { title: 'MacBook Pro M4 Review', channelTitle: 'TechChan' },
        { title: 'Japanese Ramen Broth', channelTitle: 'FoodLab' }
      ];

      const withoutLabels = buildFeedPayload(candidates);
      assert.equal(withoutLabels.questions.topic_0, undefined);

      const withLabels = buildFeedPayload(candidates, null, ['Consumer Tech', 'Cooking', 'Consumer Tech']);
      assert.equal(withLabels.questions.topic_0.type, 'choice');
      assert.deepEqual(Object.keys(withLabels.questions.topic_0.criteria), [
        'Consumer Tech',
        'Cooking',
        'other'
      ]);
      assert.equal(withLabels.questions.topic_1.type, 'choice');
    });

    it('arrangeByModelLabels diversifies uniformly across channel and Jev topic label vector plus Noul conflicts', () => {
      const scored = [
        { item: { id: 'a1', channelTitle: 'Chan A' }, topic: 'consumer tech' },
        { item: { id: 'b1', channelTitle: 'Chan B' }, topic: 'consumer tech' },
        { item: { id: 'a2', channelTitle: 'Chan A' }, topic: 'cooking' },
        { item: { id: 'c1', channelTitle: 'Chan C' }, topic: 'history' },
        { item: { id: 'd1', channelTitle: 'Chan D' }, topic: 'space' }
      ];

      // Even though Chan A and Chan B are different channels, both share topic 'consumer tech'
      // a2 shares channel 'Chan A' with a1 so it is deferred until after c1 and d1
      const ordered = arrangeByModelLabels(scored, new Set());
      assert.deepEqual(
        ordered.map((v) => v.id),
        ['a1', 'c1', 'd1', 'b1', 'a2']
      );

      // Pairwise Noul conflict keeps two items apart even with distinct labels/channels
      const withConflict = arrangeByModelLabels(
        [
          { item: { id: 'x1', channelTitle: 'C1' }, topic: 't1' },
          { item: { id: 'x2', channelTitle: 'C2' }, topic: 't2' },
          { item: { id: 'x3', channelTitle: 'C3' }, topic: 't3' }
        ],
        new Set(['0:1'])
      );
      assert.deepEqual(withConflict.map((v) => v.id), ['x1', 'x3', 'x2']);
    });

    it('curateFeed runs Jev score + dynamic Choice and pairwise Noul same-topic check', async () => {
      const originalFetch = globalThis.fetch;
      const payloads = [];
      try {
        globalThis.fetch = async (_url, opts) => {
          const body = JSON.parse(opts.body);
          payloads.push(body);
          if (payloads.length === 1) {
            return new Response(JSON.stringify({
              answers: {
                feed_0: { type: 'score', score: 4.9, confidence: 1 },
                topic_0: { type: 'choice', choice: 'Phones', confidence: 0.95 },
                feed_1: { type: 'score', score: 4.8, confidence: 1 },
                topic_1: { type: 'choice', choice: 'Phones', confidence: 0.95 },
                feed_2: { type: 'score', score: 4.2, confidence: 1 },
                topic_2: { type: 'choice', choice: 'Food', confidence: 0.95 },
                feed_3: { type: 'score', score: 4.0, confidence: 1 },
                topic_3: { type: 'choice', choice: 'History', confidence: 0.95 }
              }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            answers: {
              same_0_1: { type: 'noul', noul: 0.92 }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        const feed = {
          items: [
            { id: 'v_phone_1', title: 'iPhone 17 Camera', channelTitle: 'Chan A' },
            { id: 'v_phone_2', title: 'Galaxy S26 Battery', channelTitle: 'Chan B' },
            { id: 'v_food', title: 'Ramen Broth', channelTitle: 'Chan C' },
            { id: 'v_hist', title: 'Roman Aqueducts', channelTitle: 'Chan D' }
          ]
        };

        const curated = await curateFeed(feed, { TYPESAFE_API_KEY: 'test_key' }, null, ['Phones', 'Food', 'History']);
        assert.equal(payloads.length, 2);
        assert.equal(payloads[0].questions.topic_0.type, 'choice');
        assert.equal(payloads[1].questions.same_0_1.type, 'noul');
        assert.deepEqual(
          curated.items.map((v) => v.id),
          ['v_phone_1', 'v_food', 'v_hist', 'v_phone_2']
        );

        // Sanity check buildSameTopicPayload skips pairs from different labels
        assert.equal(
          buildSameTopicPayload([
            { item: { id: '1', title: 'A', channelTitle: 'C1' }, topic: 'Food' },
            { item: { id: '2', title: 'B', channelTitle: 'C2' }, topic: 'History' }
          ]),
          null
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});
