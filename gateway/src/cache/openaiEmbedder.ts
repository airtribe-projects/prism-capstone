import { l2normalize, type Embedder } from './embedder.js';

/** Any OpenAI-compatible `/v1/embeddings` endpoint (OpenAI, Azure, Ollama, vLLM, …). */
export class OpenAIEmbedder implements Embedder {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs = 5000,
  ) {
    this.name = `openai:${model}`;
  }

  async embed(text: string): Promise<number[]> {
    const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify({ model: this.model, input: text }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`embeddings endpoint returned HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { embedding?: number[] }[] };
    const vec = json.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) throw new Error('embeddings endpoint returned no vector');
    return l2normalize(vec).map((x) => Math.round(x * 1e5) / 1e5);
  }
}
