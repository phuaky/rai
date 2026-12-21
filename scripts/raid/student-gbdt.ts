/**
 * Cascade student: stacked linear views + semantic prototypes -> compact GBDT.
 *
 * Everything here is inference. Training lives in scripts/train-student.ts.
 * An item costs one 384-d all-minilm vector plus well under 1 ms of plain TypeScript.
 */
import {
  EMBEDDING_DIMS,
  X_OPPORTUNITY_CUES,
  decodeBase64Float32,
  fnv1a,
  sigmoid,
} from './features';

export type Platform = 'x' | 'youtube';

export interface StudentInput {
  text: string;
  authorOrChannel: string;
  media: string;
}

/** Sparse L2-normalised vector. Index 0 is the bias and is not stored. */
export interface Sparse {
  idx: Int32Array;
  val: Float32Array;
}

function toSparse(map: Map<number, number>): Sparse {
  const idx = new Int32Array(map.size);
  const val = new Float32Array(map.size);
  let normSq = 0;
  for (const v of map.values()) normSq += v * v;
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  let i = 0;
  for (const [k, v] of map) {
    idx[i] = k;
    val[i++] = v * inv;
  }
  return { idx, val };
}

/**
 * Word uni/bigrams. Deliberately carries no X author token: future traffic has unseen authors, and a
 * memorised handle is a shortcut that stops working there. YouTube keeps the channel, whose words are
 * also emitted as tokens so an unseen "<Artist> - Topic" channel still generalises.
 */
export function wordSparse(platform: Platform, input: StudentInput, dims: number): Sparse {
  const map = new Map<number, number>();
  const add = (feat: string, w: number) => {
    const h = fnv1a(feat, dims);
    map.set(h.idx, (map.get(h.idx) || 0) + h.sign * w);
  };
  const words = input.text.toLowerCase().match(/[a-z0-9_.$%+-]{2,}/g) || [];
  const counts = new Map<string, number>();
  for (let i = 0; i < words.length; i++) {
    const a = words[i].slice(0, 24);
    counts.set('w:' + a, (counts.get('w:' + a) || 0) + 1);
    if (i + 1 < words.length) {
      const bk = 'b:' + words[i].slice(0, 20) + '_' + words[i + 1].slice(0, 20);
      counts.set(bk, (counts.get(bk) || 0) + 1);
    }
  }
  for (const [k, c] of counts) add(k, 1 + Math.log(c));
  if (platform === 'youtube' && input.authorOrChannel) {
    const ch = input.authorOrChannel.toLowerCase();
    add('auth:' + ch, 1.8);
    for (const w of ch.match(/[a-z0-9]{2,}/g) || []) add('cw:' + w, 1);
  }
  if (input.media) add('med:' + input.media, 1);
  return toSparse(map);
}

/** Case-preserving-ish character 3-4 grams: shouting, emoji, arrows and list furniture survive. */
export function charSparse(input: StudentInput, dims: number): Sparse {
  const map = new Map<number, number>();
  const s = ' ' + input.text.slice(0, 600)
    .replace(/https?:\/\/\S+/g, ' \u0001 ')
    .replace(/\d/g, '0')
    .replace(/[A-Z]{3,}/g, (m) => '\u0002' + m.toLowerCase())
    .toLowerCase()
    .replace(/\n/g, '\u0003')
    .replace(/[ \t]+/g, ' ') + ' ';
  // FNV-1a over char codes, inline: the same buckets as fnv1a(gram) without allocating every substring.
  const counts = new Map<number, number>();
  for (let i = 0; i + 3 <= s.length; i++) {
    let h = 2166136261;
    for (let j = 0; j < 4 && i + j < s.length; j++) {
      h = Math.imul(h ^ s.charCodeAt(i + j), 16777619);
      if (j >= 2) counts.set(h >>> 0, (counts.get(h >>> 0) || 0) + 1);
    }
  }
  for (const [h, c] of counts) {
    const idx = 1 + (h % (dims - 1));
    map.set(idx, (map.get(idx) || 0) + ((h >>> 16) & 1 ? -1 : 1) * (1 + Math.log(c)));
  }
  return toSparse(map);
}

const count = (s: string, re: RegExp) => (s.match(re) || []).length;

