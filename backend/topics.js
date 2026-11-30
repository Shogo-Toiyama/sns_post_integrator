// Video topics: the analyzer picks 1-3 detailed categories per post (stored as `topics`);
// the app filters by the larger groups below. Change the grouping here without re-analyzing.
// The detailed list must match video-analyzer/prompts/categories.txt (checked by a test).
export const TOPIC_GROUPS = [
  ['ニュース・社会', ['ニュース・時事', '政治・社会', '経済・お金・投資', '事故・災害・ハプニング']],
  ['テック・科学', ['テクノロジー・AI', 'ガジェット・製品紹介', '科学・宇宙', '乗り物・メカ']],
  ['仕事・学び', ['ビジネス・仕事術', '教育・学び', '歴史・文化']],
  ['食', ['料理・レシピ', 'グルメ・お店']],
  ['おでかけ・自然', ['旅行・観光地', '自然・風景']],
  ['暮らし・健康', ['健康・医療', '運動・フィットネス', '暮らしの知恵・家事', 'DIY・ものづくり', '住まい・インテリア', '子育て・家族', 'ファッション・美容']],
  ['スポーツ・エンタメ', ['スポーツ', 'お笑い・ネタ', '感動・癒やし', '動物・ペット', '音楽', '映画・アニメ・ゲーム', 'アート・デザイン']],
  ['その他', ['その他']],
];

export const CATEGORIES = TOPIC_GROUPS.flatMap(([, categories]) => categories);
const groupOf = new Map(TOPIC_GROUPS.flatMap(([group, categories]) => categories.map((category) => [category, group])));

/** The detailed categories of a post that the app knows (unknown ones are dropped). */
export function categoriesOf(post) {
  return Array.isArray(post.topics) ? post.topics.filter((topic) => groupOf.has(topic)) : [];
}

/** The groups a post belongs to, in the order of TOPIC_GROUPS. */
export function groupsOf(post) {
  const groups = new Set(categoriesOf(post).map((category) => groupOf.get(category)));
  return TOPIC_GROUPS.map(([group]) => group).filter((group) => groups.has(group));
}
