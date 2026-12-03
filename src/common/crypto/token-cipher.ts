import * as crypto from "crypto";

const CIPHER_ALGO = "aes-256-gcm";
const PREFIX = "v1:";

function getDerivedKey(): Buffer {
  const rawSecret =
    process.env.ENCRYPTION_SECRET ||
    process.env.JWT_SECRET ||
    "truehive-default-aes-256-gcm-encryption-key-2026";
  return crypto.createHash("sha256").update(rawSecret).digest();
}

/**
 * Encrypts sensitive tenant credentials (e.g. Meta Permanent Access Token)
 * using authenticated AES-256-GCM encryption.
 */
export function encryptSecret(plainText: string): string {
  if (!plainText) return "";
  if (plainText.startsWith(PREFIX)) return plainText;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, getDerivedKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts an AES-256-GCM encrypted secret stored in TenantWhatsAppConfig.
 */
export function decryptSecret(cipherText: string): string {
  if (!cipherText) return "";
  if (!cipherText.startsWith(PREFIX)) {
    return cipherText;
  }

  const parts = cipherText.slice(PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted token payload");
  }

  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    CIPHER_ALGO,
    getDerivedKey(),
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

/**
 * Safely masks an access token for UI display without leaking secret characters.
 */
export function maskSecret(plainText?: string | null): string | null {
  if (!plainText) return null;
  const clean = plainText.trim();
  if (clean.length <= 12) return "••••••••••••";
  return `${clean.slice(0, 6)}••••••••••••${clean.slice(-4)}`;
}
