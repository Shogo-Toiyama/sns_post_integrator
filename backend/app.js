import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { platformOf, searchCatalog } from './catalog.js';
import { isAvatarUrl } from './metadata.js';
import { platformFor } from './pipeline.js';
import { CATEGORIES } from './topics.js';
import { buildVector, needsVector } from './embedding.js';

const buildDirectory = new URL('../frontend/dist/', import.meta.url);
const contentTypes = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  jpg: 'image/jpeg',
  svg: 'image/svg+xml',
};

const PAGE_SIZE = 30;
const MAX_BODY_BYTES = 8192;
const MAX_ANALYSIS_BYTES = 128 * 1024; // transcripts can be long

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
  const asset = /^(?:\/assets\/[\w.-]+\.(js|css|svg)|\/thumbnails\/[a-z]+\.(jpg))$/.exec(path);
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

async function readBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new RequestError(413, 'リクエストが大きすぎます。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request, limit = MAX_BODY_BYTES) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new RequestError(415, 'Content-Type に application/json を指定してください。');
  }
  try {
    return JSON.parse((await readBody(request, limit)).toString('utf8'));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'JSONの形式を確認してください。');
  }
}

function cleaned(value, size) {
  return typeof value === 'string' ? value.trim().slice(0, size) || undefined : undefined;
}

// Sites whose posts may hold a video for the analyzer.
const VIDEO_PLATFORMS = new Set(['YouTube', 'TikTok', 'Instagram', 'X', 'Facebook', 'Threads', 'LinkedIn', 'Truth Social']);
const ANALYSIS_BATCH = 5;
const VECTOR_BATCH = 20;

// Result of the video analyzer, sent by the home worker.
// {status: "no_video" | "failed"} records that the post cannot be analyzed, so it is not offered again.
function readAnalysis(body) {
  if (body?.status === 'no_video' || body?.status === 'failed') {
    return { analysis_status: body.status, analyzed_at: new Date().toISOString() };
  }
  const lines = Array.isArray(body?.on_screen_text) ? body.on_screen_text.filter((line) => typeof line === 'string') : [];
  const onScreen = cleaned(typeof body?.on_screen_text === 'string' ? body.on_screen_text : lines.join(' '), 5000);
  const topics = Array.isArray(body?.topics)
    ? [...new Set(body.topics.filter((topic) => CATEGORIES.includes(topic)))].slice(0, 3) : [];
  const videoSummary = cleaned(body?.video_summary, 3000);
  const transcript = cleaned(body?.transcript, 60000);
  if (!videoSummary && !transcript && !onScreen && !topics.length) {
    throw new RequestError(400, '解析結果（video_summary・transcript・on_screen_text・topics）のどれかを送ってください。');
  }
  return {
    analysis_kind: body?.kind === 'images' ? 'images' : 'video',
    ...(videoSummary ? { video_summary: videoSummary } : {}),
    ...(transcript ? { transcript } : {}),
    ...(onScreen ? { on_screen_text: onScreen } : {}),
    ...(topics.length ? { topics } : {}),
    analysis_status: 'done',
    analyzed_at: new Date().toISOString(),
  };
}

async function readLink(request) {
  const data = await readJson(request);
  const input = typeof data?.url === 'string' ? data.url.trim() : '';
  const url = /^https?:\/\/[^/\s]/i.test(input) && !/[\s\u0000-\u001f\u007f\\]/u.test(input)
    ? URL.parse(input) : null;
  if (!url || url.username || url.password || Buffer.byteLength(url.href) > 2048) {
    throw new RequestError(400, '有効な http:// または https:// のリンクを入力してください。');
  }

  // Text that came with the share (caption, post body). Optional.
  const sharedText = cleaned(data.text, 2000);
  return {
    url: url.href,
    hostname: url.hostname,
    platform: platformFor(url.hostname),
    ...(sharedText ? { shared_text: sharedText } : {}),
  };
}

function hasOwnThumbnail(item) {
  return typeof item.thumbnail === 'string' && item.thumbnail.startsWith('/api/thumbs/');
}

// The home worker still has work on this post: a missing title, or a thumbnail not stored here yet.
// (Signed image URLs on other sites expire, so it copies them while they are fresh.)
function needsEnrichment(item) {
  if (item.processing_status === 'pending' || item.enriched_at) return false;
  const own = hasOwnThumbnail(item);
  const external = /^https:\/\//.test(item.thumbnail ?? '') && !isAvatarUrl(item.thumbnail);
  return !item.title || (!own && (external || !item.thumbnail || isAvatarUrl(item.thumbnail)));
}

