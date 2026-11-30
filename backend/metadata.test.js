import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fetchPostMetadata, MetadataTemporaryError, titleFromSharedText } from './metadata.js';
import { createMetadataWorker } from './worker.js';

test('YouTube share link returns the actual snippet and thumbnail', async () => {
  const meta = await fetchPostMetadata({ url: 'https://youtu.be/jNQXAC9IVRw?si=shared' }, {
    youtubeApiKey: 'test-only',
    fetcher: async (url) => {
      assert.equal(url.origin, 'https://www.googleapis.com');
      assert.equal(url.searchParams.get('id'), 'jNQXAC9IVRw');
      return Response.json({ items: [{ snippet: {
        title: 'Me at the zoo', description: 'The first video on YouTube.',
        thumbnails: { high: { url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg' } },
      } }] });
    },
  });
  assert.deepEqual(meta, {
    title: 'Me at the zoo',
    summary: 'The first video on YouTube.',
    thumbnail: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
  });
});

test('previews preserve public post text and avoid arbitrary targets', async () => {
  const requested = [];
  const fetcher = async (url) => {
    requested.push(url.href);
    if (url.hostname === 'publish.x.com') {
      return Response.json({ author_name: 'Author', html: '<blockquote><p>Cat &amp; water<br>Second line</p></blockquote>' });
    }
    return new Response('<meta property="og:image" content="https://pbs.twimg.com/media/x.jpg">', {
      headers: { 'content-type': 'text/html' },
    });
  };
  assert.deepEqual(await fetchPostMetadata({ url: 'https://x.com/example/status/123?s=share' }, { fetcher }), {
    title: 'Cat & water Second line',
    summary: 'Cat & water\nSecond line',
    thumbnail: 'https://pbs.twimg.com/media/x.jpg',
  });
  assert.deepEqual(await fetchPostMetadata({ url: 'http://169.254.169.254/' }, { fetcher }), {});
  assert.deepEqual(await fetchPostMetadata({ url: 'https://instagram.com/p/example/' }, {
    fetcher: async (url) => {
      requested.push(url.href);
      return new Response('', { status: 302, headers: { Location: 'https://127.0.0.1/secrets' } });
    },
  }), {});
  assert.equal(requested.length, 3);
});

test('metadata worker retries temporary failures and leaves a saved link intact', async (t) => {
  const id = 'a'.repeat(64);
  let status = 'pending';
  let calls = 0;
  const worker = createMetadataWorker({
    store: {
      async claim() {
        if (status !== 'pending') return { disposition: 'done' };
        return { disposition: 'claimed', post: { url: 'https://example.com/' }, lease: 'lease' };
      },
      async complete(_id, _lease, metadata) {
        status = metadata.processing_status ?? status;
        return true;
      },
    },
    async fetchMetadata() {
      if (++calls === 1) throw new MetadataTemporaryError();
      return {};
    },
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise((resolve) => worker.close(resolve)));
  const send = () => fetch(`http://127.0.0.1:${worker.address().port}/internal/metadata`, {
    method: 'POST', body: JSON.stringify({ id }),
  });
  assert.equal((await send()).status, 503);
  assert.equal(status, 'pending');
  assert.equal((await send()).status, 204);
  assert.equal(status, 'unavailable');
  assert.equal((await send()).status, 204);
  assert.equal(calls, 2);
});

test('shared text becomes the title only when the page gave none', async (t) => {
  assert.equal(titleFromSharedText('猫が水を飲む動画 https://vt.tiktok.com/ZS123/ #cat'), '猫が水を飲む動画 #cat');
  assert.equal(titleFromSharedText('https://vt.tiktok.com/ZS123/'), undefined);

  const saved = [];
  const worker = createMetadataWorker({
    store: {
      async claim() {
        return { disposition: 'claimed', post: { url: 'https://vt.tiktok.com/x/', shared_text: 'Look https://vt.tiktok.com/x/ at this cat' }, lease: 'l' };
      },
      async complete(_id, _lease, metadata) {
        saved.push(metadata);
        return true;
      },
    },
    async fetchMetadata() {
      return {};
    },
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise((resolve) => worker.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${worker.address().port}/internal/metadata`, {
    method: 'POST', body: JSON.stringify({ id: 'b'.repeat(64) }),
  });
  assert.equal(response.status, 204);
  assert.equal(saved[0].title, 'Look at this cat');
  assert.equal(saved[0].processing_status, 'ready');
});

test('Threads photo posts use the post image, not the author avatar', async () => {
  const avatar = 'https://scontent-sjc3-1.cdninstagram.com/v/t51.82787-19/avatar.jpg?x=1';
  const photo = 'https://scontent-sjc3-1.cdninstagram.com/v/t51.82787-15/photo.jpg?x=2';
  const requested = [];
  const fetcher = (embed) => async (url) => {
    requested.push(url.pathname);
    if (url.pathname === '/share/abc') {
      return new Response('', { status: 302, headers: { Location: '/@user/post/DgU1' } });
    }
    if (url.pathname.endsWith('/embed')) {
      return new Response(embed, { headers: { 'content-type': 'text/html' } });
    }
    return new Response(`<meta property="og:title" content="user (@user) on Threads">
      <meta property="og:description" content="余計な\nお世話だったかな">
      <meta property="og:image" content="${avatar}">`, { headers: { 'content-type': 'text/html' } });
  };

  assert.deepEqual(await fetchPostMetadata({ url: 'https://www.threads.com/share/abc' }, {
    fetcher: fetcher(`<img src="${avatar}"><img src="https://static.cdninstagram.com/rsrc.php/x.webp"><img src="${photo}">`),
  }), {
    title: '余計な お世話だったかな', summary: '余計な\nお世話だったかな', thumbnail: photo,
    media: [{ type: 'image', url: photo, source: 'attachment' }],
  });
  assert.ok(requested.includes('/@user/post/DgU1/embed'));

  // The image may sit in a CSS background (link preview card) instead of an <img>.
  assert.equal((await fetchPostMetadata({ url: 'https://www.threads.com/share/abc' }, {
    fetcher: fetcher(`<img src="${avatar}"><div style="background-image: url(${photo.replace(/&/g, '&amp;')})"></div>`),
  })).thumbnail, photo);

  // A text-only post has no media: better no thumbnail than the avatar.
  const textOnly = await fetchPostMetadata({ url: 'https://www.threads.com/share/abc' }, {
    fetcher: fetcher(`<img src="${avatar}">`),
  });
  assert.equal(textOnly.thumbnail, undefined);
});

test('Threads posts keep every attachment in post order', async () => {
  const cdn = 'https://scontent-sjc3-1.cdninstagram.com';
  const avatar = `${cdn}/v/t51.82787-19/avatar.jpg?a=1`;
  const photo = (n) => `${cdn}/v/t51.82787-15/photo${n}.webp?x=${n}&amp;y=1`;
  const video = (n) => `${cdn}/o1/v/t16/f2/m84/clip${n}.mp4?v=${n}&amp;w=1`;
  const decoded = (url) => url.replace(/&amp;/g, '&');
  const slot = (inner) => `<div class="MediaScrollImageContainer">${inner}</div>`;
  const embedFor = (body) => `<html><body><div class="Header"><img class="img" src="${avatar}"></div>
    <div class="BodyContainerNoThreadLine">${body}</div></body></html>`;
  const fetcher = (embed, ogImage = avatar) => async (url) => {
    if (url.pathname.endsWith('/embed')) return new Response(embed, { headers: { 'content-type': 'text/html' } });
    return new Response(`<meta property="og:description" content="本文">
      <meta property="og:image" content="${ogImage}">`, { headers: { 'content-type': 'text/html' } });
  };
  const get = (embed, ogImage) => fetchPostMetadata({ url: 'https://www.threads.com/@user/post/DdX1' }, { fetcher: fetcher(embed, ogImage) });

  // A carousel mixes photos and videos; all of them are kept, in order.
  const carousel = await get(embedFor(`<div class="MediaScrollContainerFull MediaScrollContainer"><div class="MediaContainer">
    ${slot(`<img class="img" src="${photo(1)}">`)}${slot(`<img class="img" src="${photo(2)}">`)}
    ${slot(`<video controls="1"><source src="${video(1)}" /></video>`)}
    ${slot(`<img class="img" src="${photo(3)}">`)}${slot(`<video controls="1"><source src="${video(2)}" /></video>`)}
    ${slot('<img class="img" src="https://evil.test/v/t51.1-15/x.jpg">')}${slot('<video><source src="https://evil.test/a.mp4"></video>')}
  </div></div>`));
  assert.deepEqual(carousel.media, [
    { type: 'image', url: decoded(photo(1)), source: 'attachment' },
    { type: 'image', url: decoded(photo(2)), source: 'attachment' },
    { type: 'video', url: decoded(video(1)), source: 'attachment' },
    { type: 'image', url: decoded(photo(3)), source: 'attachment' },
    { type: 'video', url: decoded(video(2)), source: 'attachment' },
  ]);
  assert.equal(carousel.thumbnail, decoded(photo(1)));

  // A lone video has no poster in the embed; the post page's og:image is its cover.
  const cover = `${cdn}/v/t51.71878-15/cover.jpg?c=1`;
  const solo = await get(embedFor(`<div class="SoloMediaContainer"><div class="SingleInnerMediaContainerVideo">
    <video controls="1"><source src="${video(3)}" /></video></div></div>`), cover);
  assert.deepEqual(solo.media, [{ type: 'video', url: decoded(video(3)), poster: cover, source: 'attachment' }]);
  assert.equal(solo.thumbnail, cover);

  // A link card's image is marked as a preview, and its favicon is skipped.
  const card = `${cdn}/v/t51.2885-15/card.jpg?k=1`;
  const link = await get(embedFor(`<div class="LinkAttachmentOuterContainer"><a href="https://example.com/">
    <div class="LinkAttachmentImage" style="background-image: url(${card})"></div>
    <div class="LinkAttachmentFaviconIcon"><img class="img" src="${cdn}/v/t51.2885-15/favicon.png"></div></a></div>`));
  assert.deepEqual(link.media, [{ type: 'image', url: card, source: 'link_preview' }]);
  assert.equal(link.thumbnail, card);
});

test('Truth Social posts read the public status API', async () => {
  const assets = 'https://static-assets-1.truthsocial.com/tmtg:prime-ts-assets';
  const requested = [];
  const status = {
    id: '117702573890047408',
    content: '<p>First line<br>second line</p><p>Next paragraph</p>',
    account: { display_name: 'Someone', username: 'someone' },
    media_attachments: [
      { type: 'video', url: `${assets}/media_attachments/files/1/original/a.mp4`,
        preview_url: `${assets}/media_attachments/files/1/small/a.png`, meta: { original: { duration: 1044.2 } } },
      { type: 'image', url: `${assets}/media_attachments/files/2/original/b.jpg` },
      { type: 'image', url: `${assets}/accounts/avatars/1/original/me.jpg` },
      { type: 'video', url: 'https://evil.test/media_attachments/c.mp4' },
    ],
  };
  const fetcher = (response) => async (url) => {
    requested.push(url.href);
    return response();
  };
  const result = await fetchPostMetadata({ url: 'https://truthsocial.com/@someone/117702573890047408' }, {
    fetcher: fetcher(() => Response.json(status)),
  });
  assert.equal(requested.at(-1), 'https://truthsocial.com/api/v1/statuses/117702573890047408');
  assert.deepEqual(result, {
    title: 'First line second line Next paragraph',
    summary: 'First line\nsecond line\n\nNext paragraph',
    thumbnail: `${assets}/media_attachments/files/2/original/b.jpg`,
    media: [
      { type: 'video', url: `${assets}/media_attachments/files/1/original/a.mp4`,
        poster: `${assets}/media_attachments/files/1/small/a.png`, duration: 1044.2, source: 'attachment' },
      { type: 'image', url: `${assets}/media_attachments/files/2/original/b.jpg`, source: 'attachment' },
    ],
  });

  // "/posts/<id>" links work too, and a blocked API (Cloudflare 403) just gives nothing.
  assert.deepEqual(await fetchPostMetadata({ url: 'https://truthsocial.com/@someone/posts/117702573890047408' }, {
    fetcher: fetcher(() => new Response('Attention Required!', { status: 403, headers: { 'content-type': 'text/html' } })),
  }), {});
  assert.equal(requested.at(-1), 'https://truthsocial.com/api/v1/statuses/117702573890047408');

  // A profile link or a mismatched id is not treated as the post.
  const before = requested.length;
  assert.deepEqual(await fetchPostMetadata({ url: 'https://truthsocial.com/@someone' }, { fetcher: fetcher(() => Response.json(status)) }), {});
  assert.equal(requested.length, before);
  assert.deepEqual(await fetchPostMetadata({ url: 'https://truthsocial.com/@someone/123' }, { fetcher: fetcher(() => Response.json(status)) }), {});
});

test('LinkedIn posts use the image in structured data, not the placeholder', async () => {
  const placeholder = 'https://static.licdn.com/aero-v1/sc/h/c45fy346jw096z9pbphyyhdz7';
  const cover = 'https://media.licdn.com/dms/image/v2/D56/videocover-high/B56/0/1795?e=2147483647&v=beta&t=x';
  const logo = 'https://media.licdn.com/dms/image/v2/D56/company-logo_100_100/0/1?e=1&t=y';
  const page = (ld) => async () => new Response(`<meta property="og:title" content="Robot | Moonpreneur Inc">
    <meta property="og:image" content="${placeholder}">
    <script type="application/ld+json">${JSON.stringify(ld)}</script>`, { headers: { 'content-type': 'text/html' } });
  const get = (ld) => fetchPostMetadata({ url: 'https://www.linkedin.com/posts/a-ugcPost-1-x/' }, { fetcher: page(ld) });

  const video = await get({ '@type': 'VideoObject', creator: { image: { url: logo } }, thumbnailUrl: cover });
  assert.equal(video.thumbnail, cover);
  // An image post, possibly with several images: the first one is the thumbnail.
  assert.equal((await get({ '@graph': [{ '@type': 'SocialMediaPosting', image: [{ url: cover }, { url: logo }] }] })).thumbnail, cover);
  // Without any post image, better none than the "Posted on LinkedIn" placeholder or the author logo.
  assert.equal((await get({ '@type': 'SocialMediaPosting', author: { image: logo } })).thumbnail, undefined);
});
