import { createHash, randomUUID } from 'node:crypto';
import { CloudTasksClient } from '@google-cloud/tasks';
import { Firestore } from '@google-cloud/firestore';

export function postId(url) {
  return createHash('sha256').update(url).digest('hex');
}

export function createCloudStore() {
  const database = new Firestore();
  const posts = database.collection('saved_posts');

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
      try {
        await ref.delete({ exists: true });
        return true;
      } catch (error) {
        if (error.code === 5) return false;
        throw error;
      }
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
