import type { Env } from '../config.js';
import { LexicalEmbedder } from './lexical.js';
import { OpenAIEmbedder } from './openaiEmbedder.js';
import { TransformersEmbedder } from './transformers.js';

/**
 * Turns text into a vector. The semantic cache only depends on this interface, so the embedding
 * backend can be swapped through the EMBEDDER env var without touching cache logic:
 *
 *   lexical       offline, dependency-free hashed bag-of-words (default; used by tests and the verify script)
 *   transformers  local sentence-embedding model via @huggingface/transformers (recommended for the demo)
 *   openai        any OpenAI-compatible /v1/embeddings endpoint
 */
export interface Embedder {
  /** stable id, mixed into the cache scope so vectors from different embedders never get compared */
  readonly name: string;
  embed(text: string): Promise<number[]>;
  /** optional: load models eagerly at startup instead of on the first request */
  warmup?(): Promise<void>;
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export function l2normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

export function createEmbedder(env: Env): Embedder {
  switch (env.embedder) {
    case 'transformers':
      return new TransformersEmbedder(env.transformersModel);
    case 'openai':
      if (!env.embeddingsBaseUrl) throw new Error('EMBEDDER=openai requires EMBEDDINGS_BASE_URL (and usually EMBEDDINGS_API_KEY).');
      return new OpenAIEmbedder(env.embeddingsBaseUrl, env.embeddingsApiKey ?? '', env.embeddingsModel);
    case 'lexical':
      return new LexicalEmbedder();
    default:
      throw new Error(`Unknown EMBEDDER '${env.embedder as string}'. Use lexical | transformers | openai.`);
  }
}
