import { createHash } from 'node:crypto';

const sources = [
  ['YouTube', ['youtube.com', 'youtu.be', 'youtube-nocookie.com']],
  ['X', ['x.com', 'twitter.com', 't.co']],
  ['Instagram', ['instagram.com', 'instagr.am']],
  ['Threads', ['threads.com', 'threads.net']],
  ['TikTok', ['tiktok.com']],
  ['Facebook', ['facebook.com', 'fb.watch']],
  ['LinkedIn', ['linkedin.com', 'lnkd.in']],
  ['Truth Social', ['truthsocial.com']],
];

const samples = [
  {
    topics: ['動物・ペット'],
    video_summary: '白い猫が台所の蛇口に顔を近づけ、流れる水を飲もうとする動画。水は口の手前で頭にかかり、猫は何度も首を振りながら挑戦を続ける。最後はびしょ濡れの顔でカメラを見つめる、ペットのかわいいハプニング映像。',
    title: '蛇口の水を飲みたい猫',
    summary: '蛇口に顔を近づけた猫。流れる水は口の手前で頭にかかってしまいます。',
    transcript: 'あれ、水が飲みたいの？ 頭がびしょびしょだよ。',
    scene: '猫が水を飲もうとして蛇口に頭を近づける。水が頭にかかって口に届かない。',
    thumbnail: '/thumbnails/cat.jpg',
  },
  {
    topics: ['料理・レシピ'],
    video_summary: '黒いフライパンに餃子を並べ、水を入れてふたをし、蒸し焼きにする手順を見せるレシピ動画。最後にごま油を回しかけ、底がきつね色にパリッと焼き上がった羽根つき餃子を皿に返して完成させる。',
    title: 'フライパンで焼くパリパリ餃子',
    summary: '餃子を並べて蒸し焼きにし、最後にふたを外して底をカリッと仕上げます。',
    transcript: '水を入れてふたをします。水がなくなったら、最後にごま油を回しかけます。',
    scene: '黒いフライパンに餃子が並び、焼き目がついた皮がきつね色になる。',
    thumbnail: '/thumbnails/food.jpg',
  },
  {
    topics: ['旅行・観光地', '自然・風景'],
    video_summary: '紅葉に色づいた木々の間を抜け、青い湖のほとりを小さなローカル線の電車がゆっくり走る風景映像。朝の光が湖面に反射し、秋の旅行先として人気の湖畔の景色が続く。',
    title: '湖畔を走る朝のローカル線',
    summary: '木々が色づく湖畔を、小さな電車がゆっくりと通り過ぎます。',
    transcript: null,
    scene: '紅葉した木々の間を抜け、青い湖のそばを電車が横切る。',
    thumbnail: '/thumbnails/travel.jpg',
  },
];

const concepts = [
  /猫|ねこ|ネコ|子猫|kitten|\bcat\b/iu,
  /蛇口|水道|faucet|\btap\b/iu,
  /かか[るっ]|濡れ|びしょ|浴び|splash|\bwet\b/iu,
  /飲[みむもめ]|口に届|喉|drink|thirst/iu,
  /餃子|ギョーザ|ぎょうざ|gyoza|dumpling/iu,
  /料理|レシピ|調理|自炊|cooking|recipe/iu,
  /焼[くき]|パリパリ|カリ[ッっ]|蒸し|crispy/iu,
  /電車|列車|鉄道|ローカル線|train|railway/iu,
  /湖|湖畔|水辺|lake/iu,
  /紅葉|秋|autumn|foliage/iu,
  /旅行|旅先|観光|散歩|travel|trip/iu,
  /動物|ペット|animal|\bpet\b/iu,
];

export function platformFor(hostname) {
  const host = hostname.replace(/\.$/, '');
  return sources.find(([, domains]) => domains.some((domain) => (
    host === domain || host.endsWith(`.${domain}`)
  )))?.[0] ?? 'ウェブ';
}

export function normalizeText(text) {
  return text.normalize('NFKC').toLowerCase();
}

export function mockEmbedding(text) {
  const normalized = normalizeText(text);
  const values = concepts.map((pattern) => Number(pattern.test(normalized)));
  const length = Math.hypot(...values) || 1;
  return values.map((value) => value / length);
}

export function buildMockPost(link) {
  const url = new URL(link.url);
  const youtube = platformFor(url.hostname) === 'YouTube';
  const parts = url.pathname.split('/').filter(Boolean);
  const videoId = youtube ? url.searchParams.get('v') ?? parts.at(-1) : null;
  const contentKey = videoId ?? `${url.origin}${url.pathname}`;
  const example = videoId === 'J---aiyznGQ' || /keyboardcat|\bcat\b|kitten/i.test(url.pathname)
    ? samples[0]
    : samples[createHash('sha256').update(contentKey).digest()[0] % samples.length];
  return mockAnalysis(example);
}

function mockAnalysis(example) {
  return {
    ...example,
    embedding: mockEmbedding([example.title, example.summary, example.transcript, example.scene, ...example.topics].join(' ')),
    processed_at: new Date().toISOString(),
    processing_status: 'ready',
  };
}

export function buildDemoPosts(now = new Date()) {
  const entries = [
    [0, 'Instagram', 0], [0, 'YouTube', 1],
    [1, 'TikTok', 2], [1, 'Threads', 0],
    [4, 'Instagram', 1],
    [9, 'YouTube', 2], [9, 'TikTok', 0], [9, 'Facebook', 1], [9, 'X', 2], [9, 'LinkedIn', 0],
    [10, 'Threads', 1],
    [null, 'YouTube', 2],
  ];

  return entries.map(([daysAgo, platform, sample], index) => {
    const savedAt = daysAgo === null ? new Date(now.getFullYear() - 1, 0, 4, 12) : new Date(now);
    if (daysAgo !== null) savedAt.setDate(savedAt.getDate() - daysAgo);
    const id = `demo-${index + 1}`;
    return {
      ...mockAnalysis(samples[sample]),
      id,
      url: `https://example.test/${id}`,
      hostname: 'example.test',
      platform,
      created_at: savedAt.toISOString(),
    };
  });
}

export function startPipeline(store, interval = 1500) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const batch = await store.pending();
      for (const link of batch) {
        let result;
        try {
          result = buildMockPost(link);
        } catch {
          result = { processing_status: 'failed', processed_at: new Date().toISOString() };
        }
        await store.finish(link.id, result);
      }
    } catch (error) {
      console.error('Pipeline:', error.message);
    } finally {
      running = false;
    }
  }, interval);
  timer.unref();
  return () => clearInterval(timer);
}
