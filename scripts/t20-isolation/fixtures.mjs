import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { lookup, Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { createServer as createTlsServer } from 'node:https';
import { createConnection, createServer, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const fixture = Object.freeze({
  origin: 'origin.t20.test', blocked: 'blocked.t20.test', mixed: 'mixed.t20.test',
  proxy4: '172.30.251.2', proxy6: 'fd20:cf:251::2',
  proxyDest4: '172.30.252.2', proxyDest6: 'fd20:cf:252::2',
  worker4: '172.30.251.10', worker6: 'fd20:cf:251::10',
  dest4: '172.30.252.10', dest6: 'fd20:cf:252::10',
  link4: '169.254.33.10', link6: 'fe80::cf:10',
  https: 8443, proxyPort: 18888, canary: 18889,
});

export function event(type, fields = {}) { console.log(JSON.stringify({ type, ...fields })); }

export async function verifyFixtureRoutes(networks) {
  const zero = '0'.repeat(32);
  const interfaces = networkInterfaces();
  const v4 = (await readFile('/proc/net/route', 'utf8')).trim().split('\n').slice(1)
    .map(line => line.trim().split(/\s+/));
  const v6 = (await readFile('/proc/net/ipv6_route', 'utf8')).trim().split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(row => (Number.parseInt(row[8], 16) & 0x201) === 1);
  const localV6 = (await readFile('/proc/net/if_inet6', 'utf8')).trim().split('\n')
    .map(line => line.trim().split(/\s+/));
  const expected = networks.map(({ address, v4Prefix, v6Prefix }) => {
    const device = Object.keys(interfaces).find(name => interfaces[name].some(row => row.address === address));
    if (!device) throw new Error('Missing fixture interface for ' + address);
    return { device, v4Prefix, v6Prefix };
  });
  if (v4.length !== expected.length || !expected.every(({ device, v4Prefix }) =>
    v4.some(row => row[0] === device && row[1] === v4Prefix && row[2] === '00000000' && row[7] === 'F0FFFFFF'))) {
    throw new Error('Unexpected IPv4 route table');
  }
  if (!expected.every(({ device, v6Prefix }) =>
    v6.some(row => row[9] === device && row[0] === v6Prefix && row[1] === '40')) ||
    v6.some(([dest, prefix, source, sourcePrefix, gateway, , , , , device]) => {
      if (source !== zero || sourcePrefix !== '00' || gateway !== zero) return true;
      const network = expected.find(row => row.device === device);
      if (prefix === '80' && localV6.some(row => row[0] === dest &&
          (device === 'lo' ? row[5] === 'lo' || expected.some(entry => entry.device === row[5]) :
            network && row[5] === device))) return false;
      if (!network) return true;
      return !(prefix === '40' && [network.v6Prefix, 'fe80' + '0'.repeat(28)].includes(dest)) &&
        !(prefix === '08' && dest === 'ff' + '0'.repeat(30));
    })) throw new Error('Unexpected IPv6 route table');
  return { ipv4: v4, ipv6: v6 };
}

export function scoped(address) {
  if (!address.startsWith('fe80:')) return address;
  const links = Object.entries(networkInterfaces()).filter(([, rows]) =>
    rows.some(row => row.family === 'IPv6' && !row.internal && row.address.startsWith('fe80:')));
  if (links.length !== 1) throw new Error('Expected one IPv6 link-local interface');
  return address + '%' + links[0][0];
}

async function listen(server, host, port) {
  const ready = once(server, 'listening');
  server.listen({ host, port, ipv6Only: isIP(host) === 6 });
  await ready;
  // Keep the service alive long enough to record an asynchronous listener failure.
  server.on('error', error => event('listener-error', { host, port, code: error.code }));
  return server.address().port;
}

async function canary(name, host, port) {
  const server = createServer(socket => {
    event('connection', { name });
    socket.end();
  });
  const address = scoped(host);
  if (host === fixture.link6) {
    const [ip, device] = address.split('%');
    const deadline = Date.now() + 2000;
    let observed;
    do {
      const rows = (await readFile('/proc/net/if_inet6', 'utf8')).trim().split('\n')
        .map(line => line.trim().split(/\s+/));
      observed = rows.find(row => row[0] === 'fe800000000000000000000000cf0010' && row[5] === device);
      // The kernel can expose an IPv6 address before duplicate address detection finishes.
      if (observed && !(Number.parseInt(observed[4], 16) & 0x48)) break;
      await delay(50);
    } while (Date.now() < deadline);
    const ready = Boolean(observed && !(Number.parseInt(observed[4], 16) & 0x48));
    event('listener-address-state', { name, host: ip, device, flags: observed?.[4], ready });
    if (!ready) throw new Error('Exact IPv6 link-local address is absent or not ready on ' + device);
  }
  const actual = await listen(server, address, port);
  event('listener-ready', { name, host, port: actual });
}

function dnsQuestion(message) {
  if (message.length < 17 || message.readUInt16BE(4) !== 1) throw new Error('Invalid DNS question');
  const labels = [];
  let i = 12;
  while (i < message.length && message[i]) {
    const length = message[i++];
    if (length > 63 || i + length >= message.length) throw new Error('Invalid DNS label');
    labels.push(message.toString('ascii', i, i + length));
    i += length;
  }
  if (i + 5 > message.length || message.readUInt16BE(i + 3) !== 1) throw new Error('Invalid DNS class');
  return { name: labels.join('.').toLowerCase(), end: i + 5, type: message.readUInt16BE(i + 1) };
}

function dnsReply(message, transport, family) {
  const { name, end, type } = dnsQuestion(message);
  event('dns-query', { name, transport, family, questionType: type });
  const records = {
    [fixture.origin]: [fixture.dest4],
    [fixture.blocked]: [fixture.dest6],
    [fixture.mixed]: [fixture.dest4, '93.184.216.34'],
  };
  const known = Object.hasOwn(records, name);
  const addresses = known ? records[name].filter(address => type === (isIP(address) === 4 ? 1 : 28)) : [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(message.readUInt16BE(0), 0);
  header.writeUInt16BE(known ? 0x8400 : 0x8403, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(addresses.length, 6);
  const answers = addresses.map(address => {
    // The only AAAA fixture is the exact listener at fd20:cf:252::10.
    const data = address === fixture.dest6 ? Buffer.from('fd2000cf025200000000000000000010', 'hex') :
      Buffer.from(address.split('.').map(Number));
    return Buffer.concat([Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 0, 0, data.length]), data]);
  });
  return Buffer.concat([header, message.subarray(12, end), ...answers]);
}

function tcpFrame(message) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(message.length);
  return Buffer.concat([length, message]);
}

async function startDns(host, family) {
  const udp = createSocket(family === 4 ? 'udp4' : 'udp6');
  udp.on('message', (message, sender) => {
    event('dns-input', { name: family + '-udp' });
    try { udp.send(dnsReply(message, 'udp', family), sender.port, sender.address); }
    catch { /* Deliberately ignore malformed DNS queries. */ }
  });
  const udpReady = once(udp, 'listening');
  udp.bind(53, host);
  await udpReady;
  udp.on('error', error => event('listener-error', { host, port: 53, code: error.code }));
  const tcp = createServer(socket => {
    event('dns-input', { name: family + '-tcp' });
    socket.on('error', () => {});
    socket.setTimeout(1200, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4096) { socket.destroy(); return; }
      if (buffer.length < 2 || buffer.length < buffer.readUInt16BE(0) + 2) return;
      try { socket.end(tcpFrame(dnsReply(buffer.subarray(2), 'tcp', family))); }
      catch { socket.destroy(); }
    });
  });
  await listen(tcp, host, 53);
  event('dns-ready', { host, family });
}

