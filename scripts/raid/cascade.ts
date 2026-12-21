import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  CASCADE_DIMS,
  EMBEDDING_DIMS,
  LEXICAL_DIMS,
  X_OPPORTUNITY_CUES,
  buildSparseBuckets,
  decodeBase64Float32,
  embeddingInputFor,
  hasXDomainSignalCue,
  normalizeDense,
  sigmoid,
} from './features';
import { ROOT, RaidDb, sha256, type UpsertItemInput } from './db';
import { isGbdtBundle, loadGbdtBundle, scorePlatform, type PlatformModel, type StudentInput } from './student-gbdt';

const require = createRequire(import.meta.url);
const prompts = require('./prompts.js');
const L = require('../../benchmarks/load-extension.js');

export const DEFAULT_OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
export const DEFAULT_EMBED_MODEL = 'all-minilm:latest';
export const DEFAULT_LLM_MODEL = prompts.DEFAULT_MODEL.x;
export const DEFAULT_STUDENT_WEIGHTS_PATH = join(ROOT, 'data/raid-student-weights.json');

export interface PlatformStudentModel {
  weights: Float32Array;
  hasDense: boolean;
  threshold: number;
  band: [number, number];
  /** When set, this GBDT stack scores the item and `weights` is empty. */
  gbdt?: PlatformModel;
}

export interface StudentBundle {
  x: PlatformStudentModel;
  youtube: PlatformStudentModel;
  weightsId?: string;
}

export interface DecideRequest {
  platform?: string;
  id?: string;
  tweetId?: string;
  videoId?: string;
  text?: string;
  title?: string;
  author?: string;
  channel?: string;
  media?: string;
  mediaType?: string;
  quotedText?: string;
  cardText?: string;
  url?: string;
  embedding?: number[] | Float32Array;
  fastOnly?: boolean;
  model?: string;
}

export interface DecideResponse {
  prediction?: 'signal' | 'noise';
  category?: 'music' | 'motivational' | 'useful' | 'distraction';
  decision?: 'shown' | 'hidden' | 'kept' | 'blurred';
  confidence: number;
  reason: string;
  source: string;
  studentProb?: number;
  escalate?: boolean;
  embedding?: number[];
  _model?: string;
  _raw?: string;
  _ms: number;
}

export interface CascadeOptions {
  db?: RaidDb;
  studentWeightsPath?: string;
  studentBundle?: StudentBundle;
  ollamaUrl?: string;
  embedModel?: string;
  llmModel?: string;
  embedFn?: (input: string, platform: 'x' | 'youtube') => Promise<Float32Array | null>;
  llmFn?: (
    platform: 'x' | 'youtube',
    req: { id?: string; text: string; title: string; author: string; channel: string; media: string },
  ) => Promise<{ prediction?: 'signal' | 'noise'; category?: string; confidence: number; reason?: string; _model?: string }>;
}

function escalateOnlyBundle(): StudentBundle {
  const model = (): PlatformStudentModel => ({
    weights: new Float32Array(CASCADE_DIMS),
    hasDense: true,
    threshold: 0.5,
    band: [0, 1],
  });
  return { x: model(), youtube: model(), weightsId: 'escalate-only' };
}

function assertUsable(platform: string, m: PlatformStudentModel) {
  if (!m.gbdt && m.weights.length !== CASCADE_DIMS && m.weights.length !== LEXICAL_DIMS) {
    throw new Error(`${platform} weights are ${m.weights.length}-d`);
  }
  if (!m.weights.every(Number.isFinite)) throw new Error(`${platform} weights are not finite`);
  if (!Number.isFinite(m.threshold)) throw new Error(`${platform} threshold is not a number`);
  if (!Array.isArray(m.band) || m.band.length !== 2 || !m.band.every(Number.isFinite)) {
    throw new Error(`${platform} band is malformed`);
  }
}

