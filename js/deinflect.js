// js/deinflect.js
// Yomitan-style deinflector: turns conjugated text (キモく, 食べさせられなかった,
// 行って, 勉強して) into candidate dictionary forms (キモい, 食べる, 行く, 勉強する).
// Candidates are only hypotheses; callers keep the ones that exist in a dictionary.

// Word types used to chain rules. A rule applies to the original text, or to an
// intermediate form whose type is one of the rule's `inTypes`.
//   v1: ichidan verb   v5: godan verb   vk: 来る   vs: する   adj: i-adjective
//   masu: ます-form     te: て/で-form (before auxiliaries like いる/しまう)

const GODAN = [
  // dict, i-stem, a-stem, e-stem, o-stem, te, ta
  ['う', 'い', 'わ', 'え', 'お', 'って', 'った'],
  ['く', 'き', 'か', 'け', 'こ', 'いて', 'いた'],
  ['ぐ', 'ぎ', 'が', 'げ', 'ご', 'いで', 'いだ'],
  ['す', 'し', 'さ', 'せ', 'そ', 'して', 'した'],
  ['つ', 'ち', 'た', 'て', 'と', 'って', 'った'],
  ['ぬ', 'に', 'な', 'ね', 'の', 'んで', 'んだ'],
  ['ぶ', 'び', 'ば', 'べ', 'ぼ', 'んで', 'んだ'],
  ['む', 'み', 'ま', 'め', 'も', 'んで', 'んだ'],
  ['る', 'り', 'ら', 'れ', 'ろ', 'って', 'った'],
];

const RULES = [];

/** Add a rule: text ending in `from` becomes `to`. Rare rules are tried last. */
function rule(from, to, inTypes, outType, reason, rare = false) {
  RULES.push({ from, to, inTypes, outType, reason, rare });
}

// --- Godan verbs ---------------------------------------------------------
for (const [u, i, a, e, o, te, ta] of GODAN) {
  rule(`${a}ない`, u, ['adj'], 'v5', 'negative');
  rule(`${a}ず`, u, [], 'v5', 'negative (ず)');
  rule(`${a}ん`, u, [], 'v5', 'negative (ん)');
  rule(`${i}ます`, u, ['masu'], 'v5', 'polite');
  rule(te, u, ['te'], 'v5', 'て-form');
  rule(ta, u, [], 'v5', 'past');
  rule(`${ta}ら`, u, [], 'v5', 'conditional (たら)');
  rule(`${ta}り`, u, [], 'v5', 'たり');
  rule(`${e}る`, u, ['v1'], 'v5', 'potential');
  rule(`${a}れる`, u, ['v1'], 'v5', 'passive');
  rule(`${a}せる`, u, ['v1'], 'v5', 'causative');
  rule(`${a}す`, u, ['v5'], 'v5', 'causative (short)');
  rule(`${o}う`, u, [], 'v5', 'volitional');
  rule(e, u, [], 'v5', 'imperative');
  rule(`${e}ば`, u, [], 'v5', 'conditional (ば)');
  rule(`${i}たい`, u, ['adj'], 'v5', 'want (たい)');
  rule(`${i}そう`, u, [], 'v5', 'seemingly (そう)');
  rule(`${i}ながら`, u, [], 'v5', 'while (ながら)');
  rule(`${i}すぎる`, u, ['v1'], 'v5', 'too much (すぎる)');
  rule(`${i}なさい`, u, [], 'v5', 'polite imperative');
  rule(i, u, [], 'v5', 'stem (連用形)');
  // 音便 stem before て/た that was split off (抜い|て, 読ん|で, 待っ|た).
  if (te.slice(0, -1) !== i) rule(te.slice(0, -1), u, [], 'v5', 'stem (音便)', true);
}
// 行く is irregular: 行って / 行った, not 行いて.
rule('行って', '行く', ['te'], 'v5', 'て-form');
rule('行った', '行く', [], 'v5', 'past');
rule('いって', 'いく', ['te'], 'v5', 'て-form');
rule('いった', 'いく', [], 'v5', 'past');

