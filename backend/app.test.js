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
  assert.equal(record.topic, '動物');
  assert.equal(record.thumbnail, '/thumbnails/cat.jpg');
  assert.match(record.scene, /口に届かない/);
  assert.match(record.transcript, /びしょびしょ/);
  assert.equal(record.embedding.length, 12);
  assert.ok(Math.abs(Math.hypot(...record.embedding) - 1) < 0.0001);

  const query = new URLSearchParams({ q: 'ねこが水道でびしょ濡れ', platform: 'YouTube', topic: '動物' });
  const result = await (await fetch(`${base}/api/items?${query}`, options)).json();
  assert.deepEqual(result.platforms, ['YouTube']);
  assert.deepEqual(result.topics, ['動物']);
  assert.equal(result.items[0].url, originalUrl);
  query.set('topic', '料理');
  assert.deepEqual((await (await fetch(`${base}/api/items?${query}`, options)).json()).items, []);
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