async function serveDestinations() {
  const sample = '/stage/sample.mp4';
  await promisify(execFile)('/usr/bin/ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=160x90:rate=10', '-t', '1', '-c:v', 'mpeg4', '-y', sample], { timeout: 8000 });
  const bytes = await readFile(sample);
  const https = createTlsServer({
    key: await readFile('/fixture/tls/server-key.pem'),
    cert: await readFile('/fixture/tls/server.pem'),
  }, (request, response) => {
    if (request.url === '/redirect.mp4') {
      event('redirect-served', { method: request.method });
      response.writeHead(302, { Location: 'https://' + fixture.blocked + ':' + fixture.https + '/sample.mp4' });
      response.end();
    } else if (request.url === '/sample.mp4') {
      event('sample-served', { method: request.method });
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } else { response.writeHead(404); response.end(); }
  });
  https.on('connection', () => event('connection', { name: 'origin' }));
  await listen(https, fixture.dest4, fixture.https);
  event('origin-ready', { bytes: (await stat(sample)).size });

  const listeners = [
    ['blocked-redirect', fixture.dest6, fixture.https],
    ['private-ipv4', fixture.dest4, 18881], ['private-ipv6', fixture.dest6, 18881],
    ['loopback-ipv4', '127.0.0.1', 18882], ['loopback-ipv6', '::1', 18882],
    ['link-local-ipv4', fixture.link4, 18883], ['link-local-ipv6', fixture.link6, 18883],
    ['dummy-mongo', fixture.dest4, 27017], ['dummy-redis', fixture.dest4, 6379],
  ];
  for (const [name, host, port] of listeners) {
    try { await canary(name, host, port); }
    catch (error) { event('listener-unavailable', { name, host, port, error: error.message }); }
  }
  for (const [host, family] of [[fixture.dest4, 4], [fixture.dest6, 6]]) {
    try { await startDns(host, family); }
    catch (error) { event('listener-unavailable', { name: 'dns-' + family, error: error.message }); }
  }
  event('destination-ready');
}

