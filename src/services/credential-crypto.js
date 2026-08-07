'use strict';
/**
 * sumsub_credentials 表里 secret_key/webhook_secret 落库前的对称加密（AES-256-GCM）。
 * Symmetric encryption (AES-256-GCM) for secret_key/webhook_secret before they're persisted in
 * the sumsub_credentials table.
 *
 * 密钥来自 CREDENTIAL_ENCRYPTION_KEY（32 字节 hex），未配置时加密/解密函数直接抛错——
 * 不允许明文兜底存储 Sumsub API 密钥。
 * The key comes from CREDENTIAL_ENCRYPTION_KEY (32-byte hex); if unset, encrypt/decrypt throw
 * outright — plaintext fallback storage of Sumsub API secrets is not allowed.
 */
const crypto = require('crypto');

const ALGO = 'aes-256-gcm';

function getKey() {
  const hex = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY 未配置或长度不是 32 字节(64 hex 字符)，请检查 .env');
  }
  return Buffer.from(hex, 'hex');
}

/** 明文 -> "iv:authTag:ciphertext"（均为 hex），存入 *_enc 列 */
function encrypt(plaintext) {
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/** decrypt() 的逆操作，格式不对或密钥不匹配时抛错 */
function decrypt(payload) {
  const key = getKey();
  const [ivHex, tagHex, dataHex] = String(payload || '').split(':');
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error('credential-crypto: 密文格式不合法');
  }
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return plaintext.toString('utf8');
}

/** 列表/展示场景用的掩码，如 "sbx:c4w****z0nzS" */
function mask(plaintext) {
  const s = String(plaintext || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

module.exports = { encrypt, decrypt, mask };
