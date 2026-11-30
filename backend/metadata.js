import { load } from 'cheerio';

const hosts = new Set([
  'x.com', 'www.x.com',
  'instagram.com', 'www.instagram.com',
  'threads.com', 'www.threads.com', 'threads.net', 'www.threads.net',
  'tiktok.com', 'www.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com',
  'facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.watch',
  'linkedin.com', 'www.linkedin.com', 'lnkd.in',
]);
const imageHosts = [
  'ytimg.com', 'twimg.com', 'fbcdn.net', 'cdninstagram.com',
  'tiktokcdn.com', 'tiktokcdn-us.com', 'licdn.com',
];

function imageUrl(value) {
  if (typeof value !== 'string') return undefined;
  const image = URL.parse(value);
  if (image?.protocol !== 'https:' || image.port || image.username || image.password) return undefined;
  return imageHosts.some((host) => image.hostname === host || image.hostname.endsWith(`.${host}`))
    ? image.href : undefined;
}

function text(value, size) {
  return typeof value === 'string' ? value.trim().slice(0, size) || undefined : undefined;
}

function fields(title, summary, thumbnail) {
  return {
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  };
}

export class MetadataTemporaryError extends Error {}

// Meta image URLs carry a kind: "-19" is a profile picture, "-15" is post media.
export function isAvatarUrl(value) {
  return typeof value === 'string' && /\/t51\.\d+-19\//.test(value);
}

// Share text often reads "Check this out https://...": drop the links and keep the words.
export function titleFromSharedText(value) {
  if (typeof value !== 'string') return undefined;
  return text(value.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' '), 100);
}

async function request(fetcher, url, signal, { redirect = 'error' } = {}) {
  try {
    const response = await fetcher(url, {
      redirect,
      signal,
      headers: { 'User-Agent': 'SNSPostIntegrator/1.0', Accept: 'application/json, text/html;q=0.9' },
    });
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      throw new MetadataTemporaryError('Upstream service temporarily unavailable');
    }
    return response;
  } catch (error) {
    if (error instanceof MetadataTemporaryError) throw error;
    throw new MetadataTemporaryError('Metadata request failed');
  }
}

async function readBody(response, maximum, truncate = false) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let remaining = maximum;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > remaining && !truncate) return '';
      const bytes = value.subarray(0, remaining);
      chunks.push(bytes);
      remaining -= bytes.length;
      if (remaining === 0) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function json(fetcher, url, signal) {
  const response = await request(fetcher, url, signal);
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  try {
    return JSON.parse(await readBody(response, 256_000));
  } catch {
    return null;
  }
}

async function youtube(fetcher, url, signal, key) {
  const parts = url.pathname.split('/').filter(Boolean);
  const id = url.hostname === 'youtu.be'
    ? parts[0] : url.searchParams.get('v') ?? (['shorts', 'live', 'embed'].includes(parts[0]) ? parts[1] : null);
  if (!/^[\w-]{11}$/.test(id ?? '')) return {};
  const canonical = new URL('https://www.youtube.com/watch');
  canonical.searchParams.set('v', id);
  if (key) {
    const endpoint = new URL('https://www.googleapis.com/youtube/v3/videos');
    endpoint.search = new URLSearchParams({ part: 'snippet', id, key });
    try {
      const snippet = (await json(fetcher, endpoint, signal))?.items?.[0]?.snippet;
      if (snippet) {
        const thumbs = snippet.thumbnails;
        return fields(text(snippet.title, 300), text(snippet.description, 5000),
          imageUrl(thumbs?.high?.url ?? thumbs?.medium?.url ?? thumbs?.default?.url));
      }
    } catch (error) {
      if (!(error instanceof MetadataTemporaryError)) throw error;
    }
  }
  const endpoint = new URL('https://www.youtube.com/oembed');
  endpoint.search = new URLSearchParams({ url: canonical.href, format: 'json' });
  const data = await json(fetcher, endpoint, signal);
  return fields(text(data?.title, 300), undefined, imageUrl(data?.thumbnail_url));
}

async function page(fetcher, initial, signal, seen = {}) {
  let url = initial;
  for (let redirects = 0; redirects <= 3; redirects++) {
    seen.url = url;
    if (!hosts.has(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password) break;
    const response = await request(fetcher, url, signal, { redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const next = URL.parse(response.headers.get('location') ?? '', url);
      await response.body?.cancel();
      if (!response.headers.has('location') || !next) break;
      url = next;
      continue;
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
      await response.body?.cancel();
      break;
    }
    const $ = load(await readBody(response, 768_000, true));
    const meta = (name) => $(`meta[property="${name}"], meta[name="${name}"]`).first().attr('content');
    const title = text(meta('og:title') ?? meta('twitter:title'), 300);
    const summary = text(meta('og:description') ?? meta('twitter:description'), 5000);
    const thumbnail = imageUrl(meta('og:image:secure_url') ?? meta('og:image') ?? meta('twitter:image'));
    const generic = /^(?:X|Instagram|Threads|TikTok|Facebook|LinkedIn|Log in|Login|Sign in)(?:\s*[|·-].*)?$/i.test(title ?? '');
    if (generic) return {};
    return fields(title, summary, thumbnail);
  }
  return {};
}

const threadsHosts = new Set(['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net']);

// For a photo post, Threads puts the author's avatar in og:image. The embed page lists the real media.
async function threadsPost(fetcher, source, signal) {
  const seen = {};
  const base = await page(fetcher, source, signal, seen);
  let thumbnail = isAvatarUrl(base.thumbnail) ? undefined : base.thumbnail;
  const post = seen.url;
  if (!thumbnail && post && /^\/@[\w.]+\/post\/[\w-]+\/?$/.test(post.pathname)) {
    const embed = new URL(`${post.pathname.replace(/\/$/, '')}/embed`, post.origin);
    try {
      const response = await request(fetcher, embed, signal, { redirect: 'manual' });
      if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
        const $ = load(await readBody(response, 768_000, true));
        // Media shows up as <img>, a video poster, or a CSS background (link preview cards).
        const candidates = $('img[src], video[poster], source[src], [style*="url("]').toArray().flatMap((node) => [
          $(node).attr('src'), $(node).attr('poster'),
          /url\(\s*['"]?([^'")\s]+)/.exec($(node).attr('style') ?? '')?.[1],
        ]);
        thumbnail = candidates.map(imageUrl)
          .find((candidate) => candidate && !isAvatarUrl(candidate) && /\/t51\.\d+-15\//.test(candidate));
      } else await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof MetadataTemporaryError)) throw error;
    }
  }
  // og:title is just "name (@user) on Threads"; the post text is the useful title.
  const title = base.summary ? text(base.summary.replace(/\s+/g, ' '), 100) : base.title;
  return fields(title, base.summary, thumbnail);
}

async function xPost(fetcher, source, signal) {
  const match = /^\/(?:[\w]+|i\/web)\/status\/(\d{1,25})(?:\/|$)/.exec(source.pathname);
  if (!match) return {};
  const canonical = new URL(`https://x.com${match[0].replace(/\/$/, '')}`);
  const endpoint = new URL('https://publish.x.com/oembed');
  endpoint.search = new URLSearchParams({ url: canonical.href, omit_script: '1', dnt: 'true' });
  const [preview, embed] = await Promise.allSettled([page(fetcher, canonical, signal), json(fetcher, endpoint, signal)]);
  const data = embed.status === 'fulfilled' ? embed.value : null;
  const html = typeof data?.html === 'string' ? data.html : '';
  const $ = load(html.replace(/<br\s*\/?\s*>/gi, '\n'));
  const author = text(data?.author_name, 240);
  const summary = text($('blockquote p').first().text(), 5000);
  const result = {
    ...(preview.status === 'fulfilled' ? preview.value : {}),
    ...(author ? { title: `${author}さんの投稿` } : {}),
    ...(summary ? { title: text(summary.replace(/\s+/g, ' '), 100), summary } : {}),
  };
  if (!Object.keys(result).length) {
    const failure = [preview, embed].find((item) => item.status === 'rejected');
    if (failure) throw failure.reason;
  }
  return result;
}

export async function fetchPostMetadata(link, { fetcher = fetch, youtubeApiKey } = {}) {
  const url = new URL(link.url);
  const signal = AbortSignal.timeout(9_000);
  if (url.protocol !== 'https:' || url.port) return {};
  if (['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtu.be', 'www.youtube-nocookie.com'].includes(url.hostname)) {
    return youtube(fetcher, url, signal, youtubeApiKey);
  }
  if (['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) {
    return xPost(fetcher, url, signal);
  }
  if (threadsHosts.has(url.hostname)) return threadsPost(fetcher, url, signal);
  return page(fetcher, url, signal);
}
