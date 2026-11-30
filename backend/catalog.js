import { mockEmbedding, normalizeText, platformFor } from './pipeline.js';
import { TOPIC_GROUPS, categoriesOf, groupsOf } from './topics.js';

// A post saved before its site was supported was stored as "ウェブ"; look at its URL again.
export function platformOf(item) {
  return item.platform && item.platform !== 'ウェブ' ? item.platform : platformFor(item.hostname ?? '');
}

// Facebook shows a login page instead of many public posts; its title and text say nothing.
const LOGIN_WALL = /^(log in or sign up to view|see posts, photos and more on facebook\.?)$/i;
const meaningful = (text) => (typeof text === 'string' && !LOGIN_WALL.test(text.trim()) ? text : undefined);

export function searchCatalog(rows, { query, platforms, topics }) {
  const normalized = normalizeText(query);
  const vector = mockEmbedding(normalized);
  const terms = normalized.split(/\s+/u);
  const entries = rows.map((row) => ({
    ...row,
    platform: platformOf(row),
    title: meaningful(row.title),
    summary: meaningful(row.summary),
    processing_status: row.processing_status ?? 'pending',
    topic_groups: groupsOf(row),
  }));

  const results = entries
    // `topics` in the query are group names (the app shows groups, posts store detailed categories).
    .filter((item) => (!platforms.length || platforms.includes(item.platform))
      && (!topics.length || item.topic_groups.some((group) => topics.includes(group))))
    .map((item) => {
      const { embedding, ...post } = item;
      if (!normalized) return { post, score: 0 };
      const searchable = normalizeText([
        item.title, item.summary, item.video_summary, item.on_screen_text, item.transcript, item.scene,
        ...categoriesOf(item), ...item.topic_groups, item.platform, item.hostname, item.url,
      ].filter(Boolean).join(' '));
      const lexical = terms.filter((term) => searchable.includes(term)).length / terms.length;
      const similarity = vector.reduce((total, value, index) => total + value * (embedding?.[index] ?? 0), 0);
      return { post, score: lexical + (similarity >= 0.3 ? similarity : 0) };
    })
    .filter(({ score }) => !normalized || score > 0)
    .sort((a, b) => b.score - a.score || Date.parse(b.post.created_at) - Date.parse(a.post.created_at));

  const present = new Set(entries.flatMap((item) => item.topic_groups));
  return {
    posts: results.map(({ post }) => post),
    platforms: [...new Set(entries.map((item) => item.platform))].sort(),
    topics: TOPIC_GROUPS.map(([group]) => group).filter((group) => present.has(group)),
  };
}
