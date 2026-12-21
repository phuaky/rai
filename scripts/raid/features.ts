export const LEXICAL_DIMS = 4096;
export const EMBEDDING_DIMS = 384;
export const CASCADE_DIMS = LEXICAL_DIMS + EMBEDDING_DIMS;

export const X_OPPORTUNITY_CUES =
  /\b(hiring|paid\s*pilot|we['’]?re\s+looking\s+for|apply\s+now|forward\s+deployed|fde\b|rolling\s+out|now\s+available|api\s+is\s+live|open\s+weights|outage|postmortem|cve-\d+)\b/i;

export const X_DOMAIN_SIGNAL_CUES =
  /\b(ai|ml|llms?|gpts?|chatgpt|codex|claude|opus|sonnet|haiku|fable|astra|gemini|ollama|qwen\w*|deepseek\w*|gemma\w*|llama\w*|phi|mistral|kimi|minimax|seedance|suno|kling|pika|luma|hailuo|sora|runway|midjourney|flux|comfyui|whisper|karpathy|grok|perplexity|cursor|copilot|windsurf|antigravity|langchain|langgraph|crewai|autogen|n8n|zapier|firecrawl|openclaw|clawdbot|anthropic\w*|openai|models?|transformers?|tokens?|inference|fine\s*tun\w*|embed(?:ding|dings|s)?|vectors?|rag|agents?|agentic|mcps?|sdks?|apis?|rpc|deploy\w*|ship(?:ped|ping|s)?|launch(?:ed|ing|es)?|releas(?:ed|ing|es)?|v\d+|open\s*source|oss|github|git|repos?|commits?|merges?|pr\b|pull\s*requests?|code|coded|coding|codebase|vibe\s*cod\w*|software|apps?|dev(?:elopers?|s)?|engineers?|engineering|architect(?:ure|s)?|startups?|saas|arr|mrr|revenue|valuation|funding|seed|series\s*[a-d]|yc|products?|ux|ui|figma|react|next\.?js|vue|svelte|node|bun|deno|python|rust|typescript|javascript|golang|swift|kotlin|docker|kubernetes|k8s|aws|gcp|azure|cloudflare|vercel|supabase|postgres\w*|sqlite\w*|redis|mongo\w*|sql|databases?|benchmarks?|latency|throughput|compute|gpus?|npus?|tpus?|cuda|metal|chips?|silicon|semiconductors?|diffusion|tts|stt|grounding|retrieval|prompts?|prompting|chain\s*of\s*thought|context\s*window|robots?|robotics?|humanoids?|autonom\w*|self\s*driv\w*|neural|machine\s*learn\w*|deep\s*learn\w*|reinforcement|founders?|ceos?|ctos?|coos?|co-?found\w*|bootstrap\w*|profits?|customers?|churn|retention|conversion|scale|scaling|pivots?|acquisitions?|ipos?|exits?|cap\s*table|equity|vest\w*|burn\s*rate|runway|market\s*fit|pmf|b2b|b2c|outbound|inbound|cold\s*email|sales|pipelines?|onboard\w*|pricing|freemium|enterprise|builders?|workflows?|state\s*machines?|harness\w*|cli|terminals?|rate\s*limits?|usage\s*limits?|billing|tier\s*limits?|macs?|macos|ios|android|linux|slack|vr|ar|gaussiansplatting|compilers?|kernels?|distributed|queues?|schemas?|migrations?|replicas?|simd|hnsw)\b/i;

export function hasXDomainSignalCue(text?: string, quotedText?: string, cardText?: string): boolean {
  const combined = [text || '', quotedText || '', cardText || ''].join(' ');
  return X_DOMAIN_SIGNAL_CUES.test(combined) || X_OPPORTUNITY_CUES.test(combined);
}

export interface FeatureInput {
  text?: string;
  title?: string;
  author?: string;
  channel?: string;
  media?: string;
  mediaType?: string;
}

export function fnv1a(str: string, dims = LEXICAL_DIMS): { hash: number; idx: number; sign: 1 | -1 } {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h = h >>> 0;
  const idx = 1 + (h % (dims - 1));
  const sign = ((h >>> 16) & 1) ? -1 : 1;
  return { hash: h, idx, sign };
}

export function buildSparseBuckets(
  input: FeatureInput | string,
  dims = LEXICAL_DIMS,
): { raw: string; buckets: Map<number, number> } {
  const obj: FeatureInput = typeof input === 'string' ? { text: input } : (input || {});
  const raw = String(obj.text !== undefined ? obj.text : (obj.title || ''));
  const lower = raw.toLowerCase();
  const buckets = new Map<number, number>();

  const addFeature = (feat: string, weight: number) => {
    const h = fnv1a(feat, dims);
    buckets.set(h.idx, (buckets.get(h.idx) || 0) + h.sign * weight);
  };

  const words = lower.match(/[a-z0-9_.$%+-]{2,}/g) || [];
  if (words.length > 0) {
    const uniCounts = new Map<string, number>();
    for (let i = 0; i < words.length; i++) {
      const uk = 'w:' + words[i].slice(0, 24);
      uniCounts.set(uk, (uniCounts.get(uk) || 0) + 1);
    }
    for (const [uk, count] of uniCounts) {
      addFeature(uk, 1 + Math.log(count));
    }

    if (words.length > 1) {
      const biCounts = new Map<string, number>();
      for (let j = 0; j < words.length - 1; j++) {
        const bk = 'b:' + words[j].slice(0, 20) + '_' + words[j + 1].slice(0, 20);
        biCounts.set(bk, (biCounts.get(bk) || 0) + 1);
      }
      for (const [bk, count] of biCounts) {
        addFeature(bk, 1 + Math.log(count));
      }
    }
  }

  const authorOrChannel = String(obj.author || obj.channel || '').toLowerCase().trim();
  if (authorOrChannel) {
    addFeature('auth:' + authorOrChannel, 1.8);
  }

  const media = String(obj.mediaType || obj.media || '').toLowerCase().trim();
  if (media) {
    addFeature('med:' + media, 1.0);
  }

  if (/\?/.test(raw)) addFeature('st:q', 0.8);
  if (/https?:\/\/|\[card\]/i.test(raw)) addFeature('st:link', 1.0);
  if (/\[quoted\]/i.test(raw)) addFeature('st:quote', 0.8);
  if (/\b\d+(\.\d+)?(%|x|ms|gb|mb|b|m|k|\$)\b/i.test(raw)) addFeature('st:metric', 1.2);

  let normSq = 0;
  for (const val of buckets.values()) {
    normSq += val * val;
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (const [idx, val] of buckets) {
      buckets.set(idx, val * invNorm);
    }
  }

  return { raw, buckets };
}

export function extractLexicalFeatures(input: FeatureInput | string, dims = LEXICAL_DIMS): Float32Array {
  const out = new Float32Array(dims);
  out[0] = 1.0;
  const { buckets } = buildSparseBuckets(input, dims);
  for (const [idx, val] of buckets) {
    out[idx] = val;
  }
  return out;
}

export function normalizeDense(vec: ArrayLike<number> | null | undefined, dims = EMBEDDING_DIMS): Float32Array {
  const out = new Float32Array(dims);
  if (!vec || vec.length !== dims) return out;
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) return new Float32Array(dims);
    out[i] = v;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dims; i++) out[i] *= inv;
  }
  return out;
}

