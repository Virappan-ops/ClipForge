import { createHmac, randomInt, randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { HttpError } from '../../utils/httpError.js';
import { ticketRedis } from '../events/events.tickets.js';
import { mail } from './mail.js';

function digest(...fields) {
  return createHmac('sha256',env.jwtRefreshSecret).update(JSON.stringify(['email-challenge',...fields])).digest('hex');
}
const issue = `
if ARGV[3] ~= '' and redis.call('HGET',KEYS[1],'id') ~= ARGV[3] then return -1 end
if redis.call('EXISTS',KEYS[2]) == 1 then return 0 end
local sent = redis.call('INCR',KEYS[3])
if sent == 1 then redis.call('EXPIRE',KEYS[3],3600) end
if sent > 10 then return 0 end
redis.call('SET',KEYS[2],'1','EX',60)
if ARGV[4] == '0' then return 1 end
redis.call('HSET',KEYS[1],'digest',ARGV[1],'tries',0,'id',ARGV[2])
redis.call('EXPIRE',KEYS[1],600)
return 1`;
const consume = `
if redis.call('HGET',KEYS[1],'id') ~= ARGV[2] then return 0 end
if redis.call('HGET',KEYS[1],'digest') == ARGV[1] then redis.call('DEL',KEYS[1]); return 1 end
if redis.call('HINCRBY',KEYS[1],'tries',1) >= 5 then redis.call('DEL',KEYS[1]) end
return 0`;
export const challengeKey = (email,purpose) => 'auth:otp:'+digest(email,purpose);
export async function sendCode(email,purpose,previousId = '', {deliver = true, cooldownPurpose = purpose, genericDelivery = false} = {}) {
  const key = challengeKey(email,purpose);
  const redis = await ticketRedis();
  const code = String(randomInt(1_000_000)).padStart(6,'0');
  const id = randomBytes(16).toString('hex');
  const allowed = await redis.eval(issue,{ keys:[key,challengeKey(email,cooldownPurpose)+':cooldown','auth:mail-limit:'+digest(email)],
    arguments:[digest(email,purpose,id,code),id,previousId,deliver?'1':'0'] });
  if (allowed === -1) throw new HttpError(400,'INVALID_CODE','Invalid or expired login challenge');
  if (!allowed) throw new HttpError(429,'EMAIL_LIMIT','Please wait before requesting another code');
  if (deliver) {
    try { await mail.sendCode(email,purpose,code); }
    catch (error) {
      if (!genericDelivery) throw error;
      console.error('Password recovery email delivery failed');
    }
  }
  return id;
}
export async function verifyCode(email,purpose,code,challengeId) {
  const key = challengeKey(email,purpose);
  const redis = await ticketRedis();
  const id = challengeId ?? await redis.hGet(key,'id');
  if (!id || !await redis.eval(consume,{keys:[key],arguments:[digest(email,purpose,id,code),id]})) {
    throw new HttpError(400,'INVALID_CODE','Invalid or expired code');
  }
}
