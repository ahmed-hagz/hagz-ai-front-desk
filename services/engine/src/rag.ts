/**
 * RAG — embed + cosine search scoped by clinic (T026, US1, FR-004/FR-018).
 *
 * Embeds text chunks via LLM provider's /v1/embeddings endpoint, stores the float32
 * BLOB in vector_embedding, and retrieves the top-k cosine-similar chunks for a
 * query — always scoped to a single clinic_id (zero-leakage, Constitution IX).
 *
 * Runs inside the Docker container (better-sqlite3, research.md R11).
 */
import { insertChunk, searchByClinic } from "./db/vector.js";
import type { VectorChunk } from "./db/vector.js";
import { logger } from "./logging.js";

export const EMBED_MODEL = process.env.EMBED_MODEL ?? "openai/text-embedding-3-small";
export const EMBED_DIMENSION = Number(process.env.EMBED_DIMENSION ?? 1536);
export const EMBED_TIMEOUT_MS = Number(process.env.EMBED_TIMEOUT_MS ?? 8_000);
export const RAG_TOP_K = Number(process.env.RAG_TOP_K ?? 4);
export const RAG_MIN_SCORE = Number(process.env.RAG_MIN_SCORE ?? 0.7);

/** Build the LLM provider embeddings URL from base (Gemini omits the /v1 segment). */
function embedUrl(): string {
  const base = process.env.LLM_BASE_URL;
  if (!base) throw new Error("LLM_BASE_URL not set");
  const root = base.replace(/\/+$/, "");
  return (process.env.LLM_PROVIDER ?? "groq").toLowerCase() === "gemini"
    ? `${root}/embeddings`
    : `${root}/v1/embeddings`;
}

/** Call LLM provider to embed a single text. Returns Float32Array. */
async function embedText(text: string): Promise<Float32Array> {
  const base = process.env.LLM_BASE_URL;
  const key = process.env.LLM_API_KEY;
  if (!base || !key) {
    throw new Error("LLM provider env missing (LLM_BASE_URL / LLM_API_KEY)");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);

  try {
    const res = await fetch(embedUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: EMBED_MODEL, input: text }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`embeddings ${res.status}: ${txt.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding: number[] }>;
    };
    const vec = data?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error("empty embedding response");
    }
    if (vec.length !== EMBED_DIMENSION) {
      logger.warn(
        { expected: EMBED_DIMENSION, got: vec.length },
        "embedding dimension mismatch — check EMBED_MODEL/EMBED_DIMENSION",
      );
    }
    return new Float32Array(vec);
  } finally {
    clearTimeout(timer);
  }
}

/** Convert Float32Array → Buffer (little-endian, matches sqlite BLOB storage). */
function toBlob(vec: Float32Array): Buffer {
  const buf = Buffer.alloc(vec.length * 4);
  for (let i = 0; i < vec.length; i++) {
    buf.writeFloatLE(vec[i], i * 4);
  }
  return buf;
}

/** Cosine similarity between two same-length Float32Arrays (naive, small k). */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Buffer → Float32Array (little-endian). */
function fromBlob(buf: Buffer): Float32Array {
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

export interface RagChunk {
  id: number;
  chunk: string;
  source_id: string;
  score: number;
}

/**
 * Embed `text` and store it as a KB chunk for the given clinic.
 * Returns the stored row.
 */
export async function embedAndStore(
  clinicId: number,
  text: string,
  sourceId = "",
): Promise<VectorChunk> {
  const vec = await embedText(text);
  const blob = toBlob(vec);
  return insertChunk({ clinic_id: clinicId, chunk: text, embedding: blob, source_id: sourceId });
}

/**
 * Embed `query`, retrieve top-k chunks for the same clinic, filter by
 * RAG_MIN_SCORE, and return them sorted by score desc.
 */
export async function retrieveTopK(
  clinicId: number,
  query: string,
  topK = RAG_TOP_K,
  minScore = RAG_MIN_SCORE,
): Promise<RagChunk[]> {
  const qvec = await embedText(query);

  // Fetch all stored vectors for this clinic (small k; in-memory cosine is fine).
  const rows = searchByClinic(clinicId);
  if (rows.length === 0) return [];

  const scored: RagChunk[] = [];
  for (const r of rows) {
    if (!r.embedding) continue;
    const stored = fromBlob(r.embedding);
    const score = cosineSimilarity(qvec, stored);
    if (score >= minScore) {
      scored.push({
        id: r.id,
        chunk: r.chunk,
        source_id: r.source_id,
        score,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/**
 * Format retrieved chunks as a strict-facts block for injection into the LLM
 * system prompt. Empty string when no chunks.
 */
export function formatRagContext(chunks: RagChunk[]): string {
  if (chunks.length === 0) return "";
  const lines = chunks.map((c, i) => `${i + 1}. ${c.chunk}`);
  return [
    "",
    "==== قاعدة المعرفة (مصدر موثوق — أجب منها عند الصلة) ====",
    ...lines,
    "قاعدة صارمة: استخدم المعلومات أعلاه عند الصلة. لو الجواب مش فيها، قول إن المعلومة دي مش متاحة عندك دلوقتي، وممنوع توعد بأي متابعة.",
    "",
  ].join("\n");
}

/**
 * Convenience: embed+store multiple lines (e.g. FAQ, price lines) at once.
 * Returns count stored.
 */
export async function embedAndStoreBatch(
  clinicId: number,
  items: Array<{ text: string; sourceId?: string }>,
): Promise<number> {
  let stored = 0;
  for (const item of items) {
    try {
      await embedAndStore(clinicId, item.text, item.sourceId ?? "");
      stored++;
    } catch (err) {
      logger.error({ err, textLength: item.text?.length ?? 0 }, "batch embed failed for item");
    }
  }
  return stored;
}