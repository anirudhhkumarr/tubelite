// curator.js
// Probabilistic Recommendation Re-Ranking & Feed Curation Engine for Cloudflare Worker Gateway
// Powered by TypeSafe AI System One (Jev)

import {
  JEV_API_ENDPOINT,
  JEV_MODEL,
  CURATOR_TIMEOUT_MS as DEFAULT_TIMEOUT_MS,
  MAX_CURATION_ITEMS,
  MAX_PROMPT_FIELD_LEN,
  MAX_PROMPT_QUERY_LEN,
  DEFAULT_SUBSCRIPTIONS_LIMIT,
  MAX_HISTORY_LIMIT,
  SAME_TOPIC_THRESHOLD,
  MAX_SAME_TOPIC_PAIRS
} from './constants.js';
import CURATOR_WATCH_NEXT_PROMPT_TEMPLATE from './prompts/curator-watch-next.md';
import CURATOR_FEED_PROMPT_TEMPLATE from './prompts/curator-feed.md';
import CURATOR_FEED_NO_CONTEXT_PROMPT_TEMPLATE from './prompts/curator-feed-no-context.md';
import CURATOR_FEED_TOPIC_PROMPT_TEMPLATE from './prompts/curator-feed-topic.md';
import CURATOR_SAME_TOPIC_TEMPLATE from './prompts/curator-same-topic.md';
import CURATOR_SEARCH_PROMPT_TEMPLATE from './prompts/curator-search.md';

export {
  CURATOR_WATCH_NEXT_PROMPT_TEMPLATE,
  CURATOR_FEED_PROMPT_TEMPLATE,
  CURATOR_FEED_NO_CONTEXT_PROMPT_TEMPLATE,
  CURATOR_FEED_TOPIC_PROMPT_TEMPLATE,
  CURATOR_SAME_TOPIC_TEMPLATE,
  CURATOR_SEARCH_PROMPT_TEMPLATE
};

function renderInstruction(template, index) {
  return String(template || '')
    .trim()
    .replace(/\{\{INDEX\}\}/g, String(index));
}

function renderPairInstruction(template, indexA, indexB) {
  return String(template || '')
    .trim()
    .replace(/\{\{INDEX_A\}\}/g, String(indexA))
    .replace(/\{\{INDEX_B\}\}/g, String(indexB));
}

