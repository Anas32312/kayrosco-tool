/**
 * Embeddings, computed on this machine. No hosted embedding API is used.
 *
 * - `local` (default): multilingual-e5-large, an open-source model (MIT licence), run
 *   with ONNX through @huggingface/transformers. 1024 dimensions, which is what the
 *   `enrichments.embedding` column holds. The model files are downloaded once from the
 *   Hugging Face hub (free) and cached on disk.
 * - `hash`: a deterministic bag-of-words vector. No model and no download. Used by
 *   tests and useful where the model cannot be installed. Lexical, not semantic.
 * - `off`: no embeddings are stored.
 */
import { createHash } from 'node:crypto';
import type { EmbedJobPayload, EmbedJobResult } from '@hub/core';
import { tokens } from './text.js';

export const EMBEDDING_DIMENSIONS = 1024;

export interface Embedder {
  /** Stored with each vector: vectors from different models must not be compared. */
  readonly model: string;
  readonly dimensions: number;
  /** "passage" for content being stored, "query" for a search phrase. */
  embed(texts: readonly string[], kind?: 'passage' | 'query'): Promise<number[][]>;
}

function normalise(vector: number[]): number[] {
  const length = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return length === 0 ? vector : vector.map((v) => v / length);
}

/** Feature hashing of words and word pairs into a fixed-size unit vector. */
export class HashEmbedder implements Embedder {
  readonly model = 'hash-bow-1024';
  readonly dimensions = EMBEDDING_DIMENSIONS;

  /** Passages and queries are embedded the same way here; the argument is accepted for the interface. */
  async embed(texts: readonly string[], _kind?: 'passage' | 'query'): Promise<number[][]> {
    return texts.map((text) => {
      const vector = new Array<number>(this.dimensions).fill(0);
      const words = tokens(text);
      const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
      for (const feature of features) {
        const digest = createHash('sha1').update(feature).digest();
        const index = digest.readUInt32BE(0) % this.dimensions;
        vector[index]! += digest[4]! & 1 ? 1 : -1;
      }
      return normalise(vector);
    });
  }
}

type FeatureExtractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

export interface LocalEmbedderOptions {
  /** A Hugging Face model id with ONNX weights. Must produce 1024 dimensions. */
  model?: string;
  /** "q8" (quantised, about 0.5 GB) or "fp32" (full precision, about 2 GB). */
  dtype?: 'q8' | 'fp32' | 'fp16';
  /** Where model files are cached. Default: the library's cache directory. */
  cacheDir?: string;
  /** Texts longer than this are cut before embedding (the model reads 512 tokens). */
  maxChars?: number;
}

export const DEFAULT_LOCAL_MODEL = 'Xenova/multilingual-e5-large';

/** multilingual-e5-large on the local CPU. The model loads on the first call. */
export class LocalE5Embedder implements Embedder {
  readonly model: string;
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly options: LocalEmbedderOptions;
  private extractor: Promise<FeatureExtractor> | undefined;

  constructor(options: LocalEmbedderOptions = {}) {
    this.options = options;
    this.model = options.model ?? DEFAULT_LOCAL_MODEL;
  }

  private load(): Promise<FeatureExtractor> {
    this.extractor ??= (async () => {
      let transformers: typeof import('@huggingface/transformers');
      try {
        transformers = await import('@huggingface/transformers');
      } catch (err) {
        throw new Error('Local embeddings need the optional package @huggingface/transformers (pnpm install). Or set EMBEDDINGS_PROVIDER=hash.', { cause: err });
      }
      if (this.options.cacheDir) transformers.env.cacheDir = this.options.cacheDir;
      const extractor = await transformers.pipeline('feature-extraction', this.model, { dtype: this.options.dtype ?? 'q8' });
      return extractor as unknown as FeatureExtractor;
    })();
    // A failed load (no network on first run) should be retried, not remembered.
    this.extractor.catch(() => (this.extractor = undefined));
    return this.extractor;
  }

  async embed(texts: readonly string[], kind: 'passage' | 'query' = 'passage'): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await this.load();
    const maxChars = this.options.maxChars ?? 2_000;
    // E5 models are trained with these prefixes; without them quality drops.
    const prepared = texts.map((t) => `${kind}: ${t.replace(/\s+/g, ' ').trim().slice(0, maxChars)}`);
    const vectors = (await extractor(prepared, { pooling: 'mean', normalize: true })).tolist();
    for (const v of vectors) {
      if (v.length !== this.dimensions) throw new Error(`Embedding model ${this.model} returned ${v.length} dimensions; the database column holds ${this.dimensions}`);
    }
    return vectors;
  }
}

export interface EmbeddingsConfig {
  EMBEDDINGS_PROVIDER: 'local' | 'hash' | 'off';
  EMBEDDINGS_MODEL?: string | undefined;
  EMBEDDINGS_DTYPE: 'q8' | 'fp32' | 'fp16';
  EMBEDDINGS_CACHE_DIR?: string | undefined;
}

export function createEmbedder(config: EmbeddingsConfig): Embedder | undefined {
  if (config.EMBEDDINGS_PROVIDER === 'off') return undefined;
  if (config.EMBEDDINGS_PROVIDER === 'hash') return new HashEmbedder();
  return new LocalE5Embedder({
    dtype: config.EMBEDDINGS_DTYPE,
    ...(config.EMBEDDINGS_MODEL && { model: config.EMBEDDINGS_MODEL }),
    ...(config.EMBEDDINGS_CACHE_DIR && { cacheDir: config.EMBEDDINGS_CACHE_DIR }),
  });
}

/**
 * A search phrase from the API becomes a vector here, with the same model that embedded
 * the content, so the two can be compared. The phrase is not stored or logged.
 */
export async function processEmbedJob(embedder: Embedder | undefined, payload: EmbedJobPayload): Promise<EmbedJobResult> {
  if (!embedder) return { model: null };
  const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 500) : '';
  if (!text) throw new Error('nothing to embed');
  const [vector] = await embedder.embed([text], 'query');
  if (!vector) throw new Error('the embedder returned nothing');
  return { model: embedder.model, vector };
}
