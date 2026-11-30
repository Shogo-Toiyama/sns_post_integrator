import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './app.js';
import { startPipeline } from './pipeline.js';
import { createDemoStore } from './store.js';
import { CATEGORIES } from './topics.js';
import { createEmbedder, VECTOR_DIMENSIONS } from './embedding.js';

async function startApp(t, options = {}) {
  const app = createApp({ store: createDemoStore(), ...options });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise((resolve) => app.close(resolve)));
  return `http://127.0.0.1:${app.address().port}`;
}

function save(base, url, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/api/save`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url }),
  });
}

test('saves HTTP links from any domain and handles simultaneous duplicates', async (t) => {
  const base = await startApp(t);
  const url = 'https://example.test/post?a=1#section';
  const responses = await Promise.all([save(base, url), save(base, url)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
  assert.deepEqual(await responses.find((response) => response.status === 200).json(), {
    saved: true, duplicate: true,
  });
  assert.equal((await save(base, 'http://another.example.test/post')).status, 201);

  const result = await fetch(`${base}/api/items`);
  const { items } = await result.json();
  assert.equal(items.length, 2);
  assert.equal(items[0].hostname, 'another.example.test');
  assert.equal(items[1].url, url);
});

test('validates links and restricts the Shortcut token to saving', async (t) => {
  const base = await startApp(t, { appToken: 'app-token', saveToken: 'shortcut-token' });
  const url = 'https://youtu.be/example';
  assert.equal((await save(base, url)).status, 401);
  assert.equal((await save(base, 'javascript:alert(1)', 'shortcut-token')).status, 400);
  assert.equal((await save(base, 'https://user:password@example.test', 'shortcut-token')).status, 400);
  assert.equal((await save(base, `https://example.test/${'a'.repeat(9000)}`, 'shortcut-token')).status, 413);
  assert.equal((await save(base, url, 'shortcut-token')).status, 201);
  for (const [token, status] of [['shortcut-token', 401], ['app-token', 200]]) {
    const response = await fetch(`${base}/api/items`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, status);
  }
});

test('persists the received URL, analyzes it in the background, and finds it by scene and filters', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'sns-posts-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'links.json');
  const store = createDemoStore({ file });
  const base = await startApp(t, { store, appToken: 'app-token', saveToken: 'shortcut-token' });
  const originalUrl = 'https://youtu.be/J---aiyznGQ?si=demo';
  const created = await save(base, originalUrl, 'shortcut-token');
  assert.equal(created.status, 201);
  assert.equal(JSON.parse(await readFile(file, 'utf8'))[0].processing_status, 'pending');

  const stop = startPipeline(store, 20);
  t.after(stop);
  const options = { headers: { Authorization: 'Bearer app-token' } };
  for (let attempt = 0; attempt < 100 && (await store.catalog())[0].processing_status !== 'ready'; attempt++) {
    await delay(20);
  }
  stop();

  const reopened = createDemoStore({ file });
  const [record] = await reopened.catalog();
  assert.equal(record.processing_status, 'ready');
  assert.equal(record.url, originalUrl);
  assert.deepEqual(record.topics, ['動物・ペット']);
  assert.equal(record.thumbnail, '/thumbnails/cat.jpg');
  assert.match(record.scene, /口に届かない/);
  assert.match(record.transcript, /びしょびしょ/);
  assert.equal(record.embedding.length, 12);
  assert.ok(Math.abs(Math.hypot(...record.embedding) - 1) < 0.0001);

  // Posts store detailed categories; the app filters by their groups.
  const query = new URLSearchParams({ q: 'ねこが水道でびしょ濡れ', platform: 'YouTube', topic: 'スポーツ・エンタメ' });
  const result = await (await fetch(`${base}/api/items?${query}`, options)).json();
  assert.deepEqual(result.platforms, ['YouTube']);
  assert.deepEqual(result.topics, ['スポーツ・エンタメ']);
  assert.equal(result.items[0].url, originalUrl);
  assert.deepEqual(result.items[0].topic_groups, ['スポーツ・エンタメ']);
  query.set('topic', '食');
  assert.deepEqual((await (await fetch(`${base}/api/items?${query}`, options)).json()).items, []);
});

