import { createHash } from 'node:crypto';
import { groupsOf, categoriesOf } from './topics.js';

// Search vectors from Gemini Embedding 2 on Vertex AI. Cloud Run's service account signs the calls
// (roles/aiplatform.user), so there is no API key to manage.
export const VECTOR_DIMENSIONS = 768; // small enough to read every post on each search
const MODEL = 'gemini-embedding-2';
const LOCATION = 'us';

export function createEmbedder({ model = MODEL, location = LOCATION, fetchImpl = fetch, auth: givenAuth } = {}) {
  let auth = givenAuth;
  const cache = new Map(); // recent search words -> vector (people repeat searches)

  async function embed(text) {
    if (!auth) {
      const { GoogleAuth } = await import('google-auth-library');
      auth = new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/cloud-platform' });
    }
    const [project, token] = await Promise.all([auth.getProjectId(), auth.getAccessToken()]);
    const url = `https://aiplatform.${location}.rep.googleapis.com/v1/projects/${project}/locations/${location}`
      + `/publishers/google/models/${model}:embedContent`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: { parts: [{ text }] }, outputDimensionality: VECTOR_DIMENSIONS }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    const values = data?.embedding?.values;
    if (!response.ok || !Array.isArray(values) || values.length !== VECTOR_DIMENSIONS) {
      throw new Error(`embedding failed: ${response.status} ${data?.error?.message ?? ''}`.trim());
    }
    return values;
  }

  return {
    // Gemini Embedding 2 takes the task as a prefix instead of a task_type field.
    async query(words) {
      if (cache.has(words)) return cache.get(words);
      const vector = await embed(`task: search result | query: ${words}`);
      cache.set(words, vector);
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return vector;
    },
    document(title, text) {
      return embed(`title: ${title || 'none'} | text: ${text}`);
    },
  };
}

// Facebook shows a login page instead of many public posts; its title and text say nothing.
const LOGIN_WALL = /^(log in or sign up to view|see posts, photos and more on facebook\.?)$/i;
export const meaningful = (text) => (typeof text === 'string' && !LOGIN_WALL.test(text.trim()) ? text : undefined);
// A vector made from a few words ("mako on Threads") is close to every query, so such a post is
// found by keywords only.
const MIN_VECTOR_TEXT = 40;

const withoutUrls = (text) => (typeof text === 'string' ? text.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim() : '');
const MAX_TEXT = 8000; // the model reads up to 8,192 tokens; the transcript is cut first

/** Everything known about a post, as one text for one vector: its own words (title, caption, shared
 * text), what the analyzer saw (summary, on-screen text, topics) and what was said (Whisper). */
export function vectorText(post) {
  const topics = [...groupsOf(post), ...categoriesOf(post)];
  const title = meaningful(post.title)?.trim() ?? '';
  const described = [
    post.video_summary,
    meaningful(post.summary),
    withoutUrls(post.shared_text),
    post.on_screen_text && `画面の文字：${post.on_screen_text}`,
    topics.length && `トピック：${topics.join('、')}`,
  ].filter(Boolean).join('\n');
  const transcript = typeof post.transcript === 'string' ? post.transcript.trim() : '';
  const text = [described, transcript && `話している内容：${transcript}`].filter(Boolean).join('\n').slice(0, MAX_TEXT);
  const hash = createHash('sha256').update(JSON.stringify([title, text])).digest('hex').slice(0, 16);
  return { title, text, hash };
}

/** Whether the post has enough text for a useful vector. */
export function vectorWorthy(post) {
  const { title, text } = vectorText(post);
  return title.length + text.length >= MIN_VECTOR_TEXT;
}

/** Whether the post's vector is missing or was made from different text. */
export function needsVector(post) {
  return vectorWorthy(post) && post.vector_hash !== vectorText(post).hash;
}

/** The stored vector, if it still matches the post's text. */
export function currentVector(post) {
  return Array.isArray(post.vector) && vectorWorthy(post) && post.vector_hash === vectorText(post).hash ? post.vector : null;
}

/** Fields to store on the post. */
export async function buildVector(embedder, post) {
  const { title, text, hash } = vectorText(post);
  return { vector: await embedder.document(title, text || title), vector_hash: hash };
}
