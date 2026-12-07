import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { stdin, stdout } from "node:process";

export interface EncryptedSecretPayload {
  algorithm: "scrypt-aes-256-gcm";
  salt: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const AAD_PREFIX = Buffer.from("nimsync-transfer:v1:");
const SCRYPT_OPTIONS = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

export async function encryptSecretPayload(
  secrets: Record<string, string>,
  password: string,
  associatedData: string
): Promise<EncryptedSecretPayload> {
  if (!password) throw new Error("An encryption password is required.");
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const key = await deriveKey(password, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
    cipher.setAAD(authenticatedData(associatedData));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
    return {
      algorithm: "scrypt-aes-256-gcm",
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    key.fill(0);
  }
}

export async function decryptSecretPayload(
  payload: EncryptedSecretPayload,
  password: string,
  associatedData: string
): Promise<Record<string, string>> {
  try {
    if (payload.algorithm !== "scrypt-aes-256-gcm" || !password) throw new Error("Invalid encrypted payload.");
    const salt = decodeBase64(payload.salt);
    const iv = decodeBase64(payload.iv);
    const authTag = decodeBase64(payload.authTag);
    const ciphertext = decodeBase64(payload.ciphertext);
    if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
      throw new Error("Invalid encrypted payload.");
    }
    const key = await deriveKey(password, salt);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
      decipher.setAAD(authenticatedData(associatedData));
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      const parsed: unknown = JSON.parse(plaintext);
      if (!isStringRecord(parsed)) throw new Error("Invalid encrypted credentials.");
      return parsed;
    } finally {
      key.fill(0);
    }
  } catch {
    throw new Error("Could not decrypt credentials: the password is incorrect or the payload is corrupted.");
  }
}

function authenticatedData(value: string): Buffer {
  const digest = createHash("sha256").update(value).digest();
  return Buffer.concat([AAD_PREFIX, digest]);
}

function decodeBase64(value: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) throw new Error("Invalid base64 value.");
  return decoded;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).every((item) => typeof item === "string")
  );
}

export async function readPassword(prompt: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("A TTY is required to enter a password securely.");
  }

  const wasRaw = stdin.isRaw;
  stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let password = "";
    let finished = false;
    const cleanup = (): void => {
      if (finished) return;
      finished = true;
      stdin.off("data", onData);
      try {
        stdin.setRawMode(wasRaw ?? false);
      } catch {
        // Restore the terminal best-effort while always releasing the prompt.
      } finally {
        stdin.pause();
        stdout.write("\n");
      }
    };
    const onData = (chunk: Buffer | string): void => {
      for (const character of chunk.toString()) {
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(password);
          return;
        }
        if (character === "\u0003" || character === "\u0004") {
          cleanup();
          reject(new Error("Password entry canceled."));
          return;
        }
        if (character === "\u007f" || character === "\b") {
          password = Array.from(password).slice(0, -1).join("");
        } else if (character >= " ") {
          password += character;
        }
      }
    };

    try {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}