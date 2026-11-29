import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { searchCatalog } from './catalog.js';
import { platformFor } from './pipeline.js';

const buildDirectory = new URL('../frontend/dist/', import.meta.url);
const contentTypes = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  jpg: 'image/jpeg',
};

const PAGE_SIZE = 30;
const MAX_BODY_BYTES = 8192;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function serveFrontend(path, request, response) {
  const entry = path === '/';
  const asset = /^(?:\/assets\/[\w.-]+\.(js|css)|\/thumbnails\/[a-z]+\.(jpg))$/.exec(path);
  if ((!entry && !asset) || !['GET', 'HEAD'].includes(request.method)) return false;

  let body;
  try {
    body = await readFile(new URL(entry ? 'index.html' : path.slice(1), buildDirectory));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (entry) throw new RequestError(503, '画面を表示するには npm run build を実行してください。');
    return false;
  }
  const extension = entry ? 'html' : asset[1] ?? asset[2];
  response.writeHead(200, { 'Content-Type': contentTypes[extension] });
  response.end(request.method === 'HEAD' ? undefined : body);
  return true;
}

async function readLink(request) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new RequestError(415, 'Content-Type に application/json を指定してください。');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, 'リクエストが大きすぎます。');
    }
    chunks.push(chunk);
  }

  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'JSONの形式を確認してください。');
  }

  const input = typeof data?.url === 'string' ? data.url.trim() : '';
  const url = /^https?:\/\/[^/\s]/i.test(input) && !/[\s\u0000-\u001f\u007f\\]/u.test(input)
    ? URL.parse(input) : null;
  if (!url || url.username || url.password || Buffer.byteLength(url.href) > 2048) {
    throw new RequestError(400, '有効な http:// または https:// のリンクを入力してください。');
  }

  return { url: url.href, hostname: url.hostname, platform: platformFor(url.hostname) };
}

export function createApp({ store, appToken, saveToken, enqueueMetadata, mock = true }) {
  const openAccess = appToken === undefined && saveToken === undefined;
  if (!openAccess && (!appToken || !saveToken || /\s/.test(appToken + saveToken) || appToken === saveToken)) {
    throw new Error('APP_TOKEN と SAVE_TOKEN には、空白を含まない異なる値が必要です。');
  }
  const appHash = openAccess ? null : hash(appToken);
  const saveHash = openAccess ? null : hash(saveToken);

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');

    try {
      const target = new URL(request.url, 'http://localhost');
      if (await serveFrontend(target.pathname, request, response)) return;

      const listing = target.pathname === '/api/items';
      const saving = target.pathname === '/api/save';
      const removedId = /^\/api\/items\/([\w-]{1,64})$/.exec(target.pathname)?.[1];
      if (!listing && !saving && !removedId) throw new RequestError(404, 'ページが見つかりません。');
      const method = listing ? 'GET' : saving ? 'POST' : 'DELETE';
      if (request.method !== method) {
        response.setHeader('Allow', method);
        throw new RequestError(405, 'このメソッドは使えません。');
      }

      if (!openAccess) {
        const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? '';
        const tokenHash = hash(token);
        // The Shortcut token may only save; browsing and deleting need the app token.
        if (!timingSafeEqual(tokenHash, appHash) && !(saving && timingSafeEqual(tokenHash, saveHash))) {
          response.setHeader('WWW-Authenticate', 'Bearer');
          throw new RequestError(401, 'アプリ用のアクセストークンを確認してください。');
        }
      }

      if (saving) {
        const link = await readLink(request);
        const created = await store.save(link);
        if (enqueueMetadata) await enqueueMetadata(link);
        json(response, created ? 201 : 200, { saved: true, duplicate: !created });
        return;
      }

      if (removedId) {
        if (!(await store.remove(removedId))) throw new RequestError(404, '投稿が見つかりません。');
        json(response, 200, { deleted: true });
        return;
      }

      const offset = Number(target.searchParams.get('offset') ?? '0');
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new RequestError(400, 'offset は0以上の整数を指定してください。');
      }
      const query = target.searchParams.get('q')?.trim() ?? '';
      if (query.length > 200) throw new RequestError(400, '検索語は200文字まで入力できます。');
      const { posts, platforms, topics } = searchCatalog(await store.catalog(), {
        query,
        platform: target.searchParams.get('platform'),
        topic: target.searchParams.get('topic'),
      });
      json(response, 200, {
        items: posts.slice(offset, offset + PAGE_SIZE),
        nextOffset: posts.length - offset > PAGE_SIZE ? offset + PAGE_SIZE : null,
        platforms,
        topics,
        mock,
      });
    } catch (error) {
      if (error instanceof RequestError) {
        json(response, error.status, { error: error.message });
        return;
      }
      console.error('Request failed:', error.message);
      json(response, 503, { error: 'サーバーに接続できませんでした。時間をおいてもう一度お試しください。' });
    }
  });
}