test('combines multiple apps and topics with search and counts matching posts before pagination', async (t) => {
  const rows = [
    ['YouTube', ['動物・ペット'], '限定動画'],
    ['Instagram', ['旅行・観光地', 'グルメ・お店'], '限定配信'],
    ['Instagram', ['料理・レシピ'], '限定レシピ'],
    ['TikTok', ['動物・ペット'], '限定クリップ'],
    ['YouTube', ['旅行・観光地'], '通常の投稿'],
  ].map(([platform, topics, title], id) => ({
    id, platform, topics, title, created_at: '2026-01-01T00:00:00Z',
  }));
  const base = await startApp(t, { store: { catalog: async () => rows } });
  const query = new URLSearchParams([
    ['q', '限定'], ['platform', 'YouTube'], ['platform', 'Instagram'], ['topic', 'スポーツ・エンタメ'], ['topic', 'おでかけ・自然'],
  ]);

  const response = await fetch(`${base}/api/items?${query}`);
  const body = await response.json();
  assert.deepEqual(body.items.map(({ id }) => id), [0, 1]);
  // Groups with posts, in the app's order.
  assert.deepEqual(body.topics, ['食', 'おでかけ・自然', 'スポーツ・エンタメ']);

  query.set('offset', '30');
  assert.deepEqual((await (await fetch(`${base}/api/items?${query}`)).json()).items, []);
  query.set('count', '1');
  assert.deepEqual(await (await fetch(`${base}/api/items?${query}`)).json(), { total: 2 });
});

test('deletes a saved post with the app token only', async (t) => {
  const base = await startApp(t, { appToken: 'app-token', saveToken: 'shortcut-token' });
  assert.equal((await save(base, 'https://example.test/a', 'shortcut-token')).status, 201);
  const app = { headers: { Authorization: 'Bearer app-token' } };
  const [{ id }] = (await (await fetch(`${base}/api/items`, app)).json()).items;

  const remove = (token) => fetch(`${base}/api/items/${id}`, {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await remove()).status, 401);
  assert.equal((await remove('shortcut-token')).status, 401);
  assert.equal((await remove('app-token')).status, 200);
  assert.equal((await remove('app-token')).status, 404);
  assert.deepEqual((await (await fetch(`${base}/api/items`, app)).json()).items, []);
  assert.equal((await save(base, 'https://example.test/a', 'shortcut-token')).status, 201);
});

test('keeps shared text and lets only the worker token enrich posts and store thumbnails', async (t) => {
  const base = await startApp(t, { appToken: 'app-token', saveToken: 'shortcut-token', workerToken: 'worker-token' });
  const send = (path, token, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
  });
  const created = await send('/api/save', 'shortcut-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1', text: '  猫の動画 https://www.tiktok.com/@a/video/1  ' }),
  });
  assert.equal(created.status, 201);

  const app = (await (await send('/api/items', 'app-token')).json()).items;
  assert.equal(app[0].shared_text, '猫の動画 https://www.tiktok.com/@a/video/1');
  const { id } = app[0];

  assert.equal((await send('/api/worker/pending', 'app-token')).status, 401);
  assert.equal((await send('/api/worker/pending', 'shortcut-token')).status, 401);
  assert.equal((await send('/api/worker/pending')).status, 401);
  assert.equal((await send('/api/items', 'worker-token')).status, 401);
  assert.equal((await send(`/api/items/${id}`, 'worker-token', { method: 'DELETE' })).status, 401);

  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const upload = (token, type, body) => send(`/api/worker/items/${id}/thumbnail`, token, {
    method: 'PUT', headers: { 'Content-Type': type }, body,
  });
  assert.equal((await upload('app-token', 'image/png', png)).status, 401);
  assert.equal((await upload('worker-token', 'text/html', png)).status, 415);
  assert.equal((await upload('worker-token', 'image/png', Buffer.from('not an image'))).status, 400);
  assert.equal((await upload('worker-token', 'image/png', Buffer.alloc(700_001, 1))).status, 413);
  assert.equal((await upload('worker-token', 'image/png', png)).status, 200);

  const [{ thumbnail }] = (await (await send('/api/items', 'app-token')).json()).items;
  assert.match(thumbnail, /^\/api\/thumbs\/[a-f0-9]{32}$/);
  const image = await send(thumbnail); // <img> sends no token
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal((await send('/api/thumbs/' + '0'.repeat(32))).status, 404);

  const finish = (body) => send(`/api/worker/items/${id}`, 'worker-token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await finish({ title: '猫が水を飲む', summary: 'キャプション' })).status, 200);
  const [done] = (await (await send('/api/items', 'app-token')).json()).items;
  assert.equal(done.title, '猫が水を飲む');
  assert.equal(done.processing_status, 'ready');
  assert.equal((await send(`/api/worker/items/${'f'.repeat(64)}`, 'worker-token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);

  const analyze = (body, token = 'worker-token') => send(`/api/worker/items/${id}/analysis`, token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await analyze({ video_summary: 'x' }, 'app-token')).status, 401);
  assert.equal((await analyze({})).status, 400);
  assert.equal((await analyze({
    video_summary: 'SpaceXのスターシップが大気圏に突入する映像',
    on_screen_text: ["Don't panic", 'S42'],
    transcript: 'the starship '.repeat(2000), // longer than the usual 8 KB body limit
    topics: ['科学・宇宙', '存在しないカテゴリ', '科学・宇宙', '乗り物・メカ'],
  })).status, 200);
  const [analyzed] = (await (await send('/api/items', 'app-token')).json()).items;
  assert.deepEqual(analyzed.topics, ['科学・宇宙', '乗り物・メカ']);
  assert.deepEqual(analyzed.topic_groups, ['テック・科学']);
  assert.equal(analyzed.on_screen_text, "Don't panic S42");
  assert.ok(analyzed.analyzed_at);
  const found = await (await send(`/api/items?${new URLSearchParams({ q: 'スターシップ', topic: 'テック・科学' })}`, 'app-token')).json();
  assert.deepEqual(found.items.map((item) => item.id), [id]);
  assert.equal((await send(`/api/worker/items/${'f'.repeat(64)}/analysis`, 'worker-token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ video_summary: 'x' }),
  })).status, 404);

  assert.equal((await send(`/api/items/${id}`, 'app-token', { method: 'DELETE' })).status, 200);
  assert.equal((await send(thumbnail)).status, 404);
});

