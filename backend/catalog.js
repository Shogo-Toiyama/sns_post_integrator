import { mockEmbedding, normalizeText, platformFor } from './pipeline.js';

export function searchCatalog(rows, { query, platforms, topics }) {
  const normalized = normalizeText(query);
  const vector = mockEmbedding(normalized);
  const terms = normalized.split(/\s+/u);
  const entries = rows.map((row) => ({
    ...row,
    platform: row.platform ?? platformFor(row.hostname),
    processing_status: row.processing_status ?? 'pending',
  }));

  const results = entries
    .filter((item) => (!platforms.length || platforms.includes(item.platform)) && (!topics.length || topics.includes(item.topic)))
    .map((item) => {
      const { embedding, ...post } = item;
      if (!normalized) return { post, score: 0 };
      const searchable = normalizeText([
        item.title, item.summary, item.transcript, item.scene, item.topic, item.platform, item.hostname, item.url,
      ].filter(Boolean).join(' '));
      const lexical = terms.filter((term) => searchable.includes(term)).length / terms.length;
      const similarity = vector.reduce((total, value, index) => total + value * (embedding?.[index] ?? 0), 0);
      return { post, score: lexical + (similarity >= 0.3 ? similarity : 0) };
    })
    .filter(({ score }) => !normalized || score > 0)
    .sort((a, b) => b.score - a.score || Date.parse(b.post.created_at) - Date.parse(a.post.created_at));

  return {
    posts: results.map(({ post }) => post),
    platforms: [...new Set(entries.map((item) => item.platform))].sort(),
    topics: [...new Set(entries.map((item) => item.topic).filter(Boolean))].sort(),
  };
}