// --- Ichidan verbs -------------------------------------------------------
rule('ない', 'る', ['adj'], 'v1', 'negative');
rule('ず', 'る', [], 'v1', 'negative (ず)');
rule('ん', 'る', [], 'v1', 'negative (ん)');
rule('ます', 'る', ['masu'], 'v1', 'polite');
rule('て', 'る', ['te'], 'v1', 'て-form');
rule('た', 'る', [], 'v1', 'past');
rule('たら', 'る', [], 'v1', 'conditional (たら)');
rule('たり', 'る', [], 'v1', 'たり');
rule('られる', 'る', ['v1'], 'v1', 'potential/passive');
rule('れる', 'る', ['v1'], 'v1', 'potential (colloquial)');
rule('させる', 'る', ['v1'], 'v1', 'causative');
rule('よう', 'る', [], 'v1', 'volitional');
rule('ろ', 'る', [], 'v1', 'imperative');
rule('よ', 'る', [], 'v1', 'imperative');
rule('れば', 'る', [], 'v1', 'conditional (ば)');
rule('たい', 'る', ['adj'], 'v1', 'want (たい)');
rule('そう', 'る', [], 'v1', 'seemingly (そう)');
rule('ながら', 'る', [], 'v1', 'while (ながら)');
rule('すぎる', 'る', ['v1'], 'v1', 'too much (すぎる)');
rule('なさい', 'る', [], 'v1', 'polite imperative');
// Bare ichidan stems (食べ → 食べる, 見つめ → 見つめる), e.g. in compounds and 〜に行く.
for (const k of 'えけげせぜてでねへべぺめれいきぎしじちぢにひびぴみり') rule(k, `${k}る`, [], 'v1', 'stem (連用形)');

// --- 来る (kana and kanji) -----------------------------------------------
for (const [k, base] of [['来', '来る'], ['', 'くる']]) {
  const c = k || 'こ';
  const ki = k || 'き';
  const ku = k || 'く';
  rule(`${c}ない`, base, ['adj'], 'vk', 'negative');
  rule(`${ki}ます`, base, ['masu'], 'vk', 'polite');
  rule(`${ki}て`, base, ['te'], 'vk', 'て-form');
  rule(`${ki}た`, base, [], 'vk', 'past');
  rule(`${ki}たら`, base, [], 'vk', 'conditional (たら)');
  rule(`${c}られる`, base, ['v1'], 'vk', 'potential/passive');
  rule(`${c}れる`, base, ['v1'], 'vk', 'potential (colloquial)');
  rule(`${c}させる`, base, ['v1'], 'vk', 'causative');
  rule(`${c}よう`, base, [], 'vk', 'volitional');
  rule(`${c}い`, base, [], 'vk', 'imperative');
  rule(`${ku}れば`, base, [], 'vk', 'conditional (ば)');
  rule(`${ki}たい`, base, ['adj'], 'vk', 'want (たい)');
}

// --- する ---------------------------------------------------------------
rule('し', 'する', [], 'vs', 'stem (連用形)');
rule('来', '来る', [], 'vk', 'stem (連用形)');
rule('しない', 'する', ['adj'], 'vs', 'negative');
rule('せず', 'する', [], 'vs', 'negative (ず)');
rule('します', 'する', ['masu'], 'vs', 'polite');
rule('して', 'する', ['te'], 'vs', 'て-form');
rule('した', 'する', [], 'vs', 'past');
rule('したら', 'する', [], 'vs', 'conditional (たら)');
rule('したり', 'する', [], 'vs', 'たり');
rule('される', 'する', ['v1'], 'vs', 'passive');
rule('させる', 'する', ['v1'], 'vs', 'causative');
rule('しよう', 'する', [], 'vs', 'volitional');
rule('しろ', 'する', [], 'vs', 'imperative');
rule('せよ', 'する', [], 'vs', 'imperative');
rule('すれば', 'する', [], 'vs', 'conditional (ば)');
rule('したい', 'する', ['adj'], 'vs', 'want (たい)');
rule('できる', 'する', ['v1'], 'vs', 'potential');