test('topic categories match the ones the video analyzer can choose', async () => {
  const file = new URL('../video-analyzer/prompts/categories.txt', import.meta.url);
  const listed = (await readFile(file, 'utf8')).split('\n').map((line) => line.trim()).filter(Boolean);
  assert.deepEqual([...listed].sort(), [...CATEGORIES].sort());
});

test('worker routes are off without a worker token and list only unfinished posts', async (t) => {
  const off = await startApp(t, { appToken: 'app-token', saveToken: 'shortcut-token' });
  assert.equal((await fetch(`${off}/api/worker/pending`, { headers: { Authorization: 'Bearer app-token' } })).status, 404);

  const store = createDemoStore();
  const base = await startApp(t, { store, appToken: 'app-token', saveToken: 'shortcut-token', workerToken: 'worker-token' });
  await save(base, 'https://www.tiktok.com/@a/video/1', 'shortcut-token');
  await save(base, 'https://www.tiktok.com/@a/video/2', 'shortcut-token');
  await save(base, 'https://www.tiktok.com/@a/video/3', 'shortcut-token');
  const headers = { Authorization: 'Bearer worker-token' };
  assert.deepEqual((await (await fetch(`${base}/api/worker/pending`, { headers })).json()).items, []);

  const [first, second, third] = await store.catalog();
  await store.update(first.id, { processing_status: 'unavailable' });
  await store.update(second.id, { processing_status: 'ready', title: 't', thumbnail: '/api/thumbs/' + 'a'.repeat(32) });
  const { items } = await (await fetch(`${base}/api/worker/pending`, { headers })).json();
  assert.deepEqual(items.map((item) => item.id), [first.id]);
  assert.deepEqual([items[0].has_title, items[0].has_thumbnail, items[0].thumbnail_url], [false, false, undefined]);

  // A thumbnail still hosted elsewhere is copied while its signed URL is fresh; an avatar is not.
  const signed = 'https://scontent.cdninstagram.com/v/t51.82787-15/p.jpg?sig=1';
  const avatar = 'https://scontent.cdninstagram.com/v/t51.82787-19/a.jpg?sig=1';
  await store.update(second.id, { thumbnail: signed });
  await store.update(third.id, { processing_status: 'ready', title: 'x', thumbnail: avatar });
  await store.update(first.id, { enriched_at: 'now' });
  const copied = (await (await fetch(`${base}/api/worker/pending`, { headers })).json()).items;
  assert.deepEqual(copied.map((item) => [item.id, item.has_thumbnail, item.thumbnail_url]).sort(),
    [[second.id, false, signed], [third.id, false, undefined]].sort());
  await store.update(second.id, { enriched_at: 'now' });
  await store.update(third.id, { enriched_at: 'now' });
  assert.deepEqual((await (await fetch(`${base}/api/worker/pending`, { headers })).json()).items, []);
});

