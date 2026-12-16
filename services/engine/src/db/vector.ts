/**
 * Vector embedding db module (T025, US1, FR-004/FR-018) — tenant-scoped CRUD for the
 * RAG knowledge base. Every function carries `clinic_id` so one clinic's embedded
 * chunks are invisible to another (zero-leakage, isolation.test.ts T020).
 *
 * `embedding` is a raw float32 BLOB; cosine-similarity search will be layered on top
 * by rag.ts (T026). This module owns the storage layer only.
 */
import { getDbInstance } from "../db.js";
import { requiresClinicId } from "./guard.js";

export interface VectorChunk {
  id: number;
  clinic_id: number;
  chunk: string;
  embedding: Buffer | null;
  source_id: string;
  created_at: string;
}

export interface InsertChunkInput {
  clinic_id: number;
  chunk: string;
  embedding?: Buffer | null;
  source_id?: string;
}

/** Insert one text chunk (optionally pre-embedded) for a clinic's KB. */
export function insertChunk(input: InsertChunkInput): VectorChunk {
  const sql =
    "INSERT INTO vector_embedding (clinic_id, chunk, embedding, source_id) VALUES (?, ?, ?, ?)";
  requiresClinicId(sql);
  const db = getDbInstance();
  const info = db
    .prepare(sql)
    .run(input.clinic_id, input.chunk, input.embedding ?? null, input.source_id ?? "");
  return db
    .prepare("SELECT * FROM vector_embedding WHERE id = ?")
    .get(info.lastInsertRowid) as VectorChunk;
}

/** Return all chunks owned by a clinic, ordered by insertion id. */
export function searchByClinic(clinicId: number): VectorChunk[] {
  const sql = "SELECT * FROM vector_embedding WHERE clinic_id = ? ORDER BY id";
  requiresClinicId(sql);
  return getDbInstance().prepare(sql).all(clinicId) as VectorChunk[];
}

/** Remove all chunks for one clinic (FR-018 purge path). Returns the count removed. */
export function purgeByClinic(clinicId: number): number {
  const sql = "DELETE FROM vector_embedding WHERE clinic_id = ?";
  requiresClinicId(sql);
  const info = getDbInstance().prepare(sql).run(clinicId);
  return info.changes;
}
