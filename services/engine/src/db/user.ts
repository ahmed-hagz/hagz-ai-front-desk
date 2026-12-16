/**
 * User db module for multi-tenant clinic authentication (US3, schema.sql).
 *
 * Implements password hashing via standard Node.js crypto.scryptSync (secure, zero external deps).
 */
import crypto from "node:crypto";
import { getDbInstance } from "../db.js";

export interface UserRow {
  id: number;
  clinic_id: number;
  email: string;
  password_hash: string;
  role: "owner" | "receptionist" | "platform_admin";
  active: number;
  created_at: string;
}

export interface SanitizedUser {
  id: number;
  clinic_id: number;
  email: string;
  role: "owner" | "receptionist" | "platform_admin";
  active: boolean;
  created_at: string;
}

/** Hash a password using scrypt with a random salt */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString("hex")}`;
}

/** Verify a plaintext password against a stored salt:hash */
export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const [salt, key] = storedHash.split(":");
    if (!salt || !key) return false;
    const keyBuffer = Buffer.from(key, "hex");
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

/** Sanitize user for public output (strip password hash) */
export function sanitizeUser(user: UserRow): SanitizedUser {
  return {
    id: user.id,
    clinic_id: user.clinic_id,
    email: user.email,
    role: user.role,
    active: user.active === 1,
    created_at: user.created_at,
  };
}

/** Create a new user for a clinic */
export function createUser(params: {
  clinic_id: number;
  email: string;
  password: string;
  role?: "owner" | "receptionist" | "platform_admin";
}): SanitizedUser {
  const db = getDbInstance();
  const password_hash = hashPassword(params.password);
  const role = params.role ?? "owner";

  const stmt = db.prepare(
    `INSERT INTO "user" (clinic_id, email, password_hash, role, active)
     VALUES (?, ?, ?, ?, 1)`
  );
  const info = stmt.run(params.clinic_id, params.email.toLowerCase().trim(), password_hash, role);

  const row = db.prepare('SELECT * FROM "user" WHERE id = ?').get(info.lastInsertRowid) as UserRow;
  return sanitizeUser(row);
}

/** Authenticate user by email and password */
export function authenticateUser(
  email: string,
  password: string,
  clinicId?: number
): { user: SanitizedUser; clinic_id: number } | null {
  const db = getDbInstance();
  const normalizedEmail = email.toLowerCase().trim();

  let query = 'SELECT * FROM "user" WHERE email = ? AND active = 1';
  const params: any[] = [normalizedEmail];

  if (clinicId) {
    query += " AND clinic_id = ?";
    params.push(clinicId);
  }

  const rows = db.prepare(query).all(...params) as UserRow[];
  if (!rows || rows.length === 0) return null;

  for (const user of rows) {
    if (verifyPassword(password, user.password_hash)) {
      return { user: sanitizeUser(user), clinic_id: user.clinic_id };
    }
  }

  return null;
}

/** Switch a staff account on or off, scoped to the clinic that owns it. */
export function setUserActive(id: number, clinicId: number, active: boolean): boolean {
  const db = getDbInstance();
  const res = db
    .prepare('UPDATE "user" SET active = ? WHERE id = ? AND clinic_id = ?')
    .run(active ? 1 : 0, id, clinicId);
  return res.changes > 0;
}

/** Get user by ID */
export function getUserById(id: number): SanitizedUser | null {
  const db = getDbInstance();
  const row = db.prepare('SELECT * FROM "user" WHERE id = ?').get(id) as UserRow | undefined;
  return row ? sanitizeUser(row) : null;
}

/** List users belonging to a specific clinic */
export function listUsersByClinic(clinicId: number): SanitizedUser[] {
  const db = getDbInstance();
  const rows = db.prepare('SELECT * FROM "user" WHERE clinic_id = ?').all(clinicId) as UserRow[];
  return rows.map(sanitizeUser);
}

/** List all clinics belonging to a user's email */
/** True once any portal account exists. The very first signup is allowed so a fresh install has a way in. */
export function hasAnyUser(): boolean {
  const row = getDbInstance().prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number };
  return row.n > 0;
}

export function listClinicsForUser(email: string): any[] {
  const db = getDbInstance();
  const normalizedEmail = email.toLowerCase().trim();
  const rows = db.prepare(`
    SELECT c.* FROM clinic c
    JOIN "user" u ON u.clinic_id = c.id
    WHERE u.email = ? AND u.active = 1
    ORDER BY c.id ASC
  `).all(normalizedEmail) as any[];

  return rows;
}
