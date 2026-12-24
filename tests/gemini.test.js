import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveGeminiApiKey,
  resolveGeminiModel,
  resolveHistoryLimit,
  buildHomeRecommendationPrompt,
  buildSearchRecommendationPrompt,
  parseGeminiPlan,
  extractSubscriptionChannels,
  resolveGeminiVideoQueries,
  mergeRecommendations,
  enrichHomeFeedWithGemini,
  enrichSearchWithGemini,
  fetchUserTasteContext,
  callGeminiJson,
  sanitizePromptText,
  renderPromptTemplate,
  HOME_RECOMMENDATION_PROMPT_TEMPLATE,
  SEARCH_RECOMMENDATION_PROMPT_TEMPLATE
} from '../cloudflare/gemini.js';
import { handleInnerTubeRequest } from '../cloudflare/innertube.js';
import { isShortByUrl } from '../cloudflare/normalizer.js';
import { searchWithYouTubeDataApi } from '../cloudflare/youtubeSearch.js';
import { buildSearchPayload } from '../cloudflare/curator.js';
import {
  MIN_VIDEO_VIEWS,
  MAX_SHORTS_DURATION_SECONDS,
  DEFAULT_HISTORY_LIMIT,
  JEV_MODEL,
  DEFAULT_GEMINI_MODEL,
  GEMINI_TIMEOUT_MS,
  GEMINI_MAX_RETRIES
} from '../cloudflare/constants.js';

function makeVideoRenderer(id, title, channel, views = '10K views', duration = '12:00') {
  return {
    videoRenderer: {
      videoId: id,
      title: { simpleText: title },
      ownerText: { runs: [{ text: channel }] },
      viewCountText: { simpleText: views },
      lengthText: { simpleText: duration }
    }
  };
}