test('lists posts that still need video analysis and records the outcome', async (t) => {
  const store = createDemoStore();
  const base = await startApp(t, { store, appToken: 'app-token', saveToken: 'shortcut-token', workerToken: 'worker-token' });
  await save(base, 'https://www.tiktok.com/@a/video/1', 'shortcut-token');
  await save(base, 'https://www.threads.com/@a/post/2', 'shortcut-token');
  await save(base, 'https://example.test/article', 'shortcut-token');
  await save(base, 'https://www.tiktok.com/@a/video/4', 'shortcut-token');
  const [fourth, , threads, tiktok] = await store.catalog();
  await store.update(tiktok.id, { processing_status: 'ready', title: 't', thumbnail: '/api/thumbs/' + 'a'.repeat(32) });
  await store.update(threads.id, {
    processing_status: 'ready',
    thumbnail: 'https://x.cdninstagram.com/v/t51.82787-15/cover.jpg',
    media: [{ type: 'image', url: 'https://x.cdninstagram.com/a.jpg' }, { type: 'video', url: 'https://x.cdninstagram.com/b.mp4' }],
  });
  const headers = { Authorization: 'Bearer worker-token' };
  const pending = async () => (await (await fetch(`${base}/api/worker/analysis-pending`, { headers })).json()).items;
  assert.equal((await fetch(`${base}/api/worker/analysis-pending`, { headers: { Authorization: 'Bearer app-token' } })).status, 401);

  // Not offered: a post whose page is still being read, a site without videos, and a post whose
  // thumbnail the worker has not copied yet (a video frame is only a fallback).
  assert.deepEqual((await pending()).map((item) => item.id), [tiktok.id]);
  await store.update(threads.id, { enriched_at: 'now' }); // the copy failed for good
  assert.deepEqual((await pending()).map((item) => [item.id, item.has_thumbnail, item.videos]), [
    [threads.id, false, ['https://x.cdninstagram.com/b.mp4']],
    [tiktok.id, true, []],
  ]);
  assert.equal(fourth.processing_status, 'pending');

  const mark = (id, body) => fetch(`${base}/api/worker/items/${id}/analysis`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await mark(threads.id, { status: 'no_video' })).status, 200);
  assert.equal((await mark(tiktok.id, { video_summary: '猫が跳ねる', topics: ['動物・ペット'] })).status, 200);
  assert.deepEqual(await pending(), []);
  const saved = Object.fromEntries((await store.catalog()).map((item) => [item.id, item.analysis_status]));
  assert.equal(saved[threads.id], 'no_video');
  assert.equal(saved[tiktok.id], 'done');
});

test('posts saved before their site was supported get its name from the URL', async (t) => {
  const rows = [
    { id: 1, platform: 'ウェブ', hostname: 'truthsocial.com', url: 'https://truthsocial.com/@a/1', created_at: '2026-01-01T00:00:00Z' },
    { id: 2, platform: 'ウェブ', hostname: 'example.test', url: 'https://example.test/a', created_at: '2026-01-02T00:00:00Z' },
  ];
  const base = await startApp(t, { store: { catalog: async () => rows } });
  const body = await (await fetch(`${base}/api/items`)).json();
  assert.deepEqual(body.items.map((item) => [item.id, item.platform]), [[2, 'ウェブ'], [1, 'Truth Social']]);
  assert.deepEqual(body.platforms, ['Truth Social', 'ウェブ']);
});

// Stands in for Gemini Embedding 2: a 3-number "meaning" from the words in the text.
function fakeEmbedder() {
  const meaning = (text) => {
    const v = [/宇宙|ロケット|スターシップ|rocket/i.test(text) ? 1 : 0, /猫|ねこ|cat/i.test(text) ? 1 : 0, 0.1];
    const length = Math.hypot(...v);
    return v.map((x) => x / length);
  };
  const calls = { query: [], document: [] };
  return {
    calls,
    async query(words) { calls.query.push(words); return meaning(words); },
    async document(title, text) { calls.document.push(`${title}|${text}`); return meaning(`${title} ${text}`); },
  };
}

