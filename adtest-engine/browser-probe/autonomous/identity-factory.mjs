import { randomBytes, createCipheriv } from "node:crypto";
const b64 = b => b.toString("base64url");
export function generateTestIdentity(domain, runId) {
  if (!/^[a-z0-9.-]+$/i.test(domain) || domain.includes("..")) throw new Error("A domain you control is required");
  const local = "chase+" + String(runId).replace(/[^a-z0-9]/gi,"").slice(0,12).toLowerCase() + "-" + b64(randomBytes(7)).toLowerCase();
  return { email: local + "@" + domain.toLowerCase(), password: b64(randomBytes(24)) + "A1!", created_at: new Date().toISOString(), purpose: "authorised_test_identity" };
}
export function encryptIdentity(identity, keyText) {
  if (!keyText) throw new Error("CHASE_VAULT_KEY is required; refusing plaintext credentials");
  const key = Buffer.from(keyText,"base64");
  if (key.length !== 32) throw new Error("CHASE_VAULT_KEY must be base64 for a 32-byte key");
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm",key,iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(identity),"utf8"),cipher.final()]);
  return { version:1, algorithm:"aes-256-gcm", iv:b64(iv), tag:b64(cipher.getAuthTag()), ciphertext:b64(ciphertext) };
}
