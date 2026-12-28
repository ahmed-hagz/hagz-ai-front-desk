/**
 * User db module for multi-tenant clinic authentication (US3, schema.sql).
 *
 * Implements password hashing via standard Node.js crypto.scryptSync (secure, zero external deps).
 */
import crypto from "node:crypto";
import { getDbInstance } from "../db.js";
/** Hash a password using scrypt with a random salt */
export function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return `${salt}:${derivedKey.toString("hex")}`;
}
/** Verify a plaintext password against a stored salt:hash */
export function verifyPassword(password, storedHash) {
    try {
        const [salt, key] = storedHash.split(":");
        if (!salt || !key)
            return false;
        const keyBuffer = Buffer.from(key, "hex");
        const derivedKey = crypto.scryptSync(password, salt, 64);
        return crypto.timingSafeEqual(keyBuffer, derivedKey);
    }
    catch {
        return false;
    }
}
/** Sanitize user for public output (strip password hash) */
export function sanitizeUser(user) {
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
export function createUser(params) {
    const db = getDbInstance();
    const password_hash = hashPassword(params.password);
    const role = params.role ?? "owner";
    const stmt = db.prepare(`INSERT INTO "user" (clinic_id, email, password_hash, role, active)
     VALUES (?, ?, ?, ?, 1)`);
    const info = stmt.run(params.clinic_id, params.email.toLowerCase().trim(), password_hash, role);
    const row = db.prepare('SELECT * FROM "user" WHERE id = ?').get(info.lastInsertRowid);
    return sanitizeUser(row);
}
/** Authenticate user by email and password */
export function authenticateUser(email, password, clinicId) {
    const db = getDbInstance();
    const normalizedEmail = email.toLowerCase().trim();
    let query = 'SELECT * FROM "user" WHERE email = ? AND active = 1';
    const params = [normalizedEmail];
    if (clinicId) {
        query += " AND clinic_id = ?";
        params.push(clinicId);
    }
    const rows = db.prepare(query).all(...params);
    if (!rows || rows.length === 0)
        return null;
    for (const user of rows) {
        if (verifyPassword(password, user.password_hash)) {
            return { user: sanitizeUser(user), clinic_id: user.clinic_id };
        }
    }
    return null;
}
/** Switch a staff account on or off, scoped to the clinic that owns it. */
export function setUserActive(id, clinicId, active) {
    const db = getDbInstance();
    const res = db
        .prepare('UPDATE "user" SET active = ? WHERE id = ? AND clinic_id = ?')
        .run(active ? 1 : 0, id, clinicId);
    return res.changes > 0;
}
/** Get user by ID */
export function getUserById(id) {
    const db = getDbInstance();
    const row = db.prepare('SELECT * FROM "user" WHERE id = ?').get(id);
    return row ? sanitizeUser(row) : null;
}
/** List users belonging to a specific clinic */
export function listUsersByClinic(clinicId) {
    const db = getDbInstance();
    const rows = db.prepare('SELECT * FROM "user" WHERE clinic_id = ?').all(clinicId);
    return rows.map(sanitizeUser);
}
/** List all clinics belonging to a user's email */
/** True once any portal account exists. The very first signup is allowed so a fresh install has a way in. */
export function hasAnyUser() {
    const row = getDbInstance().prepare('SELECT COUNT(*) AS n FROM "user"').get();
    return row.n > 0;
}
export function listClinicsForUser(email) {
    const db = getDbInstance();
    const normalizedEmail = email.toLowerCase().trim();
    const rows = db.prepare(`
    SELECT c.* FROM clinic c
    JOIN "user" u ON u.clinic_id = c.id
    WHERE u.email = ? AND u.active = 1
    ORDER BY c.id ASC
  `).all(normalizedEmail);
    return rows;
}