function parseStudentBundle(contents: string): StudentBundle {
  const raw = JSON.parse(contents);
  const weightsId = sha256(contents).slice(0, 16);
  const build = (model: (p: 'x' | 'youtube') => PlatformStudentModel): StudentBundle => {
    const bundle = { x: model('x'), youtube: model('youtube'), weightsId };
    assertUsable('x', bundle.x);
    assertUsable('youtube', bundle.youtube);
    return bundle;
  };

  if (isGbdtBundle(raw)) {
    const gbdt = loadGbdtBundle(raw);
    return build((p) => ({
      weights: new Float32Array(0),
      hasDense: true,
      threshold: gbdt[p].threshold,
      band: gbdt[p].band,
      gbdt: gbdt[p],
    }));
  }

  const defaults = { x: { threshold: 0.25, band: [0.12, 0.65] }, youtube: { threshold: 0.3, band: [0.12, 0.72] } };
  const pair = (v: any): [number, number] | undefined => (Array.isArray(v) && v.length === 2 ? [v[0], v[1]] : undefined);
  return build((p) => {
    const weights = decodeBase64Float32(raw[p].base64Float32);
    return {
      weights,
      hasDense: weights.length === CASCADE_DIMS,
      threshold: Number(raw[p].threshold) || defaults[p].threshold,
      band: pair(raw[p].band) ?? (defaults[p].band as [number, number]),
    };
  });
}

export function loadStudentBundle(weightsPath = DEFAULT_STUDENT_WEIGHTS_PATH): StudentBundle {
  try {
    return parseStudentBundle(readFileSync(weightsPath, 'utf8'));
  } catch (err) {
    console.warn(
      `[raid-cascade] cannot load student weights ${weightsPath}: ${(err as Error).message}; falling back to always-escalate bundle`,
    );
    return escalateOnlyBundle();
  }
}

const STUDENT_SOURCE = 'raid-student';
const FALLBACK_SOURCE = 'raid-student-fallback';

export class SpeculativeCascade {
  readonly db?: RaidDb;
  readonly ollamaUrl: string;
  readonly embedModel: string;
  readonly llmModel: string;
  bundle: StudentBundle;
  private readonly xPrefilter = L.loadPrefilter();
  private readonly ytPrefilter = L.loadYoutubePrefilter();
  private readonly ytPolicy = L.loadYoutubePolicy();
  private readonly customEmbedFn?: CascadeOptions['embedFn'];
  private readonly customLlmFn?: CascadeOptions['llmFn'];
  private readonly decisionCache = new Map<string, { textHash: string; weightsId: string; verdict: DecideResponse }>();
  private readonly embedLru = new Map<string, Float32Array>();

  constructor(options: CascadeOptions = {}) {
    this.db = options.db;
    this.ollamaUrl = (options.ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/$/, '');
    this.embedModel = options.embedModel || DEFAULT_EMBED_MODEL;
    this.llmModel = options.llmModel || DEFAULT_LLM_MODEL;
    this.bundle = options.studentBundle || loadStudentBundle(options.studentWeightsPath);
    this.customEmbedFn = options.embedFn;
    this.customLlmFn = options.llmFn;
  }

  private get weightsId(): string {
    return this.bundle.weightsId || 'custom';
  }

  private storedSource(source: string): string {
    return source === STUDENT_SOURCE ? `${STUDENT_SOURCE}:${this.weightsId}` : source;
  }

  private rememberVerdict(cacheKey: string, textHash: string, verdict: DecideResponse) {
    if (!cacheKey || verdict.source === FALLBACK_SOURCE) return;
    if (this.decisionCache.has(cacheKey)) this.decisionCache.delete(cacheKey);
    else if (this.decisionCache.size >= 4096) {
      const oldest = this.decisionCache.keys().next().value;
      if (oldest !== undefined) this.decisionCache.delete(oldest);
    }
    this.decisionCache.set(cacheKey, { textHash, weightsId: this.weightsId, verdict });
  }

  private persist(item: UpsertItemInput & { source: string }) {
    if (!this.db || item.source === FALLBACK_SOURCE) return;
    this.db.upsertItem({ ...item, source: this.storedSource(item.source) });
  }