test('makes one search vector from everything known about a post and ranks by keywords and meaning', async (t) => {
  const store = createDemoStore();
  const embedder = fakeEmbedder();
  const base = await startApp(t, { store, appToken: 'app-token', saveToken: 'shortcut-token', workerToken: 'worker-token', embedder });
  const worker = { Authorization: 'Bearer worker-token', 'Content-Type': 'application/json' };
  const app = { Authorization: 'Bearer app-token' };
  await save(base, 'https://x.com/a/status/1', 'shortcut-token');
  await save(base, 'https://www.tiktok.com/@a/video/2', 'shortcut-token');
  await save(base, 'https://www.youtube.com/watch?v=3', 'shortcut-token');
  const [youtube, tiktok, x] = await store.catalog();
  await store.update(x.id, { processing_status: 'ready', title: '打ち上げの瞬間' });
  await store.update(tiktok.id, { processing_status: 'ready', title: 'うちの猫', video_summary: '白い猫が蛇口の水を飲もうとして、頭がびしょ濡れになる動画。', topics: ['動物・ペット'] });
  await store.update(youtube.id, { processing_status: 'ready', title: 'Vlog' });

  // The analysis result triggers the vector right away; it includes the title, summary and transcript.
  await fetch(`${base}/api/worker/items/${x.id}/analysis`, {
    method: 'POST', headers: worker,
    body: JSON.stringify({ video_summary: 'SpaceXのスターシップが大気圏に突入する', transcript: 'the starship', topics: ['科学・宇宙'] }),
  });
  assert.match(embedder.calls.document.at(-1), /^打ち上げの瞬間\|SpaceXのスターシップ.*トピック：テック・科学、科学・宇宙\n話している内容：the starship$/s);

  // The worker's batch call fills in the rest, and only once.
  const vectors = async () => (await fetch(`${base}/api/worker/vectors`, { method: 'POST', headers: worker })).json();
  // The YouTube post has only a short title: too little for a useful vector, so keywords only.
  assert.deepEqual(await vectors(), { updated: 1, remaining: 0 });
  assert.deepEqual(await vectors(), { updated: 0, remaining: 0 });
  const listed = (await (await fetch(`${base}/api/items`, { headers: app })).json()).items;
  assert.ok(listed.every((item) => item.vector === undefined && item.vector_hash === undefined)); // never sent to the app

  const search = async (params) => (await (await fetch(`${base}/api/items?${new URLSearchParams({ ...params, explain: '1' })}`, { headers: app })).json()).items;
  // Meaning: "ロケット" is not written anywhere, but the vector finds the Starship video.
  assert.deepEqual((await search({ q: 'ロケット' })).map((item) => item.id), [x.id]);
  // Keywords: an exact word in the title.
  assert.deepEqual((await search({ q: 'Vlog' })).map((item) => item.id), [youtube.id]);
  // Both: the cat post first by meaning and its title.
  const cat = await search({ q: '猫 うちの' });
  assert.equal(cat[0].id, tiktok.id);
  assert.ok(cat[0].ranking.keyword > 0 && cat[0].ranking.vector > 0.9);
  // Filters first: only the posts that pass them are searched.
  assert.deepEqual(await search({ q: 'ロケット', platform: 'TikTok' }), []);
});

test('search falls back to keywords when the query vector cannot be made', async (t) => {
  const rows = [{ id: 1, title: 'スターシップ', created_at: '2026-01-01T00:00:00Z' }];
  const embedder = { query: async () => { throw new Error('quota'); }, document: async () => [1, 0, 0] };
  const base = await startApp(t, { store: { catalog: async () => rows }, embedder });
  const { items } = await (await fetch(`${base}/api/items?q=スターシップ`)).json();
  assert.deepEqual(items.map((item) => item.id), [1]);
});

test('the embedder asks Vertex AI with the task prefixes and remembers recent search words', async () => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body), auth: options.headers.Authorization });
    return new Response(JSON.stringify({ embedding: { values: new Array(VECTOR_DIMENSIONS).fill(0.01) } }));
  };
  const auth = { getProjectId: async () => 'p', getAccessToken: async () => 'token' };
  const embedder = createEmbedder({ fetchImpl, auth });
  await embedder.query('スターシップ');
  await embedder.query('スターシップ');
  await embedder.document('', '本文');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].url, 'https://aiplatform.us.rep.googleapis.com/v1/projects/p/locations/us/publishers/google/models/gemini-embedding-2:embedContent');
  assert.equal(sent[0].auth, 'Bearer token');
  assert.deepEqual(sent.map(({ body }) => body.content.parts[0].text), ['task: search result | query: スターシップ', 'title: none | text: 本文']);
  assert.equal(sent[0].body.outputDimensionality, VECTOR_DIMENSIONS);
});
