import type { Embedder } from './embedder.js';

/**
 * Local sentence-embedding model (default Xenova/all-MiniLM-L6-v2, 384 dims, ~25 MB, runs on CPU).
 *
 * `@huggingface/transformers` is an OPTIONAL dependency so a plain `npm install` stays small and works
 * offline: install it with `npm i @huggingface/transformers` and start with EMBEDDER=transformers.
 * The first start downloads the model once (cached on disk afterwards).
 */
type Extractor = (text: string, opts: Record<string, unknown>) => Promise<{ data: ArrayLike<number> }>;

export class TransformersEmbedder implements Embedder {
  readonly name: string;
  private extractor?: Promise<Extractor>;
  private failedAt = 0;

  constructor(private readonly model: string) {
    this.name = `transformers:${model}`;
  }

  private load(): Promise<Extractor> {
    // after a failed load, retry at most every 30 s instead of on every request
    if (this.extractor && this.failedAt && Date.now() - this.failedAt > 30_000) {
      this.extractor = undefined;
      this.failedAt = 0;
    }
    this.extractor ??= (async () => {
      const moduleName = '@huggingface/transformers'; // variable: keeps tsc from requiring the package
      let lib: any;
      try {
        lib = await import(moduleName);
      } catch {
        throw new Error('EMBEDDER=transformers needs the optional package: npm i @huggingface/transformers');
      }
      return (await lib.pipeline('feature-extraction', this.model)) as Extractor;
    })();
    this.extractor.catch(() => {
      this.failedAt = Date.now();
    });
    return this.extractor;
  }

  async warmup(): Promise<void> {
    await this.embed('warm up');
  }

  async embed(text: string): Promise<number[]> {
    const extractor = await this.load();
    const out = await extractor(text, { pooling: 'mean', normalize: true });
    return Array.from(out.data, (x) => Math.round(x * 1e5) / 1e5);
  }
}
