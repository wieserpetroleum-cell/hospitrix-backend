import crypto from 'crypto';

function getAesKey(): Buffer {
  const secret = process.env.JWT_SECRET || 'hospitrix_default_jwt_secret_change_me';
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Encrypts a temporary hospital admin password using AES-256-GCM
 * so SuperAdmin can view/share it until the hospital admin changes it.
 */
export function encryptTempPassword(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a stored temporary password. Returns null if invalid or empty.
 */
export function decryptTempPassword(payload?: string | null): string | null {
  if (!payload) return null;
  try {
    const [ivHex, tagHex, dataHex] = payload.split(':');
    if (!ivHex || !tagHex || !dataHex) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getAesKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}
