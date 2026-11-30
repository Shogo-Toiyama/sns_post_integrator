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
  }), { title: '余計な お世話だったかな', summary: '余計な\nお世話だったかな', thumbnail: photo });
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