function parseKeyValueTemplate(template) {
  const map = {};
  for (const rawLine of String(template || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sep = line.indexOf(':');
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    if (key && value) map[key] = value;
  }
  return map;
}

const SAME_TOPIC_TEMPLATE_PARTS = parseKeyValueTemplate(CURATOR_SAME_TOPIC_TEMPLATE);

function sanitizeText(value, maxLen = MAX_PROMPT_FIELD_LEN) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Resolves the private TypeSafe / Jev API key from Worker environment or process.
 * @param {object} [env] Cloudflare Worker environment bindings
 * @returns {string|null}
 */
export function resolveApiKey(env) {
  if (env?.TYPESAFE_API_KEY && typeof env.TYPESAFE_API_KEY === 'string') {
    return env.TYPESAFE_API_KEY.trim();
  }
  if (env?.JEV_API_KEY && typeof env.JEV_API_KEY === 'string') {
    return env.JEV_API_KEY.trim();
  }
  if (typeof process !== 'undefined' && process.env) {
    if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY.trim();
    if (process.env.JEV_API_KEY) return process.env.JEV_API_KEY.trim();
  }
  return null;
}

/**
 * Executes a SystemOne query to TypeSafe AI with fail-open timeout handling.
 * @param {object} payload Request body matching SystemOne schema
 * @param {string} apiKey Private TypeSafe API key
 * @param {number} [timeoutMs] Request timeout in milliseconds
 * @returns {Promise<object|null>} Parsed JSON response or null on error/timeout
 */
export async function executeJevQuery(payload, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!apiKey || !payload) return null;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(JEV_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!res.ok) {
      return null;
    }

    return await res.json();
  } catch (err) {
    // Fail open on network errors or aborts
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Builds the Jev SystemOne payload for evaluating WatchNext recommendation candidates.
 * @param {object} currentVideo Active video details { title, channelTitle }
 * @param {Array<object>} candidates Candidate recommendation videos
 * @returns {object}
 */
export function buildWatchNextPayload(currentVideo, candidates) {
  const currentTitle = sanitizeText(currentVideo?.title) || 'Unknown Video';
  const currentChannel = sanitizeText(currentVideo?.channelTitle) || 'Unknown Channel';

  const candidateDescriptions = candidates
    .map((item, idx) => `[${idx + 1}] Title: ${sanitizeText(item.title) || 'Untitled'} (Channel: ${sanitizeText(item.channelTitle) || 'Unknown'})`)
    .join('\n');

  const state = `Current Video:\nTitle: ${currentTitle}\nChannel: ${currentChannel}\n\nCandidate Recommendations:\n${candidateDescriptions}`;

  const questions = {};
  candidates.forEach((_, idx) => {
    questions[`rec_${idx}`] = {
      type: 'score',
      instructions: renderInstruction(CURATOR_WATCH_NEXT_PROMPT_TEMPLATE, idx + 1),
      criteria: ['1', '2', '3', '4', '5']
    };
  });

  return {
    model: JEV_MODEL,
    state,
    questions
  };
}

/**
 * Curates and re-ranks WatchNext recommendations based on Jev relevance scores.
 * @param {object} watchNext Standardized WatchNextResponse { details, items, continuationToken }
 * @param {object} [env] Worker environment
 * @returns {Promise<object>} Curated WatchNextResponse (fails open to original on error)
 */
export async function curateWatchNext(watchNext, env) {
  if (!watchNext?.items || watchNext.items.length < 2) {
    return watchNext;
  }

  const apiKey = resolveApiKey(env);
  if (!apiKey) {
    return watchNext;
  }

  const candidatePool = watchNext.items.slice(0, MAX_CURATION_ITEMS);
  const remainingPool = watchNext.items.slice(MAX_CURATION_ITEMS);

  const payload = buildWatchNextPayload(watchNext.details, candidatePool);
  const response = await executeJevQuery(payload, apiKey);

  if (!response?.answers) {
    return watchNext;
  }

  const scoredCandidates = candidatePool.map((item, idx) => {
    const answer = response.answers[`rec_${idx}`];
    let score = 0;
    let confidence = 1;

    if (answer && typeof answer.score === 'number') {
      score = answer.score;
      if (typeof answer.confidence === 'number') {
        confidence = answer.confidence;
      }
    }

    // Effective rank score = calibrated score * confidence
    const effectiveScore = score * confidence;
    return { item, effectiveScore, originalIndex: idx };
  });

  // Sort descending by effectiveScore, preserving original relative order for ties
  scoredCandidates.sort((a, b) => {
    if (b.effectiveScore !== a.effectiveScore) {
      return b.effectiveScore - a.effectiveScore;
    }
    return a.originalIndex - b.originalIndex;
  });

  const reRankedItems = scoredCandidates.map(sc => sc.item).concat(remainingPool);

  return {
    ...watchNext,
    items: reRankedItems
  };
}

function normalizeTopicCriteria(topicLabels = []) {
  const criteria = {};
  const seen = new Set();
  if (!Array.isArray(topicLabels)) return criteria;
  for (const raw of topicLabels) {
    if (typeof raw !== 'string') continue;
    const label = sanitizeText(raw, 60);
    const key = label.toLowerCase();
    if (!label || seen.has(key) || key === 'other') continue;
    seen.add(key);
    criteria[label] = null;
    if (Object.keys(criteria).length >= 24) break;
  }
  if (Object.keys(criteria).length >= 2) {
    criteria.other = 'Does not fit any of the other labels';
  }
  return criteria;
}

/**
 * Builds the Jev SystemOne payload for evaluating Feed candidates.
 * When dynamic Gemini topicLabels are provided, asks a Choice question per candidate
 * in the same parallel request so Jev classifies each video into those labels.
 * @param {Array<object>} candidates Candidate feed videos
 * @param {object|null} [userContext] Optional { subscriptions, watchedVideos } user context
 * @param {Array<string>} [topicLabels] Dynamic topic labels generated by Gemini
 * @returns {object}
 */
export function buildFeedPayload(candidates, userContext = null, topicLabels = []) {
  const subs = Array.isArray(userContext?.subscriptions)
    ? userContext.subscriptions
        .filter((s) => typeof s === 'string')
        .map((s) => sanitizeText(s))
        .filter(Boolean)
        .slice(0, DEFAULT_SUBSCRIPTIONS_LIMIT)
    : [];
  const watched = Array.isArray(userContext?.watchedVideos)
    ? userContext.watchedVideos
        .map((v) => {
          const title = sanitizeText(v?.title);
          if (!title) return '';
          const channel = sanitizeText(v?.channelTitle);
          return channel ? `${title} — ${channel}` : title;
        })
        .filter(Boolean)
        .slice(0, MAX_HISTORY_LIMIT)
    : [];
  const hasUserContext = subs.length > 0 || watched.length > 0;
  const topicCriteria = normalizeTopicCriteria(topicLabels);
  const hasTopics = Object.keys(topicCriteria).length >= 2;

  const contextSections = [];
  if (subs.length > 0) {
    contextSections.push(`User Subscriptions:\n${subs.map((s) => `- ${s}`).join('\n')}`);
  }
  if (watched.length > 0) {
    contextSections.push(`Recently Watched:\n${watched.map((w) => `- ${w}`).join('\n')}`);
  }

  const candidateDescriptions = candidates
    .map((item, idx) => `[${idx + 1}] Title: ${sanitizeText(item.title) || 'Untitled'} (Channel: ${sanitizeText(item.channelTitle) || 'Unknown'})`)
    .join('\n');

  const state = contextSections.length > 0
    ? `${contextSections.join('\n\n')}\n\nFeed Candidates:\n${candidateDescriptions}`
    : `Feed Candidates:\n${candidateDescriptions}`;

  const questions = {};
  candidates.forEach((_, idx) => {
    questions[`feed_${idx}`] = {
      type: 'score',
      instructions: renderInstruction(
        hasUserContext ? CURATOR_FEED_PROMPT_TEMPLATE : CURATOR_FEED_NO_CONTEXT_PROMPT_TEMPLATE,
        idx + 1
      ),
      criteria: ['1', '2', '3', '4', '5']
    };
    if (hasTopics) {
      questions[`topic_${idx}`] = {
        type: 'choice',
        instructions: renderInstruction(CURATOR_FEED_TOPIC_PROMPT_TEMPLATE, idx + 1),
        criteria: topicCriteria
      };
    }
  });

  return {
    model: JEV_MODEL,
    state,
    questions
  };
}

/**
 * Builds a Type 1 (Jev Noul) request asking whether pairs of candidates that
 * landed in the same Gemini-generated topic label cover the same specific subject.
 */
export function buildSameTopicPayload(scoredCandidates = []) {
  const pairMeta = [];
  const questions = {};

  for (let i = 0; i < scoredCandidates.length && pairMeta.length < MAX_SAME_TOPIC_PAIRS; i++) {
    const a = scoredCandidates[i];
    if (!a?.topic) continue;
    for (let j = i + 1; j < scoredCandidates.length && pairMeta.length < MAX_SAME_TOPIC_PAIRS; j++) {
      const b = scoredCandidates[j];
      if (!b?.topic || a.topic !== b.topic) continue;
      const key = `same_${i}_${j}`;
      pairMeta.push({ key, i, j });
      questions[key] = {
        type: 'noul',
        instructions: renderPairInstruction(
          SAME_TOPIC_TEMPLATE_PARTS.instruction || '',
          i + 1,
          j + 1
        ),
        criteria: {
          true: SAME_TOPIC_TEMPLATE_PARTS.true || 'Same specific subject or video type',
          false: SAME_TOPIC_TEMPLATE_PARTS.false || 'Different subjects or video types'
        }
      };
    }
  }

  if (pairMeta.length === 0) return null;

  const candidateDescriptions = scoredCandidates
    .map((sc, idx) => `[${idx + 1}] Title: ${sanitizeText(sc.item?.title) || 'Untitled'} (Channel: ${sanitizeText(sc.item?.channelTitle) || 'Unknown'})`)
    .join('\n');

  return {
    payload: {
      model: JEV_MODEL,
      state: `Feed Candidates:\n${candidateDescriptions}`,
      questions
    },
    pairMeta
  };
}

function getChannelKey(item) {
  const raw = item?.channelId || item?.channelTitle || '';
  return String(raw).trim().toLowerCase();
}

function buildLabelVector(item, topic) {
  const labels = [];
  const channel = getChannelKey(item);
  if (channel) labels.push(`channel:${channel}`);
  if (typeof topic === 'string' && topic.trim()) {
    labels.push(`topic:${topic.trim().toLowerCase()}`);
  }
  return labels;
}

/**
 * Reorders Jev-scored candidates round-robin across a unified label vector
 * (channel + Jev-classified topic labels) and Jev's pairwise same-topic Noul
 * judgments. Never drops items and uses zero static keyword/stopword heuristics.
 */
export function arrangeByModelLabels(scoredCandidates = [], sameTopicConflicts = new Set()) {
  if (!Array.isArray(scoredCandidates) || scoredCandidates.length < 3) {
    return (scoredCandidates || []).map((sc) => sc.item);
  }

  const remaining = scoredCandidates.map((sc, pos) => ({
    ...sc,
    pos,
    labels: Array.isArray(sc.labels) ? sc.labels : buildLabelVector(sc.item, sc.topic)
  }));
  const result = [];
  const labelCounts = new Map();
  let roundCap = 1;

  const conflictsWith = (posA, posB) =>
    sameTopicConflicts.has(`${posA}:${posB}`) || sameTopicConflicts.has(`${posB}:${posA}`);
  const hitsCap = (labels, cap) => labels.some((l) => (labelCounts.get(l) || 0) >= cap);
  const sharesLabelWith = (labels, other) =>
    Boolean(other) && labels.some((l) => other.labels.includes(l));

  while (remaining.length > 0) {
    const last = result.length > 0 ? result[result.length - 1] : null;
    const recent = result.slice(-3);

    // 1. Strictest: every vector label within roundCap, no label shared with last, no Jev same-subject conflict in last 3
    let pickIdx = remaining.findIndex((c) => {
      if (hitsCap(c.labels, roundCap)) return false;
      if (sharesLabelWith(c.labels, last)) return false;
      if (recent.some((r) => conflictsWith(c.pos, r.pos))) return false;
      return true;
    });

    // 2. Relax consecutive & recent window checks while still respecting every vector label's roundCap and immediate Jev conflict
    if (pickIdx === -1) {
      pickIdx = remaining.findIndex((c) => {
        if (hitsCap(c.labels, roundCap)) return false;
        if (last && conflictsWith(c.pos, last.pos)) return false;
        return true;
      });
    }

    // 3. Relax Jev conflict if still within vector label cap
    if (pickIdx === -1) {
      pickIdx = remaining.findIndex((c) => !hitsCap(c.labels, roundCap));
    }

    if (pickIdx === -1) {
      roundCap++;
      continue;
    }

    const [picked] = remaining.splice(pickIdx, 1);
    result.push(picked);
    for (const label of picked.labels) {
      labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
    }
  }

  return result.map((entry) => entry.item);
}

/**
 * Curates and re-ranks Feed items using TypeSafe System One (Jev):
 * - Scores quality/relevance (excluding low-quality, AI-generated, clickbait)
 * - Classifies each candidate into dynamic Gemini-generated topicLabels (Choice)
 * - Checks same-label pairs semantically via Noul and spreads repeats apart
 * Fails open untouched when no API key is configured or Jev errors/times out.
 * @param {object} feed Standardized FeedResponse { items, continuationToken }
 * @param {object} [env] Worker environment
 * @param {object|null} [userContext] Optional { subscriptions, watchedVideos } user context
 * @param {Array<string>} [topicLabels] Dynamic topic labels generated by Gemini
 * @returns {Promise<object>} Curated FeedResponse
 */
export async function curateFeed(feed, env, userContext = null, topicLabels = []) {
  if (!feed?.items || feed.items.length < 2) {
    return feed;
  }

  const apiKey = resolveApiKey(env);
  if (!apiKey) {
    return feed;
  }

  const candidatePool = feed.items.slice(0, MAX_CURATION_ITEMS);
  const remainingPool = feed.items.slice(MAX_CURATION_ITEMS);

  const payload = buildFeedPayload(candidatePool, userContext, topicLabels);
  const response = await executeJevQuery(payload, apiKey);

  if (!response?.answers) {
    return feed;
  }

  let hasAnyModelTopic = false;
  const scoredCandidates = candidatePool.map((item, idx) => {
    const answer = response.answers[`feed_${idx}`];
    let score = 0;
    let confidence = 1;

    if (answer && typeof answer.score === 'number') {
      score = answer.score;
      if (typeof answer.confidence === 'number') {
        confidence = answer.confidence;
      }
    }

    const topicAnswer = response.answers[`topic_${idx}`];
    const topic = typeof topicAnswer?.choice === 'string' && topicAnswer.choice.trim()
      ? topicAnswer.choice.trim()
      : null;
    if (topic) hasAnyModelTopic = true;

    const effectiveScore = score * confidence;
    return { item, effectiveScore, originalIndex: idx, topic };
  });

  // Sort descending by effectiveScore, preserving original relative order for ties
  scoredCandidates.sort((a, b) => {
    if (b.effectiveScore !== a.effectiveScore) {
      return b.effectiveScore - a.effectiveScore;
    }
    return a.originalIndex - b.originalIndex;
  });

  let orderedTop = scoredCandidates.map((sc) => sc.item);
  if (hasAnyModelTopic && scoredCandidates.length >= 3) {
    const sameTopicConflicts = new Set();
    const pairRequest = buildSameTopicPayload(scoredCandidates);
    if (pairRequest) {
      const pairResponse = await executeJevQuery(pairRequest.payload, apiKey);
      if (pairResponse?.answers) {
        for (const { key, i, j } of pairRequest.pairMeta) {
          const prob = pairResponse.answers[key]?.noul;
          if (typeof prob === 'number' && prob >= SAME_TOPIC_THRESHOLD) {
            sameTopicConflicts.add(`${i}:${j}`);
          }
        }
      }
    }
    orderedTop = arrangeByModelLabels(scoredCandidates, sameTopicConflicts);
  }

  return {
    ...feed,
    items: orderedTop.concat(remainingPool)
  };
}

/**
 * Builds the Jev SystemOne payload for ranking merged Search candidates against the query.
 * @param {string} query User search query
 * @param {Array<object>} candidates Candidate search videos
 * @returns {object}
 */
export function buildSearchPayload(query, candidates) {
  const candidateDescriptions = candidates
    .map((item, idx) => `[${idx + 1}] Title: ${sanitizeText(item.title) || 'Untitled'} (Channel: ${sanitizeText(item.channelTitle) || 'Unknown'})`)
    .join('\n');

  const state = `Search Query:\n${sanitizeText(query, MAX_PROMPT_QUERY_LEN)}\n\nCandidate Videos:\n${candidateDescriptions}`;

  const questions = {};
  candidates.forEach((_, idx) => {
    questions[`search_${idx}`] = {
      type: 'score',
      instructions: renderInstruction(CURATOR_SEARCH_PROMPT_TEMPLATE, idx + 1),
      criteria: ['1', '2', '3', '4', '5']
    };
  });

  return {
    model: JEV_MODEL,
    state,
    questions
  };
}

/**
 * Curates and re-ranks merged Search items based on Jev relevance scores.
 * @param {object} feed Standardized FeedResponse { items, continuationToken }
 * @param {string} query User search query
 * @param {object} [env] Worker environment
 * @returns {Promise<object>} Curated FeedResponse (fails open to original on error)
 */
export async function curateSearch(feed, query, env) {
  if (!feed?.items || feed.items.length < 2 || !query || !String(query).trim()) {
    return feed;
  }

  const apiKey = resolveApiKey(env);
  if (!apiKey) {
    return feed;
  }

  const candidatePool = feed.items.slice(0, MAX_CURATION_ITEMS);
  const remainingPool = feed.items.slice(MAX_CURATION_ITEMS);

  const payload = buildSearchPayload(query, candidatePool);
  const response = await executeJevQuery(payload, apiKey);

  if (!response?.answers) {
    return feed;
  }

  const scoredCandidates = candidatePool.map((item, idx) => {
    const answer = response.answers[`search_${idx}`];
    let score = 0;
    let confidence = 1;

    if (answer && typeof answer.score === 'number') {
      score = answer.score;
      if (typeof answer.confidence === 'number') {
        confidence = answer.confidence;
      }
    }

    const effectiveScore = score * confidence;
    return { item, effectiveScore, originalIndex: idx };
  });

  scoredCandidates.sort((a, b) => {
    if (b.effectiveScore !== a.effectiveScore) {
      return b.effectiveScore - a.effectiveScore;
    }
    return a.originalIndex - b.originalIndex;
  });

  const reRankedItems = scoredCandidates.map(sc => sc.item).concat(remainingPool);

  return {
    ...feed,
    items: reRankedItems
  };
}
