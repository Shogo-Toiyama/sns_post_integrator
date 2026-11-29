import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { startPipeline } from './pipeline.js';
import { createDemoStore, createSupabaseStore } from './store.js';

const lan = process.argv.includes('--lan');
const demo = lan || process.argv.includes('--demo');
const host = lan ? process.env.HOST || '0.0.0.0' : demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');

let store;
let appToken;
let saveToken;
if (demo) {
  const defaultFile = lan ? '.data/iphone-posts.json' : '.data/demo-posts.json';
  store = createDemoStore({ file: resolve(process.env.DEMO_DATA_FILE || defaultFile) });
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

const app = createApp({ store, appToken, saveToken });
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
  const stopPipeline = startPipeline(store);
  app.on('close', stopPipeline);
});