  private rememberEmbedding(embedInput: string, vec: Float32Array) {
    if (!embedInput) return;
    if (this.embedLru.has(embedInput)) this.embedLru.delete(embedInput);
    else if (this.embedLru.size >= 2048) {
      const oldest = this.embedLru.keys().next().value;
      if (oldest !== undefined) this.embedLru.delete(oldest);
    }
    this.embedLru.set(embedInput, vec);
  }

  private async getEmbedding(
    platform: 'x' | 'youtube',
    id: string,
    title: string,
    text: string,
    authorOrChannel: string,
    supplied?: number[] | Float32Array,
  ): Promise<Float32Array | null> {
    if (supplied && supplied.length === EMBEDDING_DIMS) {
      return normalizeDense(supplied, EMBEDDING_DIMS);
    }
    if (this.db && id) {
      const key = `${platform}:${id}`;
      const existing = this.db.getItem(platform, id);
      const expectedHash = sha256(`${platform === 'youtube' ? title : ''}\0${text}`);
      if (existing && existing.text_hash === expectedHash) {
        const cachedVec = this.db.vectors.getVector(key);
        if (cachedVec) return cachedVec;
      }
    }
    const embedInput = embeddingInputFor(platform, { text, title, author: authorOrChannel, channel: authorOrChannel });
    if (!embedInput) return null;

    if (!this.customEmbedFn) {
      const lruHit = this.embedLru.get(embedInput);
      if (lruHit) {
        this.embedLru.delete(embedInput);
        this.embedLru.set(embedInput, lruHit);
        return lruHit;
      }
    } else {
      return this.customEmbedFn(embedInput, platform);
    }

    try {
      const res = await fetch(`${this.ollamaUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({ model: this.embedModel, input: embedInput, truncate: true, keep_alive: '30m' }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as any;
      const raw = data?.embedding || data?.embeddings?.[0];
      if (!Array.isArray(raw) || raw.length !== EMBEDDING_DIMS) return null;
      const norm = normalizeDense(raw, EMBEDDING_DIMS);
      this.rememberEmbedding(embedInput, norm);
      return norm;
    } catch {
      return null;
    }
  }

  private scoreLinear(weights: Float32Array, buckets: Map<number, number>, hasDense: boolean, embedding: Float32Array | null): number {
    let z = weights[0];
    for (const [idx, val] of buckets) z += weights[idx] * val;
    if (hasDense && embedding && embedding.length === EMBEDDING_DIMS) {
      const base = LEXICAL_DIMS;
      for (let d = 0; d < EMBEDDING_DIMS; d++) z += weights[base + d] * embedding[d];
    }
    return sigmoid(z);
  }

  private scoreStudent(
    platform: 'x' | 'youtube',
    model: PlatformStudentModel,
    input: StudentInput,
    buckets: Map<number, number>,
    embedding: Float32Array | null,
  ): { prob: number; band: [number, number]; threshold: number } {
    const { gbdt, threshold } = model;
    if (!gbdt) {
      return { prob: this.scoreLinear(model.weights, buckets, model.hasDense, embedding), band: model.band, threshold };
    }
    const dense = normalizeDense(embedding, EMBEDDING_DIMS);
    if (dense.some((v) => v !== 0)) return { prob: scorePlatform(gbdt, platform, input, dense), band: model.band, threshold };
    return { prob: threshold, band: [0, 1], threshold };
  }

  private async escalateToLlm(
    platform: 'x' | 'youtube',
    input: { id?: string; text: string; title: string; author: string; channel: string; media: string },
    requestedModel?: string,
  ): Promise<{ prediction?: 'signal' | 'noise'; category?: any; confidence: number; reason: string; _model: string; _raw?: string }> {
    const llmModel = (requestedModel && String(requestedModel).trim()) || this.llmModel;
    if (this.customLlmFn) {
      const res = await this.customLlmFn(platform, input);
      return {
        prediction: res.prediction,
        category: res.category,
        confidence: Number.isFinite(res.confidence) ? res.confidence : 0.75,
        reason: res.reason || 'llm-escalated',
        _model: res._model || llmModel,
      };
    }

    return prompts.scheduleText('high', async () => {
      if (platform === 'youtube') {
        const parsed = await prompts.classifyYoutube(input.title || input.text, input.channel, llmModel, this.ollamaUrl);
        return {
          category: parsed.category,
          confidence: parsed.confidence,
          reason: parsed.reason || 'llm',
          _model: llmModel,
          _raw: parsed._raw,
        };
      }
      const parsed = await prompts.classifyX(input.text, input.media, input.author, llmModel, this.ollamaUrl);
      return {
        prediction: parsed.prediction,
        confidence: parsed.confidence,
        reason: parsed.reason || 'llm',
        _model: llmModel,
        _raw: parsed._raw,
      };
    });
  }

  async decide(req: DecideRequest): Promise<DecideResponse> {
    const t0 = performance.now();
    const platform: 'x' | 'youtube' = req.platform === 'youtube' || req.platform === 'ytrai' ? 'youtube' : 'x';

    const rawId = String(req.id || req.tweetId || req.videoId || '').trim();
    const title = platform === 'youtube' ? String(req.title ?? req.text ?? '').trim() : '';
    const text = platform === 'youtube' ? title : String(req.text ?? req.title ?? '').trim();
    const author = String(req.author || '').replace(/^@/, '').trim();
    const channel = String(req.channel || req.author || '').trim();
    const media = String(req.mediaType ?? req.media ?? '').trim();
    const cacheKey = rawId ? `${platform}:${rawId}` : '';
    const expectedHash = rawId ? sha256(`${platform === 'youtube' ? title : ''}\0${text}`) : '';

    // 0. Cache hit (LRU + SQLite)
    if (cacheKey) {
      const memHit = this.decisionCache.get(cacheKey);
      const memCurrent =
        memHit?.textHash === expectedHash &&
        (memHit.verdict.source !== STUDENT_SOURCE || memHit.weightsId === this.weightsId);
      if (memHit && memCurrent) {
        this.decisionCache.delete(cacheKey);
        this.decisionCache.set(cacheKey, memHit);
        return { ...memHit.verdict, _ms: Math.max(0, Math.round(performance.now() - t0)) };
      }
      if (this.db) {
        const existing = this.db.getItem(platform, rawId);
        const stored = String(existing?.source || '');
        const src = stored === this.storedSource(STUDENT_SOURCE) ? STUDENT_SOURCE : stored;
        const isAuthoritative =
          stored === 'model' ||
          stored === 'raid-llm' ||
          stored === this.storedSource(STUDENT_SOURCE) ||
          stored.startsWith('prefilter:');
        if (existing && existing.text_hash === expectedHash && existing.decision && isAuthoritative) {
          const ytCat = existing.category || existing.prediction;
          if (platform === 'youtube' && ytCat) {
            const verdict: DecideResponse = {
              category: ytCat,
              decision: existing.decision,
              confidence: Number.isFinite(existing.confidence) ? existing.confidence : 0.85,
              reason: existing.reason || 'cached',
              source: src,
              _ms: Math.max(0, Math.round(performance.now() - t0)),
            };
            this.rememberVerdict(cacheKey, expectedHash, verdict);
            return verdict;
          }
          if (platform === 'x' && existing.prediction) {
            const verdict: DecideResponse = {
              prediction: existing.prediction,
              decision: existing.decision,
              confidence: Number.isFinite(existing.confidence) ? existing.confidence : 0.85,
              reason: existing.reason || 'cached',
              source: src,
              _ms: Math.max(0, Math.round(performance.now() - t0)),
            };
            this.rememberVerdict(cacheKey, expectedHash, verdict);
            return verdict;
          }
        }
      }
    }

    if (platform === 'youtube') {
      const pf = this.ytPrefilter.prefilter({ title, channel });
      if (pf) {
        const verdict = this.ytPolicy.decide(
          { category: pf.category, confidence: pf.confidence, source: 'prefilter:' + pf.reason },
          { threshold: 0.6, keepMotivational: true },
        );
        if (this.db && (rawId || title)) {
          this.persist({
            platform: 'youtube', id: rawId, channel, title, text: title, url: req.url || '',
            decision: verdict.decision, category: pf.category, confidence: pf.confidence,
            source: 'prefilter:' + pf.reason, reason: pf.reason, ts: Date.now(),
          });
        }
        const out: DecideResponse = {
          category: pf.category, decision: verdict.decision, confidence: pf.confidence,
          reason: pf.reason, source: 'prefilter:' + pf.reason,
          _ms: Math.max(0, Math.round(performance.now() - t0)),
        };
        if (cacheKey) this.rememberVerdict(cacheKey, expectedHash, out);
        return out;
      }

      const model = this.bundle.youtube;
      const { buckets } = buildSparseBuckets({ text: title, title, author: channel, channel, media: '' }, LEXICAL_DIMS);
      const embedding = await this.getEmbedding('youtube', rawId, title, title, channel, req.embedding);
      const { prob, band, threshold } = this.scoreStudent(
        'youtube', model, { text: title, authorOrChannel: channel, media: '' }, buckets, embedding,
      );
      const [low, high] = band;

      let category: 'music' | 'motivational' | 'useful' | 'distraction';
      let confidence: number;
      let reason: string;
      let source: string;
      let usedModel: string | undefined;
      let rawOutput: string | undefined;

      if (prob > high) {
        category = 'useful';
        confidence = +Math.max(0.65, prob).toFixed(4);
        reason = 'student high-confidence keep';
        source = STUDENT_SOURCE;
      } else if (prob < low) {
        category = 'distraction';
        confidence = +Math.max(0.65, 1 - prob).toFixed(4);
        reason = 'student high-confidence distraction';
        source = STUDENT_SOURCE;
      } else if (req.fastOnly) {
        return {
          escalate: true, confidence: 0, reason: 'uncertain-band', source: 'raid-escalate',
          studentProb: +prob.toFixed(4),
          ...(embedding ? { embedding } : {}),
          _ms: Math.max(0, Math.round(performance.now() - t0)),
        };
      } else {
        try {
          const llm = await this.escalateToLlm(
            'youtube',
            { id: rawId, text: title, title, author: channel, channel, media: '' },
            req.model,
          );
          category = this.ytPolicy.normalizeCategory(llm.category) === 'unknown' ? 'useful' : llm.category;
          confidence = llm.confidence;
          reason = llm.reason;
          source = 'raid-llm';
          usedModel = llm._model;
          rawOutput = llm._raw;
        } catch {
          const isKeep = prob >= threshold;
          category = isKeep ? 'useful' : 'distraction';
          confidence = +(isKeep ? Math.max(0.6, prob) : Math.max(0.65, 1 - prob)).toFixed(4);
          reason = 'student fallback';
          source = FALLBACK_SOURCE;
        }
      }

      const verdict = this.ytPolicy.decide({ category, confidence, source }, { threshold: 0.6, keepMotivational: true });
      if (this.db && (rawId || title)) {
        this.persist({
          platform: 'youtube', id: rawId, channel, title, text: title, url: req.url || '',
          decision: verdict.decision, category, confidence, source, reason, ts: Date.now(),
        });
      }
      const out: DecideResponse = {
        category, decision: verdict.decision, confidence, reason, source,
        studentProb: +prob.toFixed(4),
        ...(usedModel ? { _model: usedModel } : {}),
        ...(rawOutput ? { _raw: rawOutput } : {}),
        _ms: Math.max(0, Math.round(performance.now() - t0)),
      };
      if (cacheKey) this.rememberVerdict(cacheKey, expectedHash, out);
      return out;
    }

    // === Platform: X ===
    const hasMedia = !!media && media !== 'text';
    const pf = this.xPrefilter.prefilter({
      text,
      quotedText: req.quotedText || '',
      cardText: req.cardText || '',
      hasMedia,
      hasVideo: media.includes('video'),
      hasImage: media.includes('image'),
    });
    if (pf) {
      if (this.db && (rawId || text)) {
        this.persist({
          platform: 'x', id: rawId, author, text, media, url: req.url || '',
          decision: 'hidden', prediction: 'noise', confidence: pf.confidence,
          source: 'prefilter:' + pf.reason, reason: pf.reason, ts: Date.now(),
        });
      }
      const out: DecideResponse = {
        prediction: 'noise', decision: 'hidden', confidence: pf.confidence,
        reason: pf.reason, source: 'prefilter:' + pf.reason,
        _ms: Math.max(0, Math.round(performance.now() - t0)),
      };
      if (cacheKey) this.rememberVerdict(cacheKey, expectedHash, out);
      return out;
    }

    const model = this.bundle.x;
    const hasOpportunityCue = X_OPPORTUNITY_CUES.test(text);
    const hasDomainSignalCue = hasXDomainSignalCue(text, req.quotedText, req.cardText);
    const { buckets } = buildSparseBuckets(
      { text, title: '', author, channel: '', media: media === 'text' ? '' : media },
      LEXICAL_DIMS,
    );

    const embedding = await this.getEmbedding('x', rawId, '', text, author, req.embedding);
    const { prob, band, threshold } = this.scoreStudent(
      'x', model, { text, authorOrChannel: '', media: hasMedia ? media : '' }, buckets, embedding,
    );
    const [low, high] = band;

    let prediction: 'signal' | 'noise';
    let confidence: number;
    let reason: string;
    let source: string;
    let usedModel: string | undefined;
    let rawOutput: string | undefined;

    if (prob > high && hasDomainSignalCue) {
      prediction = 'signal';
      confidence = +Math.max(0.75, prob).toFixed(4);
      reason = 'student high-confidence signal';
      source = STUDENT_SOURCE;
    } else if (prob < low && !hasOpportunityCue) {
      prediction = 'noise';
      confidence = +Math.max(0.75, 1 - prob).toFixed(4);
      reason = 'student high-confidence noise';
      source = STUDENT_SOURCE;
    } else if (req.fastOnly) {
      return {
        escalate: true, confidence: 0,
        reason: !hasDomainSignalCue && prob > high ? 'off-domain-signal-check' : 'uncertain-band',
        source: 'raid-escalate', studentProb: +prob.toFixed(4),
        ...(embedding ? { embedding } : {}),
        _ms: Math.max(0, Math.round(performance.now() - t0)),
      };
    } else {
      try {
        const llm = await this.escalateToLlm('x', { id: rawId, text, title: '', author, channel: '', media }, req.model);
        prediction = llm.prediction === 'noise' ? 'noise' : 'signal';
        confidence = llm.confidence;
        reason = llm.reason;
        source = 'raid-llm';
        usedModel = llm._model;
        rawOutput = llm._raw;
      } catch {
        const isSig = (prob >= threshold && hasDomainSignalCue) || (prob >= 0.2 && hasOpportunityCue);
        prediction = isSig ? 'signal' : 'noise';
        confidence = +(isSig ? Math.max(0.7, prob) : Math.max(0.75, 1 - prob)).toFixed(4);
        reason = 'student fallback';
        source = FALLBACK_SOURCE;
      }
    }

    const decision: 'shown' | 'hidden' = prediction === 'noise' && confidence >= 0.7 ? 'hidden' : 'shown';
    if (this.db && (rawId || text)) {
      this.persist({
        platform: 'x', id: rawId, author, text, media, url: req.url || '',
        decision, prediction, confidence, source, reason, ts: Date.now(),
        embedding, embeddingModel: embedding ? this.embedModel : null,
      });
    }

    const out: DecideResponse = {
      prediction, decision, confidence, reason, source,
      studentProb: +prob.toFixed(4),
      ...(usedModel ? { _model: usedModel } : {}),
      ...(rawOutput ? { _raw: rawOutput } : {}),
      _ms: Math.max(0, Math.round(performance.now() - t0)),
    };
    if (cacheKey) this.rememberVerdict(cacheKey, expectedHash, out);
    return out;
  }
}
