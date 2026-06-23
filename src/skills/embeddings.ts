/**
 * Embedding provider interface (optional, pluggable).
 *
 * Semantic skill retrieval is an *optional* enhancement layered on top of the
 * deterministic keyword selector — never a hard dependency. The selector works
 * with zero embeddings; if an {@link EmbeddingProvider} is supplied and skills
 * carry vectors, similarity is blended into ranking.
 *
 * The interface is deliberately provider-agnostic: a local embedding server, a
 * hosted endpoint, or a hand-rolled model can all implement it. No OpenAI
 * specifics leak in here. {@link NullEmbeddingProvider} is a no-op placeholder so
 * the wiring exists today and a real local model can drop in later.
 */

/** Produces vector embeddings for text. Implementations may batch. */
export interface EmbeddingProvider {
  /** Model id, recorded alongside any vectors it produces. */
  readonly model: string;
  /** Embed a batch of texts, returning one vector per input (same order). */
  embed(texts: string[]): Promise<number[][]>;
}

/** Cosine similarity in [-1, 1]; 0 when either vector is empty/zero. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * A no-op provider: returns empty vectors. It lets the selector accept a
 * provider unconditionally while keeping embeddings genuinely optional until a
 * real local/remote model is wired in.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly model = "none";
  embed(texts: string[]): Promise<number[][]> {
    return Promise.resolve(texts.map(() => []));
  }
}
