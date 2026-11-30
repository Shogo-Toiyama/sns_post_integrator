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
  // static.licdn.com only serves site assets, such as the "Posted on LinkedIn" placeholder.
  if (image.hostname === 'static.licdn.com') return undefined;
  return imageHosts.some((host) => image.hostname === host || image.hostname.endsWith(`.${host}`))
    ? image.href : undefined;
}

// Structured data (schema.org JSON-LD) names the post's own image, even when og:image is a placeholder.
// Only top-level fields are read, so the author's or publisher's logo is never picked.
function structuredImage($) {
  const first = (value) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      const url = imageUrl(typeof item === 'string' ? item : item?.url ?? item?.contentUrl);
      if (url) return url;
    }
    return undefined;
  };
  for (const script of $('script[type="application/ld+json"]').toArray().slice(0, 10)) {
    let data;
    try {
      data = JSON.parse($(script).text());
    } catch {
      continue;
    }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap((node) => (Array.isArray(node?.['@graph']) ? node['@graph'] : [node]));
    for (const node of nodes) {
      const url = node && typeof node === 'object' && (first(node.thumbnailUrl) ?? first(node.image) ?? first(node.video?.thumbnailUrl));
      if (url) return url;
    }
  }
  return undefined;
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
    const thumbnail = imageUrl(meta('og:image:secure_url') ?? meta('og:image') ?? meta('twitter:image')) ?? structuredImage($);
    const generic = /^(?:X|Instagram|Threads|TikTok|Facebook|LinkedIn|Log in|Login|Sign in)(?:\s*[|·-].*)?$/i.test(title ?? '');
    if (generic) return {};
    return fields(title, summary, thumbnail);
  }
  return {};
}

const threadsHosts = new Set(['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net']);
const MAX_MEDIA = 20;

function hostedUrl(value, domains) {
  if (typeof value !== 'string') return undefined;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
  return domains.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)) ? url.href : undefined;
}

const isPostImage = (value) => /\/t51\.\d+-15\//.test(value);
const metaVideoUrl = (value) => {
  const url = hostedUrl(value, ['cdninstagram.com', 'fbcdn.net']);
  return url && new URL(url).pathname.endsWith('.mp4') ? url : undefined;
};
const cssUrl = (node) => /url\(\s*['"]?([^'")\s]+)/.exec(node.attr('style') ?? '')?.[1];

// The embed page lists every attachment in post order: photos and videos in the media area, or a link preview card.
function threadsEmbedMedia($) {
  const media = [];
  const containers = $('.MediaScrollContainer, .SoloMediaContainer, .LinkAttachmentOuterContainer');
  for (const container of containers.toArray()) {
    const link = $(container).hasClass('LinkAttachmentOuterContainer');
    for (const element of $(container).find('*').toArray()) {
      const node = $(element);
      if (link) {
        const url = node.hasClass('LinkAttachmentImage') ? imageUrl(cssUrl(node)) : undefined;
        if (url) media.push({ type: 'image', url, source: 'link_preview' });
      } else if (element.tagName === 'img') {
        const url = imageUrl(node.attr('src'));
        if (url && isPostImage(url)) media.push({ type: 'image', url, source: 'attachment' });
      } else if (element.tagName === 'source') {
        const url = metaVideoUrl(node.attr('src'));
        const poster = imageUrl(node.closest('video').attr('poster'));
        if (url) media.push({ type: 'video', url, ...(poster ? { poster } : {}), source: 'attachment' });
      }
    }
  }
  if (!containers.length) {
    // Unknown layout: fall back to the first post image anywhere on the page.
    const url = $('img[src], video[poster], [style*="url("]').toArray()
      .flatMap((element) => [$(element).attr('src'), $(element).attr('poster'), cssUrl($(element))])
      .map(imageUrl).find((candidate) => candidate && isPostImage(candidate) && !isAvatarUrl(candidate));
    if (url) media.push({ type: 'image', url, source: 'attachment' });
  }
  return [...new Map(media.map((item) => [item.url, item])).values()].slice(0, MAX_MEDIA);
}

// og:image is the author's avatar for photo posts, and the cover for a video post.
// The embed page has the real media, so it is always read for a post.
async function threadsPost(fetcher, source, signal) {
  const seen = {};
  const base = await page(fetcher, source, signal, seen);
  const cover = isAvatarUrl(base.thumbnail) ? undefined : base.thumbnail;
  const post = seen.url;
  let media = [];
  if (post && /^\/@[\w.]+\/post\/[\w-]+\/?$/.test(post.pathname)) {
    const embed = new URL(`${post.pathname.replace(/\/$/, '')}/embed`, post.origin);
    try {
      const response = await request(fetcher, embed, signal, { redirect: 'manual' });
      if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
        media = threadsEmbedMedia(load(await readBody(response, 768_000, true)));
      } else await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof MetadataTemporaryError)) throw error;
    }
  }
  // The embed has no poster for a lone video; the page's og:image is its cover.
  const videos = media.filter((item) => item.type === 'video');
  if (cover && videos.length === 1 && media.length === 1 && !videos[0].poster) videos[0].poster = cover;
  const thumbnail = cover ?? media.find((item) => item.type === 'image')?.url ?? videos.find((item) => item.poster)?.poster;
  // og:title is just "name (@user) on Threads"; the post text is the useful title.
  const title = base.summary ? text(base.summary.replace(/\s+/g, ' '), 100) : base.title;
  return { ...fields(title, base.summary, thumbnail), ...(media.length ? { media } : {}) };
}

