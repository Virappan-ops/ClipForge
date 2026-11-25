import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { BlockList, createConnection, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { authorized, exactVideoBytes, jobPath, maxBytes, proxyAddress, readJob, validKey, workerUrl } from './protocol.mjs';

const blocked4 = new BlockList();
for (const [address, length] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked4.addSubnet(address, length);
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new BlockList();
for (const [address, length] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked6.addSubnet(address, length, 'ipv6');
}

export function publicAddress(address) {
  const family = isIP(address);
  return (family === 4 && !blocked4.check(address)) || (family === 6 && !address.includes('%') &&
    global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6'));
}

export async function connectTarget(authority, resolver) {
  const hostname = /^([a-z0-9.-]{1,253}):443$/u.exec(authority)?.[1];
  const allowed = ['www.youtube.com', 'youtube.com', 'youtubei.googleapis.com'];
  if (!hostname || (!allowed.includes(hostname) && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.googlevideo\.com$/u.test(hostname))) {
    throw new Error('Destination denied');
  }
  const resolve = async (method) => {
    try { return await resolver[method](hostname); }
    catch (error) { if (error.code === 'ENODATA') return []; throw error; }
  };
  const answers = (await Promise.all([resolve('resolve4'), resolve('resolve6')])).flat();
  if (!answers.length || answers.some((ip) => !publicAddress(ip))) throw new Error('Address denied');
  return { host: answers[0], port: 443, family: isIP(answers[0]) };
}

export function createProxy({ resolver = new Resolver({ timeout: 1500, tries: 1 }), dial = createConnection } = {}) {
  const server = createServer({ headersTimeout: 5000, maxHeaderSize: 4096 }, (_req, res) => res.writeHead(405).end());
  server.maxConnections = 16;
  server.on('connect', async (request, client, head) => {
    client.on('error', () => {});
    client.setTimeout(15_000, () => client.destroy());
    let target;
    try { target = await connectTarget(request.url, resolver); }
    catch { return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
    if (client.destroyed) return;
    const upstream = dial(target);
    let connected = false;
    upstream.setTimeout(15_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!connected) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      else client.destroy();
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => { if (connected) client.destroy(); else client.end(); });
    upstream.once('connect', () => {
      if (client.destroyed) return upstream.destroy();
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  return server;
}

export function createRelay({ key, workerKey, fetchResult = fetch }) {
  let active = false;
  return createServer({ headersTimeout: 5000, requestTimeout: 5000, maxHeaderSize: 4096 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== jobPath) return response.writeHead(404).end();
    if (!authorized(request, key)) return response.writeHead(401).end();
    if (active) return response.writeHead(429).end();
    active = true;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(105_000)]);
    response.once('close', () => { if (!response.writableFinished) abort.abort(); });
    let result;
    try {
      const url = await readJob(request);
      result = await fetchResult(workerUrl, { method: 'POST', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + workerKey, 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
      const size = Number(result.headers.get('content-length'));
      if (!result.ok || !Number.isSafeInteger(size) || size < 1 || size > maxBytes ||
          result.headers.get('content-type') !== 'video/mp4' || !result.body) throw new Error('Invalid worker response');
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': size });
      await pipeline(exactVideoBytes(Readable.fromWeb(result.body), size), response, { signal });
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead([422, 429].includes(result?.status) ? result.status : 502).end();
    } finally {
      abort.abort();
      active = false;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.URL_IMPORT_KEY;
  const workerKey = process.env.URL_IMPORT_WORKER_KEY;
  if (process.env.ALLOW_URL_DOWNLOAD !== 'true' || !validKey(key) || !validKey(workerKey) || key === workerKey) {
    throw new Error('URL import relay is disabled or unconfigured');
  }
  for (const file of ['ipv4/ip_forward', 'ipv6/conf/all/forwarding', 'ipv6/conf/default/forwarding']) {
    if ((await readFile('/proc/sys/net/' + file, 'utf8')).trim() !== '0') throw new Error('Proxy forwarding must be disabled');
  }
  createProxy().listen(18888, proxyAddress);
  createRelay({ key, workerKey }).listen(18891, '172.30.254.2');
}
