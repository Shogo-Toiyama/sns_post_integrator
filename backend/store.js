import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createDemoStore({ file, fixtures = [] } = {}) {
  const fixtureIds = new Set(fixtures.map((item) => item.id));
  let records = fixtures;
  let tail = Promise.resolve();
  let loaded;
  const images = new Map(); // demo only: thumbnails are not kept across restarts

  function load() {
    loaded ??= file
      ? readFile(file, 'utf8').then((data) => {
          records = [...JSON.parse(data), ...fixtures];
        }, (error) => {
          if (error.code !== 'ENOENT') throw error;
        })
      : Promise.resolve();
    return loaded;
  }

  function mutate(change) {
    const operation = tail.then(async () => {
      await load();
      const updated = change(records);
      if (!updated) return false;
      if (file) {
        await mkdir(dirname(file), { recursive: true });
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          const saved = updated.filter((item) => !fixtureIds.has(item.id));
          await writeFile(temporary, JSON.stringify(saved, null, 2), { mode: 0o600 });
          await rename(temporary, file);
        } catch (error) {
          await rm(temporary, { force: true });
          throw error;
        }
      }
      records = updated;
      return true;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  return {
    save(link) {
      return mutate((previous) => {
        if (previous.some((item) => item.url === link.url)) return null;
        return [{
          ...link,
          id: randomUUID(),
          created_at: new Date().toISOString(),
          processing_status: 'pending',
        }, ...previous];
      });
    },
    remove(id) {
      return mutate((previous) => {
        const target = previous.find((item) => item.id === id);
        if (!target) return null;
        images.delete(target.thumb_key);
        return previous.filter((item) => item.id !== id);
      });
    },
    update(id, fields) {
      return mutate((previous) => {
        const index = previous.findIndex((item) => item.id === id);
        return index < 0 ? null : previous.with(index, { ...previous[index], ...fields });
      });
    },
    async putThumbnail(id, { type, data }) {
      const key = randomBytes(16).toString('hex');
      const stored = await mutate((previous) => {
        const index = previous.findIndex((item) => item.id === id);
        if (index < 0) return null;
        images.delete(previous[index].thumb_key);
        return previous.with(index, { ...previous[index], thumbnail: `/api/thumbs/${key}`, thumb_key: key });
      });
      if (!stored) return null;
      images.set(key, { type, data });
      return key;
    },
    async thumbnail(key) {
      return images.get(key) ?? null;
    },
    async catalog() {
      await load();
      return records;
    },
    async pending() {
      await load();
      return records.filter((item) => item.processing_status === 'pending').reverse().slice(0, 10);
    },
    finish(id, analysis) {
      return mutate((previous) => {
        const index = previous.findIndex((item) => item.id === id && item.processing_status === 'pending');
        if (index < 0) return null;
        return previous.with(index, { ...previous[index], ...analysis });
      });
    },
  };
}

export function createSupabaseStore({ url, secretKey }) {
  const tableUrl = new URL('/rest/v1/saved_links', url);
  const headers = { apikey: secretKey };
  if (secretKey.startsWith('eyJ')) headers.Authorization = `Bearer ${secretKey}`;

  async function query(params, options = {}) {
    const endpoint = new URL(tableUrl);
    endpoint.search = new URLSearchParams(params);
    const response = await fetch(endpoint, {
      ...options,
      headers: { ...headers, ...options.headers },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Supabase returned HTTP ${response.status}`);
    }
    return response.json();
  }

  return {
    async save(link) {
      const rows = await query({ on_conflict: 'url', select: 'id' }, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'resolution=ignore-duplicates,return=representation',
        },
        body: JSON.stringify(link),
      });
      return rows.length > 0;
    },
    async remove(id) {
      const rows = await query({ id: `eq.${id}`, select: 'id' }, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      });
      return rows.length > 0;
    },
    async catalog() {
      // This MVP ranks a small catalog in Node so both storage backends use the same mock search.
      const items = [];
      const limit = 200;
      let after;
      for (;;) {
        const page = await query({
          select: 'id,url,hostname,platform,created_at,processing_status,title,summary,transcript,scene,topic,thumbnail,embedding,processed_at',
          order: 'id.asc',
          limit,
          ...(after ? { id: `gt.${after}` } : {}),
        });
        items.push(...page);
        if (page.length < limit) break;
        after = page.at(-1).id;
      }
      return items.map((item) => ({
        ...item,
        embedding: typeof item.embedding === 'string' ? JSON.parse(item.embedding) : item.embedding,
      }));
    },
    pending() {
      return query({
        select: 'id,url',
        processing_status: 'eq.pending',
        order: 'created_at.asc,id.asc',
        limit: 10,
      });
    },
    async finish(id, analysis) {
      const { embedding, ...fields } = analysis;
      const rows = await query({ id: `eq.${id}`, processing_status: 'eq.pending', select: 'id' }, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({
          ...fields,
          ...(embedding ? { embedding: JSON.stringify(embedding) } : {}),
        }),
      });
      return rows.length > 0;
    },
  };
}