const truthHosts = new Set(['truthsocial.com', 'www.truthsocial.com']);
const truthMedia = (value) => {
  const url = hostedUrl(value, ['truthsocial.com']);
  return url && /\/(?:media_attachments|preview_cards)\//.test(new URL(url).pathname) ? url : undefined;
};

// Truth Social runs Mastodon, so a public post is readable from its status API.
// The site's pages are an empty app shell, so there is nothing to scrape when the API refuses.
async function truthSocialPost(fetcher, source, signal) {
  const id = /^\/@[\w.-]+\/(?:posts\/)?(\d{1,25})\/?$/.exec(source.pathname)?.[1];
  if (!id) return {};
  const status = await json(fetcher, new URL(`https://truthsocial.com/api/v1/statuses/${id}`), signal);
  if (status?.id !== id) return {};
  const post = status.reblog && typeof status.reblog === 'object' ? status.reblog : status;
  const html = typeof post.content === 'string' ? post.content : '';
  const summary = text(load(html.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')).text(), 5000);
  const media = (Array.isArray(post.media_attachments) ? post.media_attachments : []).flatMap((item) => {
    const url = truthMedia(item?.url);
    if (!url) return [];
    if (item.type === 'image') return [{ type: 'image', url, source: 'attachment' }];
    if (item.type !== 'video' && item.type !== 'gifv') return [];
    const poster = truthMedia(item.preview_url);
    const duration = Number(item.meta?.original?.duration);
    return [{
      type: 'video', url, ...(poster ? { poster } : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}), source: 'attachment',
    }];
  });
  const card = truthMedia(post.card?.image);
  if (card) media.push({ type: 'image', url: card, source: 'link_preview' });
  const author = text(post.account?.display_name || post.account?.username, 240);
  const title = summary ? text(summary.replace(/\s+/g, ' '), 100) : author && `${author}さんの投稿`;
  const thumbnail = media.find((item) => item.type === 'image')?.url ?? media.find((item) => item.poster)?.poster;
  const items = media.slice(0, MAX_MEDIA);
  return { ...fields(title, summary, thumbnail), ...(items.length ? { media: items } : {}) };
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
  if (truthHosts.has(url.hostname)) return truthSocialPost(fetcher, url, signal);
  return page(fetcher, url, signal);
}