const imageSignatures = {
  'image/jpeg': (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/png': (bytes) => bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/webp': (bytes) => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
};
const MAX_THUMBNAIL_BYTES = 700_000;

export function createApp({ store, appToken, saveToken, workerToken, enqueueMetadata, embedder, mock = true }) {
  const openAccess = appToken === undefined && saveToken === undefined;
  if (!openAccess && (!appToken || !saveToken || /\s/.test(appToken + saveToken) || appToken === saveToken)) {
    throw new Error('APP_TOKEN と SAVE_TOKEN には、空白を含まない異なる値が必要です。');
  }
  if (workerToken !== undefined && (!workerToken || /\s/.test(workerToken) || workerToken === appToken || workerToken === saveToken)) {
    throw new Error('WORKER_TOKEN には、空白を含まない他と異なる値が必要です。');
  }
  const appHash = openAccess ? null : hash(appToken);
  const saveHash = openAccess ? null : hash(saveToken);
  const workerHash = workerToken === undefined ? null : hash(workerToken);

  // The search vector covers the title, texts, analysis and transcript; remake it when they change.
  async function refreshVector(post) {
    if (!embedder || !post || !needsVector(post)) return false;
    await store.update(post.id, await buildVector(embedder, post));
    return true;
  }
  async function refreshVectorOf(id) {
    try {
      await refreshVector((await store.catalog()).find((item) => item.id === id));
    } catch (error) {
      console.error('Vector failed:', id, error.message); // the next /api/worker/vectors call retries
    }
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');

    try {
      const target = new URL(request.url, 'http://localhost');
      if (await serveFrontend(target.pathname, request, response)) return;

      const thumbKey = /^\/api\/thumbs\/([a-f0-9]{32})$/.exec(target.pathname)?.[1];
      if (thumbKey) {
        // Images are loaded by <img>, which cannot send a token; the key is random and unguessable.
        if (!['GET', 'HEAD'].includes(request.method)) throw new RequestError(405, 'このメソッドは使えません。');
        const image = await store.thumbnail?.(thumbKey);
        if (!image) throw new RequestError(404, 'ページが見つかりません。');
        response.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': 'public, max-age=31536000, immutable' });
        response.end(request.method === 'HEAD' ? undefined : image.data);
        return;
      }

      const listing = target.pathname === '/api/items';
      const saving = target.pathname === '/api/save';
      const removedId = /^\/api\/items\/([\w-]{1,64})$/.exec(target.pathname)?.[1];
      const work = /^\/api\/worker\/(?:(pending|analysis-pending|vectors)|items\/([\w-]{1,64})(\/thumbnail|\/analysis)?)$/.exec(target.pathname);
      if (!listing && !saving && !removedId && !work) throw new RequestError(404, 'ページが見つかりません。');
      if (work && (!store.update || (!openAccess && !workerHash))) throw new RequestError(404, 'ページが見つかりません。');
      const method = work ? (work[1] === 'vectors' ? 'POST' : work[1] ? 'GET' : work[3] === '/thumbnail' ? 'PUT' : 'POST')
        : listing ? 'GET' : saving ? 'POST' : 'DELETE';
      if (request.method !== method) {
        response.setHeader('Allow', method);
        throw new RequestError(405, 'このメソッドは使えません。');
      }

      if (!openAccess) {
        const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? '';
        const tokenHash = hash(token);
        // The Shortcut token may only save; the worker token may only use the worker routes.
        const allowed = work ? timingSafeEqual(tokenHash, workerHash)
          : timingSafeEqual(tokenHash, appHash) || (saving && timingSafeEqual(tokenHash, saveHash));
        if (!allowed) {
          response.setHeader('WWW-Authenticate', 'Bearer');
          throw new RequestError(401, 'アプリ用のアクセストークンを確認してください。');
        }
      }

      if (work) {
        if (work[1] === 'vectors') {
          // Called by the home worker every cycle: new posts, changed posts and older posts get vectors.
          if (!embedder) throw new RequestError(404, 'ページが見つかりません。');
          const stale = (await store.catalog()).filter(needsVector);
          let updated = 0;
          for (const post of stale.slice(0, VECTOR_BATCH)) {
            try {
              if (await refreshVector(post)) updated += 1;
            } catch (error) {
              console.error('Vector failed:', post.id, error.message);
            }
          }
          json(response, 200, { updated, remaining: stale.length - updated });
          return;
        }
        if (work[1] === 'analysis-pending') {
          // Posts whose video has not been analyzed yet (older posts included). Newest first:
          // their signed video URLs (Threads) are still fresh. A post waits until the thumbnail work is
          // over, so the analyzer uses a video frame only when no real thumbnail could be stored.
          const items = (await store.catalog())
            .filter((item) => item.processing_status !== 'pending' && !item.analyzed_at && !needsEnrichment(item)
              && VIDEO_PLATFORMS.has(platformOf(item)))
            .slice(0, ANALYSIS_BATCH)
            .map((item) => {
              const media = Array.isArray(item.media) ? item.media : [];
              const urls = (type) => media.filter((entry) => entry?.type === type && typeof entry.url === 'string').map((entry) => entry.url);
              const thumbnail = typeof item.thumbnail === 'string' && !isAvatarUrl(item.thumbnail) ? item.thumbnail : null;
              return {
                id: item.id,
                url: item.url,
                platform: platformOf(item),
                has_thumbnail: hasOwnThumbnail(item),
                // Threads videos and images come from the URLs the metadata step recorded (yt-dlp cannot
                // read Threads). media_known is false for posts saved before it was recorded.
                media_known: Array.isArray(item.media),
                videos: urls('video'),
                images: urls('image'),
                // For a post without a video: its thumbnail is analyzed with the other images.
                ...(thumbnail ? { thumbnail } : {}),
                // The post's own words, for choosing topics.
                text: [item.title, item.summary, item.shared_text].filter((part) => typeof part === 'string' && part.trim())
                  .join('\n').slice(0, 4000),
              };
            });
          json(response, 200, { items });
          return;
        }
        if (work[1]) {
          // Signed image URLs on other sites expire, so a thumbnail that is not stored here yet
          // still needs the worker (it copies the image while the URL is fresh).
          const items = (await store.catalog())
            .filter(needsEnrichment)
            .slice(0, 10)
            .map((item) => ({ item, own: hasOwnThumbnail(item), external: /^https:\/\//.test(item.thumbnail ?? '') && !isAvatarUrl(item.thumbnail) }))
            .map(({ item, own, external }) => ({
              id: item.id,
              url: item.url,
              platform: platformOf(item),
              shared_text: item.shared_text,
              has_title: Boolean(item.title),
              has_thumbnail: own,
              ...(external ? { thumbnail_url: item.thumbnail } : {}),
            }));
          json(response, 200, { items });
          return;
        }
        if (work[3] === '/analysis') {
          const found = await store.update(work[2], readAnalysis(await readJson(request, MAX_ANALYSIS_BYTES)));
          if (!found) throw new RequestError(404, '投稿が見つかりません。');
          await refreshVectorOf(work[2]);
          json(response, 200, { saved: true });
          return;
        }
        if (work[3]) {
          const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
          if (!imageSignatures[type]) throw new RequestError(415, '画像（JPEG・PNG・WebP）を送ってください。');
          const data = await readBody(request, MAX_THUMBNAIL_BYTES);
          if (!imageSignatures[type](data)) throw new RequestError(400, '画像の形式を確認してください。');
          const key = await store.putThumbnail(work[2], { type, data });
          if (!key) throw new RequestError(404, '投稿が見つかりません。');
          await store.update(work[2], { processing_status: 'ready' });
          json(response, 200, { saved: true });
          return;
        }
        const body = await readJson(request);
        const title = cleaned(body?.title, 300);
        const summary = cleaned(body?.summary, 5000);
        const found = await store.update(work[2], {
          ...(title ? { title } : {}),
          ...(summary ? { summary } : {}),
          ...(title || summary ? { processing_status: 'ready' } : {}),
          enriched_at: new Date().toISOString(),
        });
        if (!found) throw new RequestError(404, '投稿が見つかりません。');
        if (title || summary) await refreshVectorOf(work[2]);
        json(response, 200, { saved: true });
        return;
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
      let queryVector = null;
      if (query && embedder) {
        try {
          queryVector = await embedder.query(query);
        } catch (error) {
          console.error('Query vector failed:', error.message); // keyword search still works
        }
      }
      const { posts, platforms, topics } = searchCatalog(await store.catalog(), {
        query,
        platforms: target.searchParams.getAll('platform').filter(Boolean),
        topics: target.searchParams.getAll('topic').filter(Boolean),
        queryVector,
        explain: target.searchParams.get('explain') === '1',
      });
      if (target.searchParams.get('count') === '1') {
        json(response, 200, { total: posts.length });
        return;
      }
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
