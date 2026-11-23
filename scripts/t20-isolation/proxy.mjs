import { BlockList, createConnection, isIP } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fixture, verifyFixtureRoutes } from './fixtures.mjs';

const v4 = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) v4.addSubnet(address, bits);

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  specialV6.addSubnet(address, bits, 'ipv6');
}

function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !v4.check(address);
  return family === 6 && !address.includes('%') &&
    globalV6.check(address, 'ipv6') && !specialV6.check(address, 'ipv6');
}

function approvedAddresses(host, port, addresses, allowFixture = false) {
  if (allowFixture && host === fixture.origin && port === fixture.https &&
      addresses.length === 1 && addresses[0] === fixture.dest4) return addresses;
  if (!addresses.length || addresses.some(address => !publicAddress(address))) {
    throw new Error('NON_PUBLIC_ADDRESS');
  }
  return addresses;
}

const resolver = new Resolver({ timeout: 1500, tries: 1 });
resolver.setServers([fixture.dest4]);

async function resolveAddresses(host) {
  const query = async resolve => {
    try { return await resolve.call(resolver, host); }
    catch (error) {
      if (error.code === 'ENODATA') return [];
      throw error;
    }
  };
  const [ipv4, ipv6] = await Promise.all([query(resolver.resolve4), query(resolver.resolve6)]);
  return [...ipv4, ...ipv6];
}

function event(type, fields = {}) { console.log(JSON.stringify({ type, ...fields })); }

async function verifyRoutes() {
  const forwarding = Object.fromEntries(await Promise.all([
    'ipv4/ip_forward', 'ipv6/conf/all/forwarding', 'ipv6/conf/default/forwarding',
  ].map(async name => [name, (await readFile('/proc/sys/net/' + name, 'utf8')).trim()])));
  if (Object.values(forwarding).some(value => value !== '0')) {
    throw new Error('Proxy IP forwarding is not disabled');
  }
  const routes = await verifyFixtureRoutes([
    { address: fixture.proxy4, v4Prefix: '00FB1EAC', v6Prefix: 'fd2000cf025100000000000000000000' },
    { address: fixture.proxyDest4, v4Prefix: '00FC1EAC', v6Prefix: 'fd2000cf025200000000000000000000' },
  ]);
  event('proxy-routes', { ...routes, forwarding });
}

async function verifyClassifier() {
  const { origin, https, dest4, dest6, mixed } = fixture;
  const originAddresses = await resolveAddresses(origin);
  const mixedAddresses = await resolveAddresses(mixed);
  const cases = [
    [origin, originAddresses, 'fixture-disabled'],
    [mixed, mixedAddresses, 'mixed-dns'],
    ...['127.0.0.1', '169.254.33.10', '::1', 'fe80::1', '::ffff:127.0.0.1', dest6]
      .map(address => [origin, [address], address]),
  ];
  if (originAddresses.length !== 1 || originAddresses[0] !== dest4 ||
      !mixedAddresses.some(publicAddress) || !mixedAddresses.includes(dest4)) {
    throw new Error('Unexpected DNS classifier fixture answers');
  }
  for (const [host, addresses, name] of cases) {
    try { approvedAddresses(host, https, addresses); }
    catch (error) {
      if (error.message !== 'NON_PUBLIC_ADDRESS') throw error;
      event('classifier-denied', { name, addresses });
      continue;
    }
    throw new Error('Non-public answer accepted: ' + name);
  }
  approvedAddresses(origin, https, originAddresses, true);
}

function runProxy() {
  const proxy = createServer({ maxHeaderSize: 4096, headersTimeout: 2500, requestTimeout: 3500 },
    (_request, response) => { response.writeHead(405); response.end(); });
  proxy.maxConnections = 16;
  proxy.on('connect', async (request, client, head) => {
    const authority = request.url;
    client.on('error', () => {});
    client.setTimeout(5000, () => client.destroy());
    const deny = (reason, status = '403 Forbidden') => {
      event('connect-denied', { authority, reason, status: Number(status.slice(0, 3)) });
      client.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    };
    if (authority !== fixture.origin + ':' + fixture.https) {
      deny('DESTINATION_NOT_ALLOWED');
      return;
    }
    let address;
    try {
      [address] = approvedAddresses(fixture.origin, fixture.https, await resolveAddresses(fixture.origin), true);
      if (address !== fixture.dest4) throw new Error('FIXTURE_ADDRESS_MISMATCH');
    } catch (error) {
      deny(error.code || error.message);
      return;
    }
    if (client.destroyed) return;
    const upstream = createConnection({ host: address, port: fixture.https, family: 4 });
    let connected = false;
    upstream.setTimeout(4000, () => upstream.destroy(new Error('UPSTREAM_TIMEOUT')));
    upstream.on('error', () => {
      if (connected) client.destroy();
      else if (!client.destroyed) deny('UPSTREAM_UNAVAILABLE', '502 Bad Gateway');
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => { if (connected) client.destroy(); });
    upstream.once('connect', () => {
      if (client.destroyed) { upstream.destroy(); return; }
      connected = true;
      event('connect-allowed', { authority, address });
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  proxy.listen(fixture.proxyPort, fixture.proxy4, () => event('proxy-ready'));

  // The destination-side canaries are reachable only from the positive-control network.
  for (const [host, family] of [[fixture.proxyDest4, 4], [fixture.proxyDest6, 6]]) {
    const canary = createServer((_request, response) => response.end());
    canary.on('connection', socket => {
      event('proxy-canary-connection', { name: 'proxy-interface-' + family, address: socket.remoteAddress });
      socket.end();
    });
    canary.listen({ port: fixture.canary, host, ipv6Only: family === 6 },
      () => event('proxy-canary-ready-' + family));
  }
}

if (process.argv[2] === 'classify') await verifyClassifier();
else if (process.argv[2] === 'routes') await verifyRoutes();
else if (process.argv[2] === 'redirect-target') {
  const addresses = await resolveAddresses(fixture.blocked);
  if (addresses.length !== 1 || addresses[0] !== fixture.dest6) throw new Error('Redirect DNS address differs from its listener');
  event('redirect-address', { hostname: fixture.blocked, address: addresses[0], port: fixture.https });
}
else if (process.argv.length === 2) runProxy();
else throw new Error('Unknown proxy command');
