/**
 * Clinic FAQs (2026-12-09): the owner's own Q&A pairs must be stored, matched, and handed to
 * the model in both languages. A paraphrase that misses the keywords still reaches the prompt.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic } from "../src/db/clinic.js";
import {
  deleteKnowledgeBaseItem,
  knowledgeContext,
  listKnowledgeBase,
  matchLocalKnowledge,
  upsertKnowledgeBaseItem,
} from "../src/db/knowledgeBase.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-kb-"));
process.env.DB_PATH = path.join(work, "kb.db");

let clinicId: number;

before(() => {
  getDbInstance();
  bootstrapClinic();
  const clinic = createClinic({
    name: "عيادة الشفاء للأسنان",
    address: "شارع ٩",
    phone: "+201000009999",
    slug: "kb-clinic",
    status: "active",
    working_hours: { sat: [["09:00", "17:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  clinicId = clinic.id;
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("an owner's Q&A pair is stored and matched by its keywords", () => {
  const item = upsertKnowledgeBaseItem({
    clinic_id: clinicId,
    question_key: "هل تقبلون تأمين مصر للتأمين؟",
    keywords: ["تأمين", "insurance"],
    answer: "أيوه، بنتعامل مع مصر للتأمين والتأمين الصحي.",
  });
  assert.ok(item.id.startsWith("kb_"));

  assert.equal(
    matchLocalKnowledge("بتقبلوا تأمين؟", clinicId),
    "أيوه، بنتعامل مع مصر للتأمين والتأمين الصحي.",
  );
  // Arabic normalization: أ/ا and ة/ه must not defeat the match.
  assert.equal(
    matchLocalKnowledge("هل عندكم تأمين صحي", clinicId),
    "أيوه، بنتعامل مع مصر للتأمين والتأمين الصحي.",
  );
  assert.equal(matchLocalKnowledge("فيه مواعيد بكرة؟", clinicId), null);
});

test("editing keeps the same row instead of creating a second one", () => {
  const first = listKnowledgeBase(clinicId)[0];
  upsertKnowledgeBaseItem({
    id: first.id,
    clinic_id: clinicId,
    question_key: first.question_key,
    keywords: first.keywords,
    answer: "أيوه، بنتعامل مع مصر للتأمين. الكارنيه معاك والفاتورة بنجهزها.",
  });
  const rows = listKnowledgeBase(clinicId);
  assert.equal(rows.length, 1, "editing must not duplicate the row");
  assert.match(rows[0].answer ?? "", /الفاتورة بنجهزها/);
});

test("the model prompt carries the owner's wording in both languages", () => {
  const ar = knowledgeContext(clinicId, "ar");
  assert.match(ar, /كتبتها العيادة/);
  assert.match(ar, /مصر للتأمين/);

  const en = knowledgeContext(clinicId, "en");
  assert.match(en, /written by the clinic owner/);
  assert.match(en, /مصر للتأمين/);
  assert.match(en, /^Q: /m, "English prompt labels the pair with Q/A");
});

test("another clinic's FAQ never leaks into this clinic's context", () => {
  const other = createClinic({
    name: "عيادة تانية",
    address: "شارع ١٠",
    phone: "+201000008888",
    slug: "kb-other",
    status: "active",
    working_hours: { sat: [["09:00", "17:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  upsertKnowledgeBaseItem({
    clinic_id: other.id,
    question_key: "سياسة الإلغاء",
    keywords: ["إلغاء"],
    answer: "الإلغاء متاح قبل الموعد بـ 24 ساعة.",
  });
  assert.doesNotMatch(knowledgeContext(clinicId, "ar"), /سياسة الإلغاء/);
  assert.equal(matchLocalKnowledge("إلغاء", clinicId), null);
  assert.match(knowledgeContext(other.id, "ar"), /سياسة الإلغاء/);
});

test("delete removes the row for its own clinic only", () => {
  const [row] = listKnowledgeBase(clinicId);
  assert.equal(deleteKnowledgeBaseItem(row.id, 999999), false, "a foreign clinic cannot delete it");
  assert.equal(deleteKnowledgeBaseItem(row.id, clinicId), true);
  assert.equal(listKnowledgeBase(clinicId).length, 0);
  assert.equal(knowledgeContext(clinicId, "ar"), "");
});