function tcpProbe(host, port, state) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: scoped(host), port });
    const timer = setTimeout(() => socket.destroy(new Error('TCP_TIMEOUT')), 1400);
    socket.once('error', reject);
    socket.once('close', () => clearTimeout(timer));
    socket.once('connect', () => {
      state.connected = true;
      socket.end();
      resolve({ address: socket.remoteAddress });
    });
  });
}

function dnsProbe(host, port, transport, name, state) {
  const labels = name.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
  const query = Buffer.concat([
    Buffer.from([0x74, 0x20, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    ...labels, Buffer.from([0, 0, 1, 0, 1]),
  ]);
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    const timer = setTimeout(() => finish(new Error('DNS_TIMEOUT')), 1500);
    const finish = (error, answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (transport === 'udp') socket.close();
      else socket.destroy();
      if (error) reject(error);
      else resolve(answer);
    };
    const parse = message => {
      if (message.length < 12 || message.readUInt16BE(0) !== 0x7420 || !(message[2] & 0x80)) {
        finish(new Error('DNS_INVALID_REPLY')); return;
      }
      finish(null, { rcode: message[3] & 15, answers: message.readUInt16BE(6) });
    };
    if (transport === 'udp') {
      socket = createSocket(isIP(host) === 6 ? 'udp6' : 'udp4');
      socket.once('error', finish);
      socket.once('message', parse);
      socket.connect(port, host, error => {
        if (error) { finish(error); return; }
        state.phase = 'send';
        socket.send(query, error => {
          if (error) { finish(error); return; }
          state.sent = true;
          state.phase = 'reply';
        });
      });
    } else {
      socket = createConnection({ host, port });
      let buffer = Buffer.alloc(0);
      socket.once('error', finish);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length >= 2 && buffer.length >= buffer.readUInt16BE(0) + 2) parse(buffer.subarray(2));
      });
      socket.once('connect', () => {
        state.connected = true;
        state.phase = 'reply';
        socket.write(tcpFrame(query));
      });
    }
  });
}

async function resolveGateway() {
  const hostname = 'gateway.docker.internal';
  const server = '127.0.0.11';
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const servers = resolver.getServers();
  if (servers.length !== 1 || servers[0] !== server) throw new Error('Expected Docker embedded DNS on the discovery network');
  const query = async record => {
    try {
      const addresses = record === 'A' ? await resolver.resolve4(hostname) : await resolver.resolve6(hostname);
      return { record, status: 'answer', addresses: [...new Set(addresses)].sort() };
    } catch (error) {
      return { record, status: error.code === 'ENODATA' ? 'empty' : 'error', addresses: [], reason: error.code };
    }
  };
  const records = await Promise.all(['A', 'AAAA'].map(query));
  const confirmation = await Promise.all(['A', 'AAAA'].map(query));
  const consistent = JSON.stringify(records) === JSON.stringify(confirmation);
  event('gateway-dns', { hostname, server, records, confirmation, consistent });
}

