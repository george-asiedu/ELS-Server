import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "crypto";
import { env } from "../config/env.config";

/**
 * Encryption for single database fields (phones, addresses, notes, payout
 * numbers), so a copy of the database, a backup file or a disk snapshot does
 * not show them. The API encrypts before writing and decrypts after reading
 * (see fieldEncryptionExtension.ts); the database only ever holds ciphertext.
 *
 * Format: enc:v1:<keyId>:<iv>.<tag>.<ciphertext>, AES-256-GCM, base64url.
 * The key id lets keys be rotated: new values use the current key, and older
 * values still open with the keys listed in FIELD_ENCRYPTION_OLD_KEYS.
 */
const PREFIX = "enc:v1:";

type KeyRing = { currentId: string; keys: Map<string, Buffer>; blind: Buffer };

const parseKey = (b64: string, name: string): Buffer => {
  const k = Buffer.from(b64.trim(), "base64");
  if (k.length !== 32)
    throw new Error(
      `${name} must be 32 random bytes, base64 (openssl rand -base64 32)`,
    );
  return k;
};

let ring: KeyRing | null = null;
const keyRing = (): KeyRing => {
  if (ring) return ring;
  const { key, keyId, oldKeys, blindIndexKey } = env.fieldEncryption;
  let current: Buffer;
  if (key) {
    current = parseKey(key, "FIELD_ENCRYPTION_KEY");
  } else if (env.nodeEnv === "production") {
    // Never fall back in production: data written with a stand-in key would
    // become unreadable the day the real key is set.
    throw new Error(
      "FIELD_ENCRYPTION_KEY is required in production (openssl rand -base64 32).",
    );
  } else {
    current = createHash("sha256").update(`fields:${env.JWT_SECRET}`).digest();
  }
  const keys = new Map<string, Buffer>([[keyId, current]]);
  for (const entry of oldKeys) {
    const [id, b64] = entry.split(":");
    if (id && b64 && !keys.has(id))
      keys.set(id, parseKey(b64, `FIELD_ENCRYPTION_OLD_KEYS (${id})`));
  }
  // The lookup hash must not change when the encryption key rotates, so it has
  // its own key. Development derives one; production must set it.
  if (!blindIndexKey && env.nodeEnv === "production") {
    throw new Error(
      "FIELD_BLIND_INDEX_KEY is required in production (openssl rand -base64 32).",
    );
  }
  const blind = blindIndexKey
    ? parseKey(blindIndexKey, "FIELD_BLIND_INDEX_KEY")
    : Buffer.from(
        hkdfSync("sha256", current, Buffer.alloc(0), "zuri-blind-index", 32),
      );
  ring = { currentId: keyId, keys, blind };
  return ring;
};

export const isEncrypted = (v: unknown): v is string =>
  typeof v === "string" && v.startsWith(PREFIX);

export const encryptField = (plain: string): string => {
  if (isEncrypted(plain)) return plain; // already done: never twice
  const { currentId, keys } = keyRing();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.get(currentId)!, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${currentId}:${iv.toString("base64url")}.${tag.toString("base64url")}.${ct.toString("base64url")}`;
};

export const decryptField = (value: string): string => {
  if (!isEncrypted(value)) return value; // written before encryption was turned on
  const rest = value.slice(PREFIX.length);
  const sep = rest.indexOf(":");
  const key = keyRing().keys.get(rest.slice(0, sep));
  if (!key)
    throw new Error(
      `No key for encrypted field (key id ${rest.slice(0, sep)})`,
    );
  const [iv, tag, ct] = rest.slice(sep + 1).split(".");
  if (!iv || !tag || ct === undefined)
    throw new Error("Malformed encrypted field");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(iv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ct, "base64url")),
    decipher.final(),
  ]).toString("utf8");
};

/** The last 9 digits, so 0244 123 456, +233 244 123 456 and 233244123456 match. */
export const normalizePhone = (phone: string): string =>
  phone.replace(/\D/g, "").slice(-9);

/**
 * A keyed hash of a phone number, for exact-match search over encrypted
 * phones. Without the key it can't be reversed or guessed from a list of numbers.
 */
export const phoneLookupHash = (phone: string): string | null => {
  const digits = normalizePhone(phone);
  if (digits.length < 7) return null;
  return createHmac("sha256", keyRing().blind)
    .update(`phone:${digits}`)
    .digest("base64url");
};

/** Loads the keys now, so missing or bad keys stop the app at start-up. */
export const assertFieldKeys = () => {
  keyRing();
};

/** For tests: forget the loaded keys. */
export const resetFieldKeys = () => {
  ring = null;
};
