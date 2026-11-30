import { mockEmbedding, normalizeText, platformFor } from './pipeline.js';
import { TOPIC_GROUPS, categoriesOf, groupsOf } from './topics.js';

// A post saved before its site was supported was stored as "ウェブ"; look at its URL again.
export function platformOf(item) {
  return item.platform && item.platform !== 'ウェブ' ? item.platform : platformFor(item.hostname ?? '');
}

// Facebook shows a login page instead of many public posts; its title and text say nothing.
const LOGIN_WALL = /^(log in or sign up to view|see posts, photos and more on facebook\.?)$/i;
const meaningful = (text) => (typeof text === 'string' && !LOGIN_WALL.test(text.trim()) ? text : undefined);

// ---- ranking ----
// Keyword matches and meaning (vector) matches are ranked separately, then merged with
// reciprocal rank fusion: each list adds 1 / (RRF_K + rank). It needs no common scale between them.
const RRF_K = 60;
// Gemini Embedding 2 similarities: below the floor a post is unrelated; within RELATIVE of the best
// match it is still a good answer for this query.
export const VECTOR_FLOOR = 0.45;
export const VECTOR_RELATIVE = 0.12;
const MOCK_FLOOR = 0.3; // the demo's tiny concept vectors
// Where a word is found matters: the title and summary describe the post; a transcript mentions much.
const FIELD_WEIGHTS = [
  ['title', 3], ['groups', 2.5], ['categories', 2.5], ['video_summary', 2], ['summary', 1.5],
  ['on_screen_text', 1.5], ['shared_text', 1.5], ['scene', 1.5], ['transcript', 1], ['site', 0.5],
];

function bigrams(text) {
  const grams = new Set();
  for (let index = 0; index < text.length - 1; index++) grams.add(text.slice(index, index + 2));
  return grams;
}

/** Each space-separated word scores by the best field it appears in; a long word that is not found
 * as a whole (a sentence typed as one word) scores by how many of its 2-character pieces appear. */
function keywordScore(fields, terms) {
  let total = 0;
  for (const term of terms) {
    let best = 0;
    for (const [name, weight] of FIELD_WEIGHTS) {
      const text = fields[name];
      if (!text) continue;
      if (text.includes(term)) best = Math.max(best, weight);
      else if (term.length >= 4) {
        const pieces = bigrams(term);
        const found = [...pieces].filter((piece) => text.includes(piece)).length / pieces.size;
        if (found >= 0.6) best = Math.max(best, weight * found * 0.5);
      }
    }
    total += best;
  }
  return total / terms.length;
}

const dot = (a, b) => (Array.isArray(b) ? a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0) : 0);

/**
 * Filters (apps, topic groups) are applied first; the search only ranks the posts that pass them.
 * @param queryVector the query's Gemini embedding; without it (demo, or the API failed) the demo's
 *   concept vectors are used, so keyword search keeps working.
 * @param explain add each post's scores (for tuning the ranking).
 */
export function searchCatalog(rows, { query, platforms, topics, queryVector = null, explain = false }) {
  const normalized = normalizeText(query).trim();
  const terms = normalized.split(/\s+/u).filter(Boolean);
  const mockVector = queryVector ? null : mockEmbedding(normalized);
  const entries = rows.map((row) => ({
    ...row,
    platform: platformOf(row),
    title: meaningful(row.title),
    summary: meaningful(row.summary),
    processing_status: row.processing_status ?? 'pending',
    topic_groups: groupsOf(row),
  }));

  const candidates = entries
    // `topics` in the query are group names (the app shows groups, posts store detailed categories).
    .filter((item) => (!platforms.length || platforms.includes(item.platform))
      && (!topics.length || item.topic_groups.some((group) => topics.includes(group))))
    .map((item) => {
      const { embedding, vector, vector_hash, ...post } = item;
      if (!normalized) return { post, keyword: 0, vector: 0 };
      const fields = Object.fromEntries(Object.entries({
        title: item.title, groups: item.topic_groups.join(' '), categories: categoriesOf(item).join(' '),
        video_summary: item.video_summary, summary: item.summary, on_screen_text: item.on_screen_text,
        shared_text: item.shared_text, scene: item.scene, transcript: item.transcript,
        site: [item.platform, item.hostname, item.url].filter(Boolean).join(' '),
      }).map(([name, text]) => [name, typeof text === 'string' && text ? normalizeText(text) : '']));
      const similarity = queryVector ? dot(queryVector, vector) : dot(mockVector, embedding);
      return { post, keyword: keywordScore(fields, terms), vector: similarity };
    });

  const newest = (a, b) => Date.parse(b.post.created_at) - Date.parse(a.post.created_at);
  let results;
  if (!normalized) {
    results = candidates.sort(newest);
  } else {
    const best = Math.max(0, ...candidates.map(({ vector }) => vector));
    const cutoff = queryVector ? Math.max(VECTOR_FLOOR, best - VECTOR_RELATIVE) : MOCK_FLOOR;
    const byKeyword = candidates.filter(({ keyword }) => keyword > 0).sort((a, b) => b.keyword - a.keyword || newest(a, b));
    const byVector = candidates.filter(({ vector }) => vector >= cutoff).sort((a, b) => b.vector - a.vector || newest(a, b));
    for (const list of [byKeyword, byVector]) {
      for (const [rank, entry] of list.entries()) entry.score = (entry.score ?? 0) + 1 / (RRF_K + rank + 1);
    }
    results = candidates.filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || newest(a, b));
  }

  const present = new Set(entries.flatMap((item) => item.topic_groups));
  return {
    posts: results.map(({ post, keyword, vector, score }) => (explain
      ? { ...post, ranking: { score: Number((score ?? 0).toFixed(5)), keyword: Number(keyword.toFixed(3)), vector: Number(vector.toFixed(3)) } }
      : post)),
    platforms: [...new Set(entries.map((item) => item.platform))].sort(),
    topics: TOPIC_GROUPS.map(([group]) => group).filter((group) => present.has(group)),
  };
}
