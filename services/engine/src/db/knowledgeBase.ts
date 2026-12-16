/**
 * KnowledgeBase db module (US4, T040, schema.sql).
 *
 * Stores clinic-specific Q&A pairs (hours, address, fees, insurance, etc.)
 * with keyword triggers for immediate local matching before calling the LLM (FR-012).
 */
import { getDbInstance } from "../db.js";

export interface KnowledgeBaseRow {
  id: string;
  clinic_id: number;
  question_key: string;
  keywords: string[];
  answer: string | null;
}

export function listKnowledgeBase(clinicId: number): KnowledgeBaseRow[] {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT * FROM knowledge_base WHERE clinic_id = ? ORDER BY question_key ASC")
    .all(clinicId) as Array<{
      id: string;
      clinic_id: number;
      question_key: string;
      keywords: string;
      answer: string | null;
    }>;

  return rows.map((r) => ({
    id: r.id,
    clinic_id: r.clinic_id,
    question_key: r.question_key,
    keywords: parseKeywords(r.keywords),
    answer: r.answer,
  }));
}

export function upsertKnowledgeBaseItem(item: {
  id?: string;
  clinic_id: number;
  question_key: string;
  keywords: string[] | string;
  answer: string;
}): KnowledgeBaseRow {
  const db = getDbInstance();
  const id = item.id || `kb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const keywordsArr = Array.isArray(item.keywords)
    ? item.keywords
    : item.keywords
        .split(/[,،\s]+/)
        .map((k) => k.trim())
        .filter(Boolean);

  const keywordsJson = JSON.stringify(keywordsArr);

  // An id is client-supplied on upsert. Without this check, clinic B could post clinic A's item
  // id and overwrite the answer A's bot gives patients (the row kept A's clinic_id).
  if (item.id) {
    const existing = db
      .prepare("SELECT clinic_id FROM knowledge_base WHERE id = ?")
      .get(item.id) as { clinic_id: number } | undefined;
    if (existing && existing.clinic_id !== item.clinic_id) {
      throw new Error("knowledge base item belongs to another clinic");
    }
  }

  db.prepare(
    `INSERT INTO knowledge_base (id, clinic_id, question_key, keywords, answer)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       question_key = excluded.question_key,
       keywords = excluded.keywords,
       answer = excluded.answer`
  ).run(id, item.clinic_id, item.question_key, keywordsJson, item.answer);

  return {
    id,
    clinic_id: item.clinic_id,
    question_key: item.question_key,
    keywords: keywordsArr,
    answer: item.answer,
  };
}

export function deleteKnowledgeBaseItem(id: string, clinicId: number): boolean {
  const db = getDbInstance();
  const res = db.prepare("DELETE FROM knowledge_base WHERE id = ? AND clinic_id = ?").run(id, clinicId);
  return res.changes > 0;
}

function normalizeArabic(text: string): string {
  return text
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[؟?،,!.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a raw incoming user text against clinic knowledge base keywords (FR-012).
 * Returns the answer if matched, or null if no confident match.
 */
export function matchLocalKnowledge(text: string, clinicId: number): string | null {
  const items = listKnowledgeBase(clinicId);
  const normalized = normalizeArabic(text);

  for (const item of items) {
    if (!item.answer) continue;
    for (const kw of item.keywords) {
      const cleanKw = normalizeArabic(kw);
      if (cleanKw && normalized.includes(cleanKw)) {
        return item.answer;
      }
    }
  }
  return null;
}

/**
 * Render the clinic's own Q&A pairs for the model prompt. The fast keyword match only catches
 * an exact keyword; this block lets the assistant answer a paraphrase in either language
 * without inventing, and keeps the owner's wording.
 */
export function knowledgeContext(clinicId: number, lang: "ar" | "en" = "ar", maxItems = 20): string {
  const items = listKnowledgeBase(clinicId).filter((i) => i.answer && i.answer.trim());
  if (items.length === 0) return "";
  const header =
    lang === "en"
      ? "==== Clinic Q&A written by the clinic owner (answer from these; do not invent) ===="
      : "==== أسئلة وأجوبة كتبتها العيادة (أجب منها ولا تخترع) ====";
  const lines = items
    .slice(0, maxItems)
    .map((i) => `${lang === "en" ? "Q" : "س"}: ${i.question_key}\n${lang === "en" ? "A" : "ج"}: ${i.answer}`);
  return [header, ...lines].join("\n");
}

function parseKeywords(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return raw.split(/[,،\s]+/).filter(Boolean);
  }
}
