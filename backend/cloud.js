import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CloudTasksClient } from '@google-cloud/tasks';
import { Firestore } from '@google-cloud/firestore';

export function postId(url) {
  return createHash('sha256').update(url).digest('hex');
}

export function createCloudStore() {
  const database = new Firestore();
  const posts = database.collection('saved_posts');
  const thumbnails = database.collection('thumbnails');

  return {
    async save(link) {
      const ref = posts.doc(postId(link.url));
      try {
        await ref.create({ ...link, id: ref.id, created_at: new Date().toISOString(), processing_status: 'pending' });
        return true;
      } catch (error) {
        if (error.code === 6) return false;
        throw error;
      }
    },
    async remove(id) {
      const ref = posts.doc(id);
      const snapshot = await ref.get();
      if (!snapshot.exists) return false;
      await ref.delete();
      const key = snapshot.data().thumb_key;
      if (key) await thumbnails.doc(key).delete().catch(() => {});
      return true;
    },
    async update(id, fields) {
      try {
        await posts.doc(id).update(fields);
        return true;
      } catch (error) {
        if (error.code === 5) return false;
        throw error;
      }
    },
    async putThumbnail(id, { type, data }) {
      const ref = posts.doc(id);
      const key = randomBytes(16).toString('hex');
      return database.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) return null;
        const previous = snapshot.data().thumb_key;
        transaction.set(thumbnails.doc(key), { type, data, post_id: id, created_at: new Date().toISOString() });
        if (previous) transaction.delete(thumbnails.doc(previous));
        transaction.update(ref, { thumbnail: `/api/thumbs/${key}`, thumb_key: key });
        return key;
      });
    },
    async thumbnail(key) {
      const snapshot = await thumbnails.doc(key).get();
      if (!snapshot.exists) return null;
      const { type, data } = snapshot.data();
      return { type, data: Buffer.from(data) };
    },
    async catalog() {
      const snapshot = await posts.orderBy('created_at', 'desc').get();
      return snapshot.docs.map((doc) => {
        const { lease_token, lease_until, ...post } = doc.data();
        return post;
      });
    },
    claim(id) {
      const ref = posts.doc(id);
      return database.runTransaction(async (transaction) => {
        const post = (await transaction.get(ref)).data();
        if (post?.processing_status !== 'pending') return { disposition: 'done' };
        if (post.lease_until > Date.now()) return { disposition: 'busy' };

        const lease = randomUUID();
        transaction.update(ref, { lease_token: lease, lease_until: Date.now() + 35_000 });
        return { disposition: 'claimed', post, lease };
      });
    },
    complete(id, lease, result) {
      const ref = posts.doc(id);
      return database.runTransaction(async (transaction) => {
        const post = (await transaction.get(ref)).data();
        if (post?.lease_token !== lease) return false;
        transaction.update(ref, { ...result, lease_token: null, lease_until: 0 });
        return true;
      });
    },
  };
}

export function createMetadataEnqueuer({ queue, workerUrl, invoker }) {
  const client = new CloudTasksClient();
  return async (link) => {
    const id = postId(link.url);
    try {
      await client.createTask({
        parent: queue,
        task: {
          name: `${queue}/tasks/${id}`,
          dispatchDeadline: { seconds: 45 },
          httpRequest: {
            httpMethod: 'POST',
            url: new URL('/internal/metadata', workerUrl).href,
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify({ id })),
            oidcToken: { serviceAccountEmail: invoker, audience: workerUrl },
          },
        },
      }, { timeout: 5_000 });
    } catch (error) {
      if (error.code !== 6) throw error;
    }
  };
}
