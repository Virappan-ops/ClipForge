import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { HttpError } from '../../utils/httpError.js';

export function tokenCrypto(encoded = process.env.TOKEN_ENC_KEY) {
  const key = Buffer.from(encoded ?? '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new HttpError(503,'SOCIAL_UNCONFIGURED','A base64-encoded 32-byte token key is required');
  }
  const aad = (owner,record,field) => Buffer.from(JSON.stringify(['social-v1',String(owner),String(record),field]));
  return {
    seal(value,owner,record,field) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',key,nonce);
      cipher.setAAD(aad(owner,record,field));
      const data = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
      return [nonce,cipher.getAuthTag(),data].map(part => part.toString('base64url')).join('.');
    },
    open(value,owner,record,field) {
      try {
        const [nonce,tag,data] = value.split('.').map(part => Buffer.from(part,'base64url'));
        const decipher = createDecipheriv('aes-256-gcm',key,nonce);
        decipher.setAAD(aad(owner,record,field));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
      } catch {
        throw new HttpError(409,'CREDENTIAL_UNAVAILABLE','Stored YouTube authorization could not be verified');
      }
    },
  };
}
