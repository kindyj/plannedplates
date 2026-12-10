import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const HASH_COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 32;

export const SESSION_DAYS = 60;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize("NFKC"), salt, KEY_LENGTH, HASH_COST);
  return `scrypt$${HASH_COST.N}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, n, salt, expected] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const expectedKey = Buffer.from(expected, "base64url");
  const key = await scryptAsync(password.normalize("NFKC"), Buffer.from(salt, "base64url"), expectedKey.length, {
    ...HASH_COST,
    N: Number(n),
  });
  return timingSafeEqual(key, expectedKey);
}

export function newToken() {
  return randomBytes(32).toString("base64url");
}

// Only the hash of a token is stored, so a copy of the database does not hold
// anything that signs a person in.
export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function bearerToken(req) {
  const header = req.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header);
  return match ? match[1] : null;
}
