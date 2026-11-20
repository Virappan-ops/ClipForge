-- Single standalone Redis, DB 0. The record deliberately has no TTL.
local key, op, token, job = KEYS[1], ARGV[1], ARGV[2], ARGV[3]
local epoch = redis.call('INFO', 'server'):match('run_id:(%x+)')
local row = redis.call('HMGET', key, 'epoch', 'state', 'token', 'job', 'deadline')
if not epoch or row[1] ~= epoch or redis.call('PTTL', key) ~= -1 then
    return 'recovery_required'
end
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if row[2] == 'idle' then
    if row[3] or row[4] or row[5] then return 'recovery_required' end
    if op == 'status' then return 'idle' end
    if op ~= 'claim' or not token or token == '' or not job or job == '' then return 'denied' end
    redis.call('HSET', key, 'state', 'held', 'token', token, 'job', job, 'deadline', now + 60000)
    return 'ok'
end
if row[2] ~= 'held' or not row[3] or not row[4] or not tonumber(row[5])
    or tonumber(row[5]) <= now then return 'recovery_required' end
if op == 'status' or op == 'claim' then return 'busy' end
if row[3] ~= token or row[4] ~= job then return 'denied' end
if op == 'renew' then
    redis.call('HSET', key, 'deadline', now + 60000)
elseif op == 'release' then
    redis.call('HDEL', key, 'token', 'job', 'deadline')
    redis.call('HSET', key, 'state', 'idle')
else
    return 'denied'
end
return 'ok'
