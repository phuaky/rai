import { Archive } from './archive';

export const DEFAULT_MODEL = 'nomic-embed-text:latest';
export class Embedder {
  model: string; url: string; key = '';
  constructor(model = process.env.RAI_SEARCH_MODEL || DEFAULT_MODEL, url = process.env.OLLAMA_URL || 'http://localhost:11434') {
    this.model = model; this.url = url.replace(/\/$/, '');
  }
  async identify() {
    const r = await fetch(`${this.url}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`Ollama models HTTP ${r.status}`);
    const data = await r.json() as any;
    const entry = data.models?.find((m: any) => m.name === this.model || m.name === `${this.model}:latest`);
    if (!entry) throw new Error(`Local embedding model ${this.model} is not installed. No model was downloaded.`);
    this.key = `${entry.name}:${entry.digest}:mean-pool-1`;
    return this.key;
  }
  async embed(texts: string[], query = false): Promise<Float32Array[]> {
    const prefix = this.model.startsWith('nomic-embed-text') ? (query ? 'search_query: ' : 'search_document: ') : '';
    const r = await fetch(`${this.url}/api/embed`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90000),
      body: JSON.stringify({ model: this.model, input: texts.map(t => prefix + t), truncate: false, keep_alive: '10m' })
    });
    if (!r.ok) {
      const error = await r.text();
      // Include every character even when one passage exceeds a model's token limit.
      if (/context length|input length|too long/i.test(error) && texts.some(t => t.length > 200)) {
        const lengths = texts.map(t => Math.ceil(t.length / 200));
        const pieces = texts.flatMap(t => Array.from({ length: Math.ceil(t.length / 200) }, (_, i) => t.slice(i * 200, (i + 1) * 200)));
        const vectors = await this.embed(pieces, query);
        let at = 0;
        return lengths.map(n => {
          const mean = new Float32Array(vectors[at].length);
          for (let i = 0; i < n; i++) for (let d = 0; d < mean.length; d++) mean[d] += vectors[at + i][d] / n;
          at += n;
          return normalize(mean);
        });
      }
      throw new Error(`Ollama embed HTTP ${r.status}: ${error.slice(0, 350)}`);
    }
    const data = await r.json() as any;
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) throw new Error('Embedding response count mismatch');
    return data.embeddings.map((v: any) => {
      if (!Array.isArray(v) || !v.length || !v.every(Number.isFinite)) throw new Error('Invalid embedding vector');
      return normalize(new Float32Array(v));
    });
  }
}

function normalize(vector: Float32Array) {
  const norm = Math.sqrt(vector.reduce((n, x) => n + x * x, 0));
  if (!norm) throw new Error('Zero embedding vector');
  return vector.map(x => x / norm);
}

export async function fillEmbeddings(archive: Archive, embedder: Embedder, options: { limit?: number; progress?: (n: number) => void } = {}) {
  if (!embedder.key) await embedder.identify();
  const limit = options.limit ?? Infinity;
  if (limit <= 0) return { embedded: 0, ...archive.status(embedder.key) };
  const initialStatus = archive.status(embedder.key);
  if (initialStatus.pendingPassages === 0) {
    if (archive.setting('active_model') !== embedder.key) archive.setSetting('active_model', embedder.key);
    if (archive.setting('model_name') !== embedder.model) archive.setSetting('model_name', embedder.model);
    return { embedded: 0, ...archive.status(embedder.key) };
  }
  let embedded = 0;
  while (embedded < limit) {
    const pending = archive.db.query(`SELECT c.hash,c.text FROM chunks c
      WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.hash=c.hash AND e.model_key=?)
      GROUP BY c.hash LIMIT ?`).all(embedder.key, Math.min(64, limit - embedded)) as any[];
    if (!pending.length) break;
    const vectors = await embedder.embed(pending.map(p => p.text));
    archive.db.transaction(() => {
      const insert = archive.db.query('INSERT OR REPLACE INTO embeddings VALUES (?,?,?,?)');
      pending.forEach((p, i) => insert.run(p.hash, embedder.key, vectors[i].length, new Uint8Array(vectors[i].buffer)));
      archive.setSetting('vec_epoch', `${Date.now()}:emb:${embedded + pending.length}`);
    }).immediate();
    embedded += pending.length;
    options.progress?.(embedded);
  }
  if (archive.setting('active_model') !== embedder.key) archive.setSetting('active_model', embedder.key);
  if (archive.setting('model_name') !== embedder.model) archive.setSetting('model_name', embedder.model);
  return { embedded, ...archive.status(embedder.key) };
}
