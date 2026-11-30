import { createServer } from 'node:http';
import { fetchPostMetadata, MetadataTemporaryError, titleFromSharedText } from './metadata.js';

export function createMetadataWorker({ store, fetchMetadata = fetchPostMetadata, maxAttempts = 4, youtubeApiKey }) {
  return createServer(async (request, response) => {
    function end(status) {
      response.writeHead(status);
      response.end();
    }
    if (request.method !== 'POST' || request.url !== '/internal/metadata') return end(404);

    try {
      let body = '';
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        body += chunk;
        if (body.length > 1024) return end(400);
      }
      let id;
      try {
        id = JSON.parse(body)?.id;
      } catch {
        return end(400);
      }
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return end(400);

      const { disposition, post, lease } = await store.claim(id);
      if (disposition === 'done') return end(204);
      if (disposition === 'busy') return end(503);

      let result;
      try {
        const metadata = await fetchMetadata(post, { youtubeApiKey });
        const shared = titleFromSharedText(post.shared_text);
        if (!metadata.title && shared) metadata.title = shared;
        result = {
          ...metadata,
          processing_status: Object.keys(metadata).length ? 'ready' : 'unavailable',
          processed_at: new Date().toISOString(),
        };
      } catch (error) {
        const attempt = Number(request.headers['x-cloudtasks-taskretrycount'] ?? 0) + 1;
        if (error instanceof MetadataTemporaryError && attempt < maxAttempts) {
          await store.complete(id, lease, {});
          return end(503);
        }
        console.error('Metadata error:', id, error.name);
        result = { processing_status: 'failed', processed_at: new Date().toISOString() };
      }
      return end(await store.complete(id, lease, result) ? 204 : 503);
    } catch (error) {
      console.error('Metadata worker:', error.code ?? error.name);
      return end(503);
    }
  });
}