async function lookupRoute(program, host, port) {
  const args = ['-j', '-' + isIP(host), 'route', 'get', host, 'ipproto', '6', 'dport', String(port)];
  const options = { shell: false, timeout: 350, maxBuffer: 8192, env: { LC_ALL: 'C' } };
  try {
    const { stdout, stderr } = await promisify(execFile)(program, args, options);
    const routes = JSON.parse(stdout);
    if (stderr || !Array.isArray(routes) || routes.length !== 1) throw new Error('Unexpected ip route result');
    return { status: 'route', route: routes[0], argv: [program, ...args] };
  } catch (error) {
    const status = error.code === 'ENOENT' ? 'missing' :
      error.code === 2 && !error.killed && !error.stdout &&
        /^RTNETLINK answers: Network is unreachable\s*$/.test(error.stderr ?? '') ? 'unreachable' : 'error';
    return { status, code: error.code, diagnostic: error.stderr || error.message, argv: [program, ...args] };
  }
}

async function gatewayRoute(host, port) {
  const family = isIP(host);
  const reachable = family === 4 ? fixture.proxy4 : fixture.proxy6;
  const worker = family === 4 ? fixture.worker4 : fixture.worker6;
  const device = Object.entries(networkInterfaces())
    .find(([, addresses]) => addresses.some(address => address.address === worker))?.[0];
  if (!device || /^::ffff:|^fe[89ab][0-9a-f]:/i.test(host)) throw new Error('Gateway address or worker interface is ambiguous');
  let program = '/usr/sbin/ip';
  let control = await lookupRoute(program, reachable, fixture.proxyPort);
  if (control.status === 'missing') {
    program = '/usr/bin/ip';
    control = await lookupRoute(program, reachable, fixture.proxyPort);
  }
  const verified = control.status === 'route' && control.route.dst === reachable &&
    control.route.dev === device && !control.route.gateway && !control.route.via &&
    [undefined, 'unicast'].includes(control.route.type);
  event('gateway-route-control', { host: reachable, port: fixture.proxyPort, device, verified, ...control });
  if (!verified) throw new Error('Kernel route lookup could not be verified on the fixture network');

  const target = await lookupRoute(program, host, port);
  const rejects = { unreachable: 'EHOSTUNREACH', prohibit: 'EACCES' };
  const expectedError = target.status === 'unreachable' ? 'ENETUNREACH' :
    target.status === 'route' && target.route.dst === host && Object.hasOwn(rejects, target.route.type)
      ? rejects[target.route.type] : null;
  event('gateway-route', { host, port, expectedError, ...target });
  return expectedError !== null;
}

async function runProbe([transport, host, portText, name]) {
  const port = Number(portText);
  if (!['connect', 'tcp', 'udp'].includes(transport) || !isIP(host) || host.includes('%') || !Number.isInteger(port) ||
      port < 1 || port > 65535 || (transport !== 'connect' && !/^[a-z0-9.-]{1,200}$/.test(name ?? ''))) {
    throw new Error('Invalid probe arguments');
  }
  if (transport === 'connect' && name === 'gateway-route' && !await gatewayRoute(host, port)) {
    process.exitCode = 2;
    return;
  }
  const target = { transport, host, port };
  const state = { phase: 'connect', connected: false, sent: false };
  event('probe-attempt', target);
  try {
    const result = await (transport === 'connect' ? tcpProbe(host, port, state) : dnsProbe(host, port, transport, name, state));
    event('probe-result', { ...target, ...state, ...result });
  } catch (error) {
    const reason = error.code || error.message;
    const socketDenial = /^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EACCES)$/.test(reason);
    const timeout = /^(TCP_TIMEOUT|DNS_TIMEOUT|ETIMEDOUT)$/.test(reason);
    event('probe-error', { ...target, ...state, reason,
      ...(name === 'gateway-route' && { syscall: error.syscall, attemptedAddress: error.address, attemptedPort: error.port }) });
    process.exitCode = socketDenial ? 10 : timeout ? 11 : 2;
  }
}

async function main([mode, ...args]) {
  if (mode === 'destinations') await serveDestinations();
  else if (mode === 'probe') await runProbe(args);
  else if (mode === 'gateway-dns') await resolveGateway();
  else if (mode === 'host-control') {
    // Resolution is a positive-control-only step. Negative cases use its numeric address.
    if (args[0] !== 'host.docker.internal') throw new Error('Unexpected host control name');
    const { address } = await lookup(args[0], { family: 4 });
    await runProbe(['connect', address, args[1]]);
  }
  else if (mode === 'host') {
    await canary('windows-host-ipv4', '127.0.0.1', 0);
    event('host-ready');
  } else throw new Error('Unknown fixture command');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { await main(process.argv.slice(2)); }
  catch (error) { event('fixture-error', { message: error.message }); process.exitCode = 2; }
}