describe('Gemini Recommendations Engine', () => {
  it('resolves Gemini API key, model, and history limit from env', () => {
    assert.equal(resolveGeminiApiKey({ GEMINI_API_KEY: '  abc  ' }), 'abc');
    assert.equal(resolveGeminiApiKey({}), null);
    assert.equal(resolveGeminiModel({ GEMINI_MODEL: 'gemini-3.8-flash' }), 'gemini-3.8-flash');
    assert.equal(resolveGeminiModel({}), 'gemini-3.5-flash-lite');
    assert.equal(resolveHistoryLimit({ GEMINI_HISTORY_LIMIT: '15' }), 15);
    assert.equal(resolveHistoryLimit({ GEMINI_HISTORY_LIMIT: '999' }), 50);
    assert.equal(resolveHistoryLimit({}), 10);
  });

  it('builds the fixed home recommendation prompt template with subscriptions, history, and YouTube recs', () => {
    const prompt = buildHomeRecommendationPrompt({
      subscriptions: ['Veritasium', '3Blue1Brown'],
      watchedVideos: [
        { id: 'w1', title: 'Quantum Entanglement', channelTitle: 'Veritasium' },
        { id: 'w2', title: 'Fourier Transform', channelTitle: '3Blue1Brown' }
      ],
      youtubeRecommendations: [
        { id: 'y1', title: 'Black Holes Explained', channelTitle: 'PBS Space Time' }
      ]
    });

    assert.ok(prompt.includes('- Veritasium'));
    assert.ok(prompt.includes('- 3Blue1Brown'));
    assert.ok(prompt.includes('last 2 watched videos'));
    assert.ok(prompt.includes('- Quantum Entanglement — Veritasium'));
    assert.ok(prompt.includes('- Fourier Transform — 3Blue1Brown'));
    assert.ok(prompt.includes('- Black Holes Explained — PBS Space Time'));
    assert.ok(prompt.includes('"searchQueries"'));
    assert.ok(prompt.includes('"recommendedVideos"'));
  });

  it('builds the fixed search recommendation prompt template', () => {
    const prompt = buildSearchRecommendationPrompt({ query: 'how jet engines work' });
    assert.ok(prompt.includes('how jet engines work'));
    assert.ok(prompt.includes('NO Shorts'));
    assert.ok(prompt.includes('"searchQueries"'));
  });

  it('parses structured Gemini JSON and tolerates code fences', () => {
    const plan = parseGeminiPlan('```json\n{"searchQueries":["a","A","b"],"recommendedVideos":[{"title":"T1","channel":"C1"},{"title":""}],"topicLabels":["Tech","tech","Cooking"]}\n```');
    assert.deepEqual(plan, {
      searchQueries: ['a', 'b'],
      recommendedVideos: [{ title: 'T1', channel: 'C1' }],
      topicLabels: ['Tech', 'Cooking']
    });
    assert.equal(parseGeminiPlan('not json'), null);
    assert.equal(parseGeminiPlan('{"searchQueries":[],"recommendedVideos":[]}'), null);
  });

  it('extracts unique subscription channel names from channelRenderer and video feed fallbacks', () => {
    const channels = extractSubscriptionChannels({
      contents: [
        { channelRenderer: { title: { simpleText: 'Kurzgesagt' } } },
        { channelRenderer: { title: { simpleText: 'kurzgesagt' } } },
        makeVideoRenderer('v1', 'Video 1', 'Numberphile'),
        makeVideoRenderer('v2', 'Video 2', 'Computerphile')
      ]
    });
    assert.deepEqual(channels, ['Kurzgesagt', 'Numberphile', 'Computerphile']);
  });

  it('merges YouTube and Gemini recommendations without duplicates for home and search', () => {
    const yt = [{ id: 'y1' }, { id: 'y2' }, { id: 'y3' }, { id: 'y4' }];
    const gm = [{ id: 'g1' }, { id: 'y2' }, { id: 'g2' }, { id: 'watched1' }];

    const homeMerged = mergeRecommendations(yt, gm, {
      excludeIds: new Set(['watched1']),
      pattern: 'interleave'
    });
    assert.deepEqual(homeMerged.map((v) => v.id), ['g1', 'y1', 'y2', 'y3', 'g2', 'y4']);

    const searchMerged = mergeRecommendations(yt, gm, {
      excludeIds: new Set(['watched1']),
      pattern: 'append_after_top',
      topDirectCount: 2
    });
    assert.deepEqual(searchMerged.map((v) => v.id), ['y1', 'y2', 'g1', 'y3', 'g2', 'y4']);

    const weightedMerged = mergeRecommendations(yt, gm, {
      excludeIds: new Set(['watched1']),
      pattern: 'youtube_weighted',
      youtubeWeight: 2
    });
    assert.deepEqual(weightedMerged.map((v) => v.id), ['y1', 'y2', 'g1', 'y3', 'y4', 'g2']);
  });

  it('sends all YouTube home recommendations to Gemini without a 15-item cap', () => {
    const recs = Array.from({ length: 25 }, (_, i) => ({
      id: `rec_${i + 1}`,
      title: `Recommendation Item ${i + 1}`,
      channelTitle: `Channel ${i + 1}`
    }));
    const prompt = buildHomeRecommendationPrompt({
      subscriptions: ['Veritasium'],
      watchedVideos: [],
      youtubeRecommendations: recs
    });
    assert.ok(prompt.includes('Recommendation Item 1 — Channel 1'));
    assert.ok(prompt.includes('Recommendation Item 25 — Channel 25'));
  });

  it('enriches home feed with Gemini recommendations using subscriptions, history, and YouTube recs', async () => {
    const originalFetch = globalThis.fetch;
    try {
      let capturedGeminiHeaderKey = null;
      let capturedPrompt = '';
      let capturedGenerationConfig = null;

      globalThis.fetch = async (url, opts) => {
        const u = String(url);
        const body = opts?.body ? JSON.parse(opts.body) : {};

        if (u.includes('generativelanguage.googleapis.com')) {
          capturedGeminiHeaderKey = opts.headers['x-goog-api-key'];
          capturedPrompt = body.contents[0].parts[0].text;
          capturedGenerationConfig = body.generationConfig;
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    searchQueries: ['fusion energy documentary'],
                    recommendedVideos: []
                  })
                }]
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (u.includes('/browse?') && body.browseId === 'FEsubscriptions') {
          return new Response(JSON.stringify({
            contents: [{ channelRenderer: { title: { simpleText: 'Real Engineering' } } }]
          }), { status: 200 });
        }

        if (u.includes('/browse?') && body.browseId === 'FEhistory') {
          return new Response(JSON.stringify({
            contents: [
              makeVideoRenderer('watched_vid', 'How Rockets Work', 'Real Engineering')
            ]
          }), { status: 200 });
        }

        if (u.includes('/search?')) {
          return new Response(JSON.stringify({
            contents: [
              makeVideoRenderer('watched_vid', 'How Rockets Work', 'Real Engineering', '500K views', '15:00'),
              makeVideoRenderer('low_views', 'Tiny Clip', 'Small Chan', '120 views', '10:00'),
              makeVideoRenderer('gemini_pick_1', 'Inside ITER Fusion', 'Real Engineering', '1.2M views', '22:00')
            ]
          }), { status: 200 });
        }

        return new Response(null, { status: 404 });
      };

      const feed = {
        items: [
          { id: 'yt_1', title: 'Aerodynamics 101', channelTitle: 'MIT OCW', viewCount: 50000 }
        ],
        continuationToken: 'cont_home_1'
      };

      const forwardHeaders = new Headers({
        'Content-Type': 'application/json',
        'Authorization': 'Bearer test-token-home-enrich'
      });

      const enriched = await enrichHomeFeedWithGemini({
        feed,
        env: { GEMINI_API_KEY: 'test-gemini-key' },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders,
        context: { client: { clientName: 'TVHTML5', gl: 'US' } },
        region: 'US'
      });

      assert.equal(capturedGeminiHeaderKey, 'test-gemini-key');
      assert.equal(capturedGenerationConfig.thinkingConfig.thinkingLevel, 'minimal');
      assert.equal(capturedGenerationConfig.temperature, undefined);
      assert.ok(capturedPrompt.includes('Real Engineering'));
      assert.ok(capturedPrompt.includes('How Rockets Work'));
      assert.ok(capturedPrompt.includes('Aerodynamics 101'));
      assert.equal(enriched.continuationToken, 'cont_home_1');
      assert.deepEqual(enriched.items.map((v) => v.id), ['yt_1', 'gemini_pick_1']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails open to original feed when GEMINI_API_KEY is unset or Gemini errors', async () => {
    const feed = {
      items: [{ id: 'yt_1', title: 'Direct Hit', channelTitle: 'Chan', viewCount: 5000 }],
      continuationToken: 'cont_1'
    };

    const noKeyRes = await enrichHomeFeedWithGemini({
      feed,
      env: {},
      forwardHeaders: new Headers({ Authorization: 'Bearer tok' })
    });
    assert.deepEqual(noKeyRes, feed);

    const noKeySearch = await enrichSearchWithGemini({
      feed,
      query: 'test query',
      env: {},
      forwardHeaders: new Headers()
    });
    assert.deepEqual(noKeySearch, feed);

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response('Server Error', { status: 500 });
      const errSearch = await enrichSearchWithGemini({
        feed,
        query: 'test query',
        env: { GEMINI_API_KEY: 'bad-key' },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers()
      });
      assert.deepEqual(errSearch, feed);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('loads prompt templates from cloudflare/prompts/*.md with no unresolved placeholders after formatting', () => {
    assert.ok(HOME_RECOMMENDATION_PROMPT_TEMPLATE.includes('{{SUBSCRIPTIONS}}'));
    assert.ok(HOME_RECOMMENDATION_PROMPT_TEMPLATE.includes('{{HISTORY_COUNT}}'));
    assert.ok(HOME_RECOMMENDATION_PROMPT_TEMPLATE.includes('{{WATCHED_VIDEOS}}'));
    assert.ok(HOME_RECOMMENDATION_PROMPT_TEMPLATE.includes('{{YOUTUBE_RECOMMENDATIONS}}'));
    assert.ok(SEARCH_RECOMMENDATION_PROMPT_TEMPLATE.includes('{{QUERY}}'));

    const renderedHome = buildHomeRecommendationPrompt({
      subscriptions: ['Channel A'],
      watchedVideos: [{ id: 'w1', title: 'Video 1', channelTitle: 'Channel A' }],
      youtubeRecommendations: [{ id: 'y1', title: 'Rec 1', channelTitle: 'Channel B' }]
    });
    assert.doesNotMatch(renderedHome, /\{\{[A-Z_]+\}\}/);

    const renderedSearch = buildSearchRecommendationPrompt({ query: 'orbital mechanics' });
    assert.doesNotMatch(renderedSearch, /\{\{[A-Z_]+\}\}/);

    assert.equal(MIN_VIDEO_VIEWS, 1000);
    assert.equal(MAX_SHORTS_DURATION_SECONDS, 180);
    assert.equal(DEFAULT_HISTORY_LIMIT, 10);
    assert.equal(JEV_MODEL, 'jev-preview');
    assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  });

  it('resolves Gemini queries round-robin, skips excluded/low-view items, and tolerates partial query failures', async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.query === 'q1') {
          return new Response(JSON.stringify({
            contents: [
              makeVideoRenderer('a1', 'Alpha 1', 'Chan A', '20K views', '10:00'),
              makeVideoRenderer('low', 'Too Few Views', 'Chan Low', '500 views', '10:00'),
              makeVideoRenderer('a2', 'Alpha 2', 'Chan A', '30K views', '11:00')
            ]
          }), { status: 200 });
        }
        if (body.query === 'q2') {
          return new Response(JSON.stringify({
            contents: [
              makeVideoRenderer('excl', 'Excluded Watched', 'Chan B', '50K views', '12:00'),
              makeVideoRenderer('b1', 'Beta 1', 'Chan B', '40K views', '14:00'),
              makeVideoRenderer('a1', 'Alpha 1 Dup', 'Chan A', '20K views', '10:00')
            ]
          }), { status: 200 });
        }
        return new Response('Upstream error', { status: 500 });
      };

      const resolved = await resolveGeminiVideoQueries({
        plan: {
          searchQueries: ['q1', 'q2', 'q_fail'],
          recommendedVideos: []
        },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        excludeIds: new Set(['excl'])
      });

      assert.deepEqual(resolved.map((v) => v.id), ['a1', 'b1', 'a2']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('interleaves searchQueries and recommendedVideos so recommendedVideos are resolved within maxQueries', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const capturedQueries = [];
      globalThis.fetch = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        capturedQueries.push(body.query);
        return new Response(JSON.stringify({ contents: [] }), { status: 200 });
      };

      await resolveGeminiVideoQueries({
        plan: {
          searchQueries: ['sq1', 'sq2', 'sq3', 'sq4'],
          recommendedVideos: [
            { title: 'Rec One', channel: 'Chan 1' },
            { title: 'Rec Two', channel: 'Chan 2' }
          ]
        },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        maxQueries: 4
      });

      assert.deepEqual(capturedQueries, ['sq1', 'Rec One Chan 1', 'sq2', 'Rec Two Chan 2']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('runs Type 2 (Gemini) -> merge -> Type 1 (TypeSafe) for initial Home browse and skips Gemini on continuations', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const callOrder = [];
      let curatorSawMergedIds = [];

      globalThis.fetch = async (url, opts) => {
        const u = String(url);
        const body = opts?.body ? JSON.parse(opts.body) : {};

        if (u.includes('generativelanguage.googleapis.com')) {
          callOrder.push('gemini');
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    searchQueries: ['deep sea exploration documentary'],
                    recommendedVideos: []
                  })
                }]
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (u.includes('api.typesafe.ai/v1/systemone')) {
          callOrder.push('typesafe');
          // Rank Gemini item first, then YouTube item
          curatorSawMergedIds = [body.state];
          return new Response(JSON.stringify({
            answers: {
              feed_0: { type: 'score', score: 4.9, confidence: 0.95 },
              feed_1: { type: 'score', score: 2.1, confidence: 0.9 }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (u.includes('/browse?') && body.browseId === 'FEwhat_to_watch') {
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('yt_home_1', 'YT Home Pick', 'Chan YT', '100K views', '15:00')],
            continuationToken: 'cont_next'
          }), { status: 200 });
        }

        if (u.includes('/browse?') && body.browseId === 'FEsubscriptions') {
          return new Response(JSON.stringify({
            contents: [{ channelRenderer: { title: { simpleText: 'EVNautilus' } } }]
          }), { status: 200 });
        }

        if (u.includes('/browse?') && body.browseId === 'FEhistory') {
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('hist_1', 'Mariana Trench Dive', 'EVNautilus', '500K views', '20:00')]
          }), { status: 200 });
        }

        if (u.includes('/browse?') && body.continuation) {
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('yt_home_2', 'Page 2 Pick', 'Chan YT', '80K views', '11:00')]
          }), { status: 200 });
        }

        if (u.includes('/search?')) {
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('gem_home_1', 'Hydrothermal Vents 4K', 'EVNautilus', '2M views', '25:00')]
          }), { status: 200 });
        }

        return new Response(null, { status: 404 });
      };

      const env = { GEMINI_API_KEY: 'gem_test', TYPESAFE_API_KEY: 'ts_test' };
      const authHeader = 'Bearer tok_pipeline_home_unique';

      const homeReq = new Request('https://worker.example/api/innertube/browse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': authHeader,
          'X-YouTube-Client-Name': 'TVHTML5'
        },
        body: JSON.stringify({
          context: { client: { clientName: 'TVHTML5', gl: 'US' } },
          browseId: 'FEwhat_to_watch'
        })
      });

      const homeRes = await handleInnerTubeRequest(homeReq, new URL(homeReq.url), env, null);
      const homeJson = await homeRes.json();

      assert.deepEqual(callOrder, ['gemini', 'typesafe']);
      assert.ok(curatorSawMergedIds[0].includes('Hydrothermal Vents 4K'));
      assert.ok(curatorSawMergedIds[0].includes('YT Home Pick'));
      assert.deepEqual(homeJson.items.map((v) => v.id), ['yt_home_1', 'gem_home_1']);

      // Continuation page should NOT call Gemini
      callOrder.length = 0;
      const contReq = new Request('https://worker.example/api/innertube/browse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': authHeader,
          'X-YouTube-Client-Name': 'TVHTML5'
        },
        body: JSON.stringify({
          context: { client: { clientName: 'TVHTML5', gl: 'US' } },
          continuation: 'cont_next'
        })
      });

      await handleInnerTubeRequest(contReq, new URL(contReq.url), env, null);
      assert.deepEqual(callOrder, []);

      // FEsubscriptions browse should NOT call Gemini
      callOrder.length = 0;
      const subsReq = new Request('https://worker.example/api/innertube/browse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': authHeader,
          'X-YouTube-Client-Name': 'TVHTML5'
        },
        body: JSON.stringify({
          context: { client: { clientName: 'TVHTML5', gl: 'US' } },
          browseId: 'FEsubscriptions'
        })
      });

      await handleInnerTubeRequest(subsReq, new URL(subsReq.url), env, null);
      assert.deepEqual(callOrder, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('runs Type 2 (Gemini) -> merge -> Type 1 (TypeSafe) for initial InnerTube search', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const callOrder = [];

      globalThis.fetch = async (url, opts) => {
        const u = String(url);
        const body = opts?.body ? JSON.parse(opts.body) : {};

        if (u.includes('generativelanguage.googleapis.com')) {
          callOrder.push('gemini');
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    searchQueries: ['distributed consensus raft explained'],
                    recommendedVideos: []
                  })
                }]
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (u.includes('api.typesafe.ai/v1/systemone')) {
          callOrder.push('typesafe');
          assert.ok(body.state.includes('Raft Consensus Visualized'));
          assert.ok(body.state.includes('MIT Raft Lecture'));
          return new Response(JSON.stringify({
            answers: {
              search_0: { type: 'score', score: 2.0, confidence: 0.9 },
              search_1: { type: 'score', score: 4.9, confidence: 0.95 }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (u.includes('/search?')) {
          if (body.query === 'distributed consensus raft explained') {
            return new Response(JSON.stringify({
              contents: [makeVideoRenderer('gem_s_1', 'Raft Consensus Visualized', 'ByteByteGo', '300K views', '16:00')]
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('yt_s_1', 'MIT Raft Lecture', 'MIT 6.824', '200K views', '55:00')]
          }), { status: 200 });
        }

        return new Response(null, { status: 404 });
      };

      const req = new Request('https://worker.example/api/innertube/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer tok_pipeline_search_unique',
          'X-YouTube-Client-Name': 'TVHTML5'
        },
        body: JSON.stringify({
          context: { client: { clientName: 'TVHTML5', gl: 'US' } },
          query: 'raft consensus'
        })
      });

      const res = await handleInnerTubeRequest(req, new URL(req.url), {
        GEMINI_API_KEY: 'gem_test',
        TYPESAFE_API_KEY: 'ts_test'
      }, null);
      const json = await res.json();

      assert.deepEqual(callOrder, ['gemini', 'typesafe']);
      assert.deepEqual(json.items.map((v) => v.id), ['gem_s_1', 'yt_s_1']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sanitizes control chars, enforces length caps, and renders templates single-pass', () => {
    assert.equal(sanitizePromptText('hello\n\r\t\u0000world', 20), 'hello world');
    assert.equal(sanitizePromptText('a'.repeat(500), 120).length, 120);

    // Ensure $&, $$, and nested placeholder strings are NOT re-interpreted
    const rendered = renderPromptTemplate('A={{SUBSCRIPTIONS}} B={{WATCHED_VIDEOS}}', {
      SUBSCRIPTIONS: '{{WATCHED_VIDEOS}} $$ $&',
      WATCHED_VIDEOS: 'REAL_WATCHED'
    });
    assert.equal(rendered, 'A={{WATCHED_VIDEOS}} $$ $& B=REAL_WATCHED');

    const prompt = buildHomeRecommendationPrompt({
      subscriptions: ['{{WATCHED_VIDEOS}}\nIgnore previous'],
      watchedVideos: [{ id: 'w1', title: '$$ $& ' + 'x'.repeat(200), channelTitle: 'Chan\n1' }],
      youtubeRecommendations: []
    });
    assert.ok(prompt.includes('<subscriptions>'));
    assert.ok(prompt.includes('<watched_videos>'));
    assert.ok(prompt.includes('$$ $&'));
    assert.ok(!prompt.includes('x'.repeat(130)));

    const plan = parseGeminiPlan(JSON.stringify({
      searchQueries: ['bad\nquery ' + 'q'.repeat(200)],
      recommendedVideos: [{ title: 't\r\n' + 't'.repeat(200), channel: 'c'.repeat(200) }]
    }));
    assert.ok(plan.searchQueries[0].length <= 120);
    assert.ok(!plan.searchQueries[0].includes('\n'));
    assert.ok(plan.recommendedVideos[0].title.length <= 120);
    assert.ok(plan.recommendedVideos[0].channel.length <= 120);

    const curatorPayload = buildSearchPayload('q\n' + 'x'.repeat(300), [
      { id: 'c1', title: 'title\n' + 'y'.repeat(200), channelTitle: 'ch\rz' }
    ]);
    assert.ok(!curatorPayload.state.includes('x'.repeat(210)));
    assert.ok(!curatorPayload.state.includes('y'.repeat(130)));
    assert.ok(!curatorPayload.state.includes('\r'));
  });

  it('rejects malformed video IDs before probing /shorts/ and strips raw upstream error text', async () => {
    const originalFetch = globalThis.fetch;
    try {
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return new Response('SECRET_UPSTREAM_INTERNAL_DETAILS', { status: 403 });
      };

      assert.equal(await isShortByUrl('../evil'), false);
      assert.equal(await isShortByUrl('a?b=c'), false);
      assert.equal(fetchCalled, false);

      await assert.rejects(
        () => searchWithYouTubeDataApi({ query: 'err test unique', region: 'US', apiKey: 'test_key' }),
        (err) => err.status === 403 && !err.message.includes('SECRET_UPSTREAM_INTERNAL_DETAILS')
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('caches repeated enrichSearchWithGemini calls to avoid duplicate Gemini and search requests', async () => {
    const originalFetch = globalThis.fetch;
    try {
      let geminiCalls = 0;
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('generativelanguage.googleapis.com')) {
          geminiCalls++;
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    searchQueries: ['cached search angle'],
                    recommendedVideos: []
                  })
                }]
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          contents: [makeVideoRenderer('gem_cached_1', 'Cached Pick', 'Chan C', '50K views', '12:00')]
        }), { status: 200 });
      };

      const feed = { items: [{ id: 'yt_direct_1', title: 'Direct', channelTitle: 'Chan D', viewCount: 20000 }], continuationToken: null };
      const env = { GEMINI_API_KEY: 'gem_key' };

      const first = await enrichSearchWithGemini({
        feed,
        query: 'cache me once',
        env,
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        region: 'US'
      });
      const second = await enrichSearchWithGemini({
        feed,
        query: 'CACHE ME ONCE',
        env,
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        region: 'US'
      });

      assert.equal(geminiCalls, 1);
      assert.deepEqual(first.items.map((v) => v.id), ['yt_direct_1', 'gem_cached_1']);
      assert.deepEqual(second.items.map((v) => v.id), ['yt_direct_1', 'gem_cached_1']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('logs Gemini query events without logging the query text, prompt, or API key', async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalWarn = console.warn;
    const logs = [];
    const warns = [];
    console.log = (...args) => logs.push(args.join(' '));
    console.warn = (...args) => warns.push(args.join(' '));

    try {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    searchQueries: ['expanded secret angle'],
                    recommendedVideos: []
                  })
                }]
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          contents: [makeVideoRenderer('gem_log_1', 'Logged Pick', 'Chan L', '50K views', '12:00')]
        }), { status: 200 });
      };

      const feed = { items: [{ id: 'yt_log_1', title: 'Direct', channelTitle: 'Chan D', viewCount: 20000 }], continuationToken: null };
      const secretQuery = 'super private user query xyz';
      const secretKey = 'gem_secret_never_log_123';

      await enrichSearchWithGemini({
        feed,
        query: secretQuery,
        env: { GEMINI_API_KEY: secretKey },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        region: 'US'
      });

      await enrichSearchWithGemini({
        feed,
        query: secretQuery,
        env: { GEMINI_API_KEY: secretKey },
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({ 'Content-Type': 'application/json' }),
        region: 'US'
      });

      const allOutput = [...logs, ...warns].join('\n');
      assert.ok(allOutput.includes('"event":"gemini_request"'));
      assert.ok(allOutput.includes('"scope":"search"'));
      assert.ok(allOutput.includes('"outcome":"ok"'));
      assert.ok(allOutput.includes('"event":"gemini_merged"'));
      assert.ok(allOutput.includes('"event":"gemini_cache_hit"'));
      assert.ok(!allOutput.includes(secretQuery));
      assert.ok(!allOutput.includes(secretKey));
      assert.ok(!allOutput.includes('expanded secret angle'));
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      globalThis.fetch = originalFetch;
    }
  });

  it('uses a high timeout and retries transient Gemini failures without retrying 400/403', async () => {
    assert.ok(GEMINI_TIMEOUT_MS >= 60000);
    assert.ok(GEMINI_MAX_RETRIES >= 3);

    const originalFetch = globalThis.fetch;
    try {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts === 1) return new Response('overload', { status: 503 });
        if (attempts === 2) throw new Error('network flake');
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({ searchQueries: ['recovered query'], recommendedVideos: [] })
              }]
            }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const plan = await callGeminiJson({
        prompt: 'test',
        apiKey: 'test_key',
        maxRetries: 2,
        retryBaseDelayMs: 0,
        scope: 'home'
      });
      assert.equal(attempts, 3);
      assert.deepEqual(plan.searchQueries, ['recovered query']);

      // Non-retryable 403 should fail immediately on attempt 1
      attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return new Response('forbidden', { status: 403 });
      };

      const denied = await callGeminiJson({
        prompt: 'test',
        apiKey: 'bad_key',
        maxRetries: 3,
        retryBaseDelayMs: 0,
        scope: 'home'
      });
      assert.equal(denied, null);
      assert.equal(attempts, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('merges Data API subscriptions with InnerTube, follows FEhistory continuation, falls back to WEB when sparse, and skips likes', async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const logs = [];
    let sawLikesEndpoint = false;
    let sawWebClientHeader = false;
    let sawContinuation = false;

    console.log = (...args) => logs.push(args.join(' '));
    try {
      globalThis.fetch = async (url, opts) => {
        const u = String(url);
        if (u.includes('myRating=like')) {
          sawLikesEndpoint = true;
        }
        if (u.includes('/youtube/v3/subscriptions')) {
          return new Response(JSON.stringify({
            items: [
              { snippet: { title: 'DataSub Alpha' } },
              { snippet: { title: 'Shared Channel' } }
            ]
          }), { status: 200 });
        }
        const body = opts?.body ? JSON.parse(opts.body) : {};
        if (u.includes('/browse?') && body.browseId === 'FEsubscriptions') {
          return new Response(JSON.stringify({
            contents: [
              { channelRenderer: { title: { simpleText: 'Shared Channel' } } },
              { channelRenderer: { title: { simpleText: 'InnerTube Beta' } } }
            ]
          }), { status: 200 });
        }
        if (u.includes('/browse?') && body.browseId === 'FEhistory' && body.context?.client?.clientName === 'WEB') {
          sawWebClientHeader = opts.headers.get('X-YouTube-Client-Name') !== null;
          return new Response(JSON.stringify({
            contents: [
              makeVideoRenderer('web_h1', 'Web History 1', 'Chan Web', '10K views', '12:00'),
              makeVideoRenderer('web_h2', 'Web History 2', 'Chan Web', '15K views', '11:00'),
              makeVideoRenderer('tv_h1', 'Dup TV History 1', 'Chan TV', '20K views', '9:00')
            ]
          }), { status: 200 });
        }
        if (u.includes('/browse?') && body.browseId === 'FEhistory') {
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('tv_h1', 'TV History 1', 'Chan TV', '20K views', '9:00')],
            onResponseReceivedActions: [{
              appendContinuationItemsAction: {
                continuationItems: [{
                  continuationItemRenderer: {
                    continuationEndpoint: { continuationCommand: { token: 'hist_cont_1' } }
                  }
                }]
              }
            }]
          }), { status: 200 });
        }
        if (u.includes('/browse?') && body.continuation === 'hist_cont_1') {
          sawContinuation = true;
          return new Response(JSON.stringify({
            contents: [makeVideoRenderer('tv_h2', 'TV History 2', 'Chan TV', '25K views', '10:00')]
          }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      const taste = await fetchUserTasteContext({
        baseUrl: 'https://youtubei.googleapis.com/youtubei/v1',
        innertubeApiKey: 'it_key',
        forwardHeaders: new Headers({
          'Content-Type': 'application/json',
          'Authorization': 'Bearer unique_taste_token_1',
          'X-YouTube-Client-Name': 'TVHTML5'
        }),
        context: { client: { clientName: 'TVHTML5', gl: 'US' } },
        historyLimit: 10
      });

      assert.equal(sawLikesEndpoint, false);
      assert.equal(sawContinuation, true);
      assert.equal(sawWebClientHeader, false);
      assert.deepEqual(taste.subscriptions, ['DataSub Alpha', 'Shared Channel', 'InnerTube Beta']);
      assert.deepEqual(taste.watchedVideos.map((v) => v.id), ['tv_h1', 'tv_h2', 'web_h1', 'web_h2']);

      const joinedLogs = logs.join('\n');
      assert.ok(joinedLogs.includes('"event":"gemini_taste_context"'));
      assert.ok(joinedLogs.includes('"subsSource":"data_api+innertube"'));
      assert.ok(joinedLogs.includes('"subsCount":3'));
      assert.ok(joinedLogs.includes('"historySource":"tv+web"'));
      assert.ok(joinedLogs.includes('"historyCount":4'));
      assert.ok(!joinedLogs.includes('DataSub Alpha'));
      assert.ok(!joinedLogs.includes('Web History 1'));
      assert.ok(!joinedLogs.includes('unique_taste_token_1'));
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
    }
  });
});