export function extractCascadeFeatures(
  input: FeatureInput | string,
  embedding?: ArrayLike<number> | null,
  lexicalDims = LEXICAL_DIMS,
  embeddingDims = EMBEDDING_DIMS,
): Float32Array {
  const out = new Float32Array(lexicalDims + embeddingDims);
  out[0] = 1.0;
  const { buckets } = buildSparseBuckets(input, lexicalDims);
  for (const [idx, val] of buckets) {
    out[idx] = val;
  }
  if (embedding && embedding.length === embeddingDims) {
    const normEmb = normalizeDense(embedding, embeddingDims);
    out.set(normEmb, lexicalDims);
  }
  return out;
}

export function sigmoid(z: number): number {
  if (z >= 35) return 1;
  if (z <= -35) return 0;
  return 1 / (1 + Math.exp(-z));
}

export function logit(p: number): number {
  const clamped = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(clamped / (1 - clamped));
}

export function encodeBase64Float32(arr: Float32Array): string {
  const buf = new ArrayBuffer(arr.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < arr.length; i++) {
    view.setFloat32(i * 4, arr[i], true); // explicit little-endian
  }
  return Buffer.from(buf).toString('base64');
}

export function decodeBase64Float32(b64: string): Float32Array {
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength % 4 !== 0) {
    throw new Error(`Invalid Float32 base64 byte length: ${bytes.byteLength}`);
  }
  const len = bytes.byteLength / 4;
  const out = new Float32Array(len);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < len; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export function normalizeLeakageText(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function embeddingInputFor(platform: 'x' | 'youtube', input: FeatureInput): string {
  if (platform === 'youtube') {
    const title = String(input.title !== undefined ? input.title : (input.text || '')).trim();
    const channel = String(input.channel || input.author || '').trim();
    return channel ? `${title} — ${channel}` : title;
  }
  const text = String(input.text !== undefined ? input.text : (input.title || '')).trim();
  if (text) return text;
  const author = String(input.author || '').trim();
  return author ? `@${author}` : '';
}
