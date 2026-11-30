import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { createCloudStore, createMetadataEnqueuer } from './cloud.js';
import { createEmbedder } from './embedding.js';
import { buildDemoPosts, startPipeline } from './pipeline.js';
import { createDemoStore, createSupabaseStore } from './store.js';
import { createMetadataWorker } from './worker.js';

const lan = process.argv.includes('--lan');
const demo = lan || process.argv.includes('--demo');
const host = lan ? process.env.HOST || '0.0.0.0' : demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');

let store;
let appToken;
let saveToken;
let workerToken;
const cloud = process.env.APP_MODE === 'cloud';
const worker = process.env.APP_MODE === 'metadata-worker';
let enqueueMetadata;
if (cloud || worker) {
  store = createCloudStore();
  if (cloud) {
    const { APP_TOKEN, SAVE_TOKEN, METADATA_QUEUE, METADATA_WORKER_URL, METADATA_INVOKER } = process.env;
    if (!APP_TOKEN || !SAVE_TOKEN || !METADATA_QUEUE || !METADATA_WORKER_URL || !METADATA_INVOKER) {
      throw new Error('Cloud RunのキーとCloud Tasksの設定が必要です。');
    }
    appToken = APP_TOKEN;
    saveToken = SAVE_TOKEN;
    workerToken = process.env.WORKER_TOKEN;
    enqueueMetadata = createMetadataEnqueuer({ queue: METADATA_QUEUE, workerUrl: METADATA_WORKER_URL, invoker: METADATA_INVOKER });
  }
} else if (demo) {
  const defaultFile = lan ? '.data/iphone-posts.json' : '.data/demo-posts.json';
  store = createDemoStore({
    file: resolve(process.env.DEMO_DATA_FILE || defaultFile),
    fixtures: lan ? [] : buildDemoPosts(),
  });
  if (lan) {
    appToken = process.env.APP_TOKEN || randomBytes(16).toString('hex');
    saveToken = process.env.SAVE_TOKEN || randomBytes(16).toString('hex');
  }
} else {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY, APP_TOKEN, SAVE_TOKEN } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !APP_TOKEN || !SAVE_TOKEN) {
    throw new Error('Supabase とトークンの設定が必要です。.env.example と README.md を確認してください。');
  }
  store = createSupabaseStore({ url: SUPABASE_URL, secretKey: SUPABASE_SECRET_KEY });
  appToken = APP_TOKEN;
  saveToken = SAVE_TOKEN;
}

const app = worker
  ? createMetadataWorker({ store, youtubeApiKey: process.env.YOUTUBE_API_KEY })
  // Search vectors (Gemini Embedding 2 on Vertex AI) only in the cloud; the demo uses its concept vectors.
  : createApp({ store, appToken, saveToken, workerToken, enqueueMetadata, embedder: cloud ? createEmbedder() : undefined, mock: !cloud });
app.listen(port, host, () => {
  const actualPort = app.address().port;
  console.log(`Local: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`);
  if (lan) {
    const addresses = Object.values(networkInterfaces()).flat()
      .filter((address) => address.family === 'IPv4' && !address.internal);
    const hosts = host === '0.0.0.0' ? addresses.map((address) => address.address) : [host];
    for (const address of hosts) console.log(`iPhone (同じWi-Fi): http://${address}:${actualPort}`);
    if (!process.env.APP_TOKEN) console.log(`ブラウザ用の今回のトークン: ${appToken}`);
    if (!process.env.SAVE_TOKEN) console.log(`ショートカット用の今回のトークン: ${saveToken}`);
  }
  if (!cloud && !worker) {
    const stopPipeline = startPipeline(store);
    app.on('close', stopPipeline);
  }
});