// --- I-adjectives --------------------------------------------------------
rule('く', 'い', [], 'adj', 'adverbial');
rule('くて', 'い', ['te'], 'adj', 'て-form');
rule('かった', 'い', [], 'adj', 'past');
rule('くない', 'い', ['adj'], 'adj', 'negative');
rule('ければ', 'い', [], 'adj', 'conditional (ば)');
rule('かったら', 'い', [], 'adj', 'conditional (たら)');
rule('かろう', 'い', [], 'adj', 'volitional');
rule('さ', 'い', [], 'adj', 'noun (さ)');
rule('そう', 'い', [], 'adj', 'seemingly (そう)');
rule('すぎる', 'い', ['v1'], 'adj', 'too much (すぎる)');
rule('げ', 'い', [], 'adj', 'appearance (げ)');
rule('き', 'い', [], 'adj', 'attributive (き)', true);
rule('なきゃ', 'ない', [], 'adj', 'must (なきゃ)');
rule('なくちゃ', 'ない', [], 'adj', 'must (なくちゃ)');

// --- ます family → ます --------------------------------------------------
rule('ました', 'ます', [], 'masu', 'past');
rule('ません', 'ます', [], 'masu', 'negative');
rule('ませんでした', 'ます', [], 'masu', 'past negative');
rule('ましょう', 'ます', [], 'masu', 'volitional');
rule('まして', 'ます', [], 'masu', 'て-form');

// --- て-form auxiliaries → て --------------------------------------------
for (const [aux, outEnding, inTypes, reason] of [
  ['ている', 'て', ['v1'], 'progressive (ている)'],
  ['てる', 'て', ['v1'], 'progressive (てる)'],
  ['でいる', 'で', ['v1'], 'progressive (でいる)'],
  ['でる', 'で', ['v1'], 'progressive (でる)'],
  ['ておく', 'て', ['v5'], 'in advance (ておく)'],
  ['とく', 'て', ['v5'], 'in advance (とく)'],
  ['でおく', 'で', ['v5'], 'in advance (でおく)'],
  ['どく', 'で', ['v5'], 'in advance (どく)'],
  ['てしまう', 'て', ['v5'], 'completion (てしまう)'],
  ['でしまう', 'で', ['v5'], 'completion (でしまう)'],
  ['ちゃう', 'て', ['v5'], 'completion (ちゃう)'],
  ['じゃう', 'で', ['v5'], 'completion (じゃう)'],
  ['ちまう', 'て', ['v5'], 'completion (ちまう)'],
  ['てある', 'て', ['v5'], 'resulting state (てある)'],
  ['てくる', 'て', ['vk'], 'coming (てくる)'],
  ['ていく', 'て', ['v5'], 'going (ていく)'],
  ['てもらう', 'て', ['v5'], 'receiving (てもらう)'],
  ['てくれる', 'て', ['v1'], 'giving (てくれる)'],
  ['てあげる', 'て', ['v1'], 'giving (てあげる)'],
  ['てみる', 'て', ['v1'], 'trying (てみる)'],
]) {
  rule(aux, outEnding, inTypes, 'te', reason);
}
// で-forms of godan verbs ending in ぐ/ぬ/ぶ/む go through 'te' too.
rule('いで', 'ぐ', ['te'], 'v5', 'て-form');
rule('んで', 'ぬ', ['te'], 'v5', 'て-form');
rule('んで', 'ぶ', ['te'], 'v5', 'て-form');
rule('んで', 'む', ['te'], 'v5', 'て-form');