const TECH = /\b(ai|llms?|gpt|claude|codex|openai|anthropic|gemini|agents?|agentic|mcp|model|models|inference|gpu|cuda|rust|typescript|python|api|sdk|cli|repo|github|compiler|kernel|database|postgres|sqlite|benchmark|evals?|latency|tokens?|context window|fine-?tun\w+|rag|embedding|transformer|diffusion|robot\w*|chips?|startup|founder|saas|yc|open[- ]?source\w*)\b/gi;
const BIZ = /\b(revenue|arr|mrr|funding|raised|seed|series [abc]|valuation|customers?|pricing|churn|gtm|sales|enterprise|pilot|acquir\w+|ipo|hiring|founders?)\b/gi;
const BAIT = /\b(bookmark|retweet|follow me|comment|dm me|link in bio|insane|wild|crazy|mind[- ]?blow\w*|game[- ]?changer|nobody|no one|everyone|secret|free course|newsletter|giveaway|thread|here'?s (?:how|why|what)|you need to|stop (?:using|doing)|literally|just (?:dropped|killed|changed)|this guy|breaking|must (?:read|watch)|steal|cheat ?code|playbook|masterclass|subscribe|join)\b/gi;
const RELEASE = /\b(introducing|launch\w*|releas\w+|shipp\w+|now available|rolling out|announc\w+|v\d+(?:\.\d+)+|changelog|preview|beta|open weights)\b/gi;
const FIRST = /\b(i|i'm|i've|we|we're|we've|my|our)\b/gi;
const METHOD = /\b(built|build|tested|measured|implement\w*|found|learned|wrote|fixed|deploy\w*|migrat\w+|optimi[sz]\w+|refactor\w*|debug\w*|ran|using)\b/gi;
const LIFE = /\b(love|life|girl|guys?|wife|husband|kids?|mom|dad|gym|food|dinner|coffee|sleep|happy|sad|birthday|football|match|goal|game|team|movie|song|music|travel|city|police|war|president|trump|election|government|bitcoin|btc|crypto|eth|solana|memecoin)\b/gi;

export const STRUCT_X = [
  'logChars', 'words', 'avgWordLen', 'upperRatio', 'digits', 'metric', 'url', 'code', 'ghArxiv', 'quoted', 'card',
  'image', 'video', 'question', 'exclaim', 'newlines', 'bullets', 'emoji', 'mentions', 'arrows',
  'tech', 'biz', 'bait', 'release', 'first', 'method', 'life', 'opportunity', 'avgLineLen', 'startsShout',
];

const MUSIC = /\b(official|video|audio|lyrics?|mv|m\/v|ft\.?|feat\.?|remix|cover|live|acoustic|album|ep|mix|playlist|karaoke|instrumental|concert|session|visualizer|soundtrack|ost|lofi|lo-fi|piano|guitar)\b/gi;
const MOTIV = /\b(motivation\w*|discipline|mindset|success|focus|speech|stoic\w*|david goggins|jocko|grind|habits?|productiv\w+)\b/gi;
const DISTRACT = /\b(funny|prank|challenge|reaction|reacts?|drama|gaming|gameplay|highlights?|trailer|episode|vlog|news|shorts?|fails?|memes?|comedy|stream\w*|podcast|explained|exposed|worst|craziest|i tried|vs)\b/gi;

export const STRUCT_YT = [
  'logChars', 'words', 'avgWordLen', 'upperRatio', 'digits', 'dash', 'pipe', 'parens', 'question', 'exclaim',
  'music', 'motiv', 'distract', 'tech', 'biz', 'bait', 'method', 'first', 'life', 'topicChannel', 'vevoChannel',
  'channelWords', 'channelInTitle', 'nonAscii', 'hashtags',
];

export function structuralFeatures(platform: Platform, input: StudentInput): number[] {
  const t = input.text;
  const words = t.match(/\S+/g) || [];
  const letters = count(t, /[A-Za-z]/g);
  const upper = count(t, /[A-Z]/g);
  const base = [
    Math.log1p(t.length), Math.log1p(words.length), words.length ? t.length / words.length : 0,
    letters ? upper / letters : 0, count(t, /\d/g),
  ];
  if (platform === 'youtube') {
    const ch = input.authorOrChannel;
    return [
      ...base, +/ [-–—] /.test(t), count(t, /\|/g), count(t, /[([]/g), +/\?/.test(t), count(t, /!/g),
      count(t, MUSIC), count(t, MOTIV), count(t, DISTRACT), count(t, TECH), count(t, BIZ), count(t, BAIT), count(t, METHOD),
      count(t, FIRST), count(t, LIFE), +/ - topic$/i.test(ch), +/vevo$/i.test(ch), count(ch, /\S+/g),
      ch ? +t.toLowerCase().includes(ch.toLowerCase().replace(/ - topic$/, '')) : 0,
      t.length ? count(t, /[^\x00-\x7f]/g) / t.length : 0, count(t, /#\w/g),
    ];
  }
  const lines = t.split('\n').filter((l) => l.trim());
  return [
    ...base, count(t, /\b\d+(\.\d+)?(%|x|ms|gb|mb|b|m|k)\b|\$\d/gi), count(t, /https?:\/\//gi),
    +/`|\b(function|const|npm|pip|curl|git)\b|=>|\(\)/.test(t), +/github\.com|arxiv|huggingface/i.test(t),
    +/\[quoted\]/i.test(t), +/\[card\]/i.test(t), +/image/.test(input.media), +/video/.test(input.media),
    count(t, /\?/g), count(t, /!/g), count(t, /\n/g), count(t, /^\s*(?:[-•>*→]|\d+[.)])/gm),
    count(t, /\p{Extended_Pictographic}/gu), count(t, /@\w/g), count(t, /[→↓⬇👇]/gu),
    count(t, TECH), count(t, BIZ), count(t, BAIT), count(t, RELEASE), count(t, FIRST), count(t, METHOD), count(t, LIFE),
    +X_OPPORTUNITY_CUES.test(t), lines.length ? t.length / lines.length : 0, +/^[A-Z0-9 ,.'’:!?-]{16,}/.test(t),
  ];
}

// --- Compact GBDT ------------------------------------------------------------------------------

/** Complete binary trees of one depth. A node with no useful split stores +Infinity, so all rows go left. */
export interface Gbdt {
  base: number;
  depth: number;
  trees: number;
  feat: Int16Array; // trees * (2^depth - 1)
  thr: Float32Array; // go right when x > thr
  leaf: Float32Array; // trees * 2^depth
}

export function gbdtLogit(m: Gbdt, x: ArrayLike<number>): number {
  const nodes = (1 << m.depth) - 1;
  const leaves = 1 << m.depth;
  let z = m.base;
  for (let t = 0; t < m.trees; t++) {
    const off = t * nodes;
    let n = 0;
    for (let d = 0; d < m.depth; d++) n = 2 * n + 1 + (x[m.feat[off + n]] > m.thr[off + n] ? 1 : 0);
    z += m.leaf[t * leaves + n - nodes];
  }
  return z;
}

// --- Stacked model -----------------------------------------------------------------------------

export interface Linear {
  bias: number;
  w: Float32Array;
}

export interface LevelOne {
  linears: Record<string, Linear>; // name prefix picks the view: lex* | char* | dense*
  protos: Record<string, Float32Array>; // unit centroids
}

export interface PlatformModel {
  lexDims: number;
  charDims: number;
  l1: LevelOne;
  featureNames: string[];
  heads: { truth: Gbdt; teacher: Gbdt };
  /** p = sigmoid(truthWeight * truthLogit + (1 - truthWeight) * teacherLogit) */
  truthWeight: number;
  threshold: number;
  band: [number, number];
}

export const sparseLogit = (m: Linear, s: Sparse) => {
  let z = m.bias;
  for (let k = 0; k < s.idx.length; k++) z += m.w[s.idx[k]] * s.val[k];
  return z;
};

export const dot = (a: Float32Array, b: Float32Array) => {
  let z = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) z += a[i] * b[i];
  return z;
};

export interface Views {
  word: Sparse;
  char: Sparse;
  dense: Float32Array;
  struct: number[];
}

export function buildViews(p: Platform, input: StudentInput, dense: Float32Array, lexDims: number, charDims: number): Views {
  return {
    word: wordSparse(p, input, lexDims),
    char: charSparse(input, charDims),
    dense,
    struct: structuralFeatures(p, input),
  };
}

export const l1Names = (l1: LevelOne) => ({ linears: Object.keys(l1.linears).sort(), protos: Object.keys(l1.protos).sort() });

export function featureNamesFor(p: Platform, l1: LevelOne): string[] {
  const n = l1Names(l1);
  return [...n.linears, ...n.protos, 'denseGap', 'lexGap', 'protoGap', 'l1Min', 'l1Max', 'l1Mean', ...(p === 'x' ? STRUCT_X : STRUCT_YT)];
}

/** Level-2 input row. The column order is featureNamesFor(). */
export function levelTwoRow(v: Views, l1: LevelOne): Float32Array {
  const n = l1Names(l1);
  const z: Record<string, number> = {};
  const row: number[] = [];
  let lo = Infinity;
  let hi = -Infinity;
  let sum = 0;
  for (const k of n.linears) {
    const m = l1.linears[k];
    const s = k.startsWith('dense') ? m.bias + dot(m.w, v.dense) : sparseLogit(m, k.startsWith('lex') ? v.word : v.char);
    z[k] = s;
    row.push(s);
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
    sum += s;
  }
  for (const k of n.protos) row.push((z[k] = dot(l1.protos[k], v.dense)));
  row.push((z.denseTruth ?? 0) - (z.denseTeacher ?? 0), (z.lexTruth ?? 0) - (z.lexTeacher ?? 0), (z.protoPos ?? 0) - (z.protoNeg ?? 0));
  row.push(lo, hi, sum / n.linears.length, ...v.struct);
  return Float32Array.from(row);
}

export function scorePlatform(m: PlatformModel, p: Platform, input: StudentInput, dense: Float32Array): number {
  const row = levelTwoRow(buildViews(p, input, dense, m.lexDims, m.charDims), m.l1);
  return sigmoid(m.truthWeight * gbdtLogit(m.heads.truth, row) + (1 - m.truthWeight) * gbdtLogit(m.heads.teacher, row));
}

// --- Serialisation -----------------------------------------------------------------------------

const b64 = (a: Float32Array | Int16Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
const unb64f = decodeBase64Float32;
const unb64i = (s: string) => {
  const b = Buffer.from(s, 'base64');
  return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const mapObj = <A, B>(o: Record<string, A>, f: (a: A) => B) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));

export function serializeModel(m: PlatformModel): any {
  const g = (t: Gbdt) => ({ base: t.base, depth: t.depth, trees: t.trees, feat: b64(t.feat), thr: b64(t.thr), leaf: b64(t.leaf) });
  return {
    lexDims: m.lexDims, charDims: m.charDims, truthWeight: m.truthWeight, threshold: m.threshold, band: m.band,
    featureNames: m.featureNames,
    linears: mapObj(m.l1.linears, (l) => ({ bias: l.bias, w: b64(l.w) })),
    protos: mapObj(m.l1.protos, b64),
    heads: { truth: g(m.heads.truth), teacher: g(m.heads.teacher) },
  };
}

export function deserializeModel(p: Platform, r: any): PlatformModel {
  const g = (t: any): Gbdt => {
    const m = { base: t.base, depth: t.depth, trees: t.trees, feat: unb64i(t.feat), thr: unb64f(t.thr), leaf: unb64f(t.leaf) };
    const nodes = t.trees * ((1 << t.depth) - 1);
    if (m.feat.length !== nodes || m.thr.length !== nodes || m.leaf.length !== t.trees << t.depth) throw new Error('malformed GBDT');
    return m;
  };
  const l1: LevelOne = {
    linears: mapObj(r.linears, (l: any) => ({ bias: l.bias, w: unb64f(l.w) })), protos: mapObj(r.protos, (s: any) => unb64f(s)),
  };
  const names = featureNamesFor(p, l1);
  if (JSON.stringify(names) !== JSON.stringify(r.featureNames)) throw new Error(`${p} feature layout does not match this code`);
  return {
    lexDims: r.lexDims, charDims: r.charDims, l1, featureNames: names, heads: { truth: g(r.heads.truth), teacher: g(r.heads.teacher) },
    truthWeight: r.truthWeight, threshold: r.threshold, band: r.band,
  };
}

export interface GbdtBundle {
  x: PlatformModel;
  youtube: PlatformModel;
}

export const GBDT_KIND = 'rai-gbdt-student';
export const isGbdtBundle = (raw: any): boolean => raw?.kind === GBDT_KIND;

/** Takes parsed JSON, not a path. */
export function loadGbdtBundle(raw: any): GbdtBundle {
  if (!isGbdtBundle(raw) || raw.version !== 1) throw new Error('not a version 1 GBDT student bundle');
  return { x: deserializeModel('x', raw.x), youtube: deserializeModel('youtube', raw.youtube) };
}