// Index rules by the last character of `from` for fast matching.
const RULES_BY_LAST = new Map();
for (const r of RULES) {
  const last = r.from.slice(-1);
  if (!RULES_BY_LAST.has(last)) RULES_BY_LAST.set(last, []);
  RULES_BY_LAST.get(last).push(r);
}

const MAX_DEPTH = 4;

/**
 * Candidate dictionary forms of `text`.
 * @param {string} text
 * @returns {Array<{term:string, type:string|null, reasons:string[]}>} the text itself first
 */
export function deinflect(text) {
  const results = [{ term: text, type: null, reasons: [], rare: false }];
  const seen = new Set([`${text}|`]);
  let frontier = results.slice();
  for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
    const next = [];
    for (const cur of frontier) {
      const rules = RULES_BY_LAST.get(cur.term.slice(-1));
      if (!rules) continue;
      for (const r of rules) {
        if (!cur.term.endsWith(r.from) || cur.term.length <= r.from.length - r.to.length) continue;
        if (cur.type === null ? false : !r.inTypes.includes(cur.type)) continue;
        if (cur.type === null && depth > 0) continue;
        const term = cur.term.slice(0, cur.term.length - r.from.length) + r.to;
        if (!term || term.length < 1) continue;
        const key = `${term}|${r.outType}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const cand = { term, type: r.outType, reasons: [r.reason, ...cur.reasons], rare: r.rare || !!cur.rare };
        results.push(cand);
        next.push(cand);
      }
    }
    frontier = next;
  }
  // Intermediate forms (ます / て) aren't dictionary words. Rare readings go last.
  const usable = results.filter((c) => c.type !== 'masu' && c.type !== 'te');
  return [...usable.filter((c) => !c.rare), ...usable.filter((c) => c.rare)];
}

/** Coarse part of speech for a deinflected type. */
export function typeToPos(type) {
  if (type === 'adj') return '形容詞';
  if (type === 'v1' || type === 'v5' || type === 'vk' || type === 'vs') return '動詞';
  return '名詞';
}

/**
 * Dictionary terms to try for a candidate: the candidate itself, plus the noun
 * for する-verbs (勉強する → 勉強) since dictionaries list those as nouns.
 */
export function termsToTry(candidate) {
  if (candidate.type === 'vs' && candidate.term.endsWith('する') && candidate.term.length > 2) {
    return [candidate.term, candidate.term.slice(0, -2)];
  }
  return [candidate.term];
}

// Part-of-speech labels (JMdict codes, Jitendex/Jisho words, Japanese) per type.
const TYPE_POS = {
  adj: /^(adj-i|adj-ix|i-adjective|adjective \(keiyoushi\)|形容詞)/i,
  v5: /^(v5|godan|godan verb|五段)/i,
  v1: /^(v1|ichidan|ichidan verb|一段)/i,
  vk: /^(vk|kuru verb|カ変)/i,
  vs: /^(vs|suru verb|noun or participle which takes the aux\. verb suru|サ変)/i,
};
const ANY_POS = /^(n\b|n-|noun|adj|adv|v[0-9a-z]|verb|exp|pn|pronoun|prt|particle|int|interjection|conj|aux|ctr|counter|pref|suf|cop|godan|ichidan|形容|名詞|動詞|副詞)/i;

/**
 * Whether a dictionary entry can be the dictionary form for a deinflection
 * type (e.g. キモく → キモい needs an i-adjective). Entries without any
 * recognisable part-of-speech labels are accepted.
 * @param {string[]} labels the entry's part-of-speech labels / tags
 * @param {string|null} type deinflection type (null = no conjugation)
 */
export function posAllowsType(labels, type) {
  if (!type) return true;
  const re = TYPE_POS[type];
  if (!re) return true;
  const list = labels.map((l) => String(l).trim()).filter(Boolean);
  if (!list.some((l) => ANY_POS.test(l))) return true;
  return list.some((l) => re.test(l));
}
