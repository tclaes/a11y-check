// Forward proxy that only connects to public internet addresses.
//
// The audit browser sends all its traffic through this, so redirects,
// subresources and WebSockets are covered too. The proxy connects to the exact
// address it checked, which also rules out DNS rebinding.
const dns = require('dns');
const http = require('http');
const net = require('net');

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8],       // "this" network
  ['10.0.0.0', 8],      // private
  ['100.64.0.0', 10],   // carrier-grade NAT
  ['127.0.0.0', 8],     // loopback
  ['169.254.0.0', 16],  // link-local, cloud metadata
  ['172.16.0.0', 12],   // private
  ['192.0.0.0', 24],    // protocol assignments
  ['192.0.2.0', 24],    // documentation
  ['192.168.0.0', 16],  // private
  ['198.18.0.0', 15],   // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24],  // documentation
  ['224.0.0.0', 4],     // multicast
  ['240.0.0.0', 4],     // reserved, broadcast
].forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv4'));
[
  ['2001::', 32],       // Teredo, embeds an IPv4 address
  ['2001:db8::', 32],   // documentation
  ['2002::', 16],       // 6to4, embeds an IPv4 address
].forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv6'));

// Public IPv6 is allocated from 2000::/3. Everything else (loopback, ULA,
// link-local, IPv4-mapped, NAT64) is refused.
const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address) {
  switch (net.isIP(address)) {
    case 4: return !blocked.check(address, 'ipv4');
    case 6: return globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    default: return false;
  }
}

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

// Resolves a hostname to one address, and throws ERR_PRIVATE_ADDRESS when any
// of its addresses isn't public.
async function resolvePublic(hostname, isAllowed = isPublicAddress) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = await dns.promises.lookup(host, { all: true });
  if (addresses.length === 0) throw codedError('ENOTFOUND');
  if (!addresses.every(({ address }) => isAllowed(address))) throw codedError('ERR_PRIVATE_ADDRESS');
  return (addresses.find(({ family }) => family === 4) || addresses[0]).address;
}

// Starts the proxy on a random loopback port. `lastFailure` holds the code of the
// last failed connection, because the browser only reports that the proxy
// failed. `isAllowed` can be replaced in tests.
async function startPublicProxy({ isAllowed = isPublicAddress } = {}) {
  let lastFailure = null;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url);
      if (target.protocol !== 'http:') throw codedError('ERR_UNSUPPORTED_PROTOCOL');
      const address = await resolvePublic(target.hostname, isAllowed);
      if (req.socket.destroyed) return; // closed during the lookup
      const upstream = http.request(
        {
          host: address,
          port: target.port || 80,
          method: req.method,
          path: target.pathname + target.search,
          headers: withoutProxyHeaders(req.headers),
          setHost: false,
        },
        (reply) => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.on('error', () => res.destroy());
          reply.pipe(res);
        }
      );
      upstream.on('error', (err) => {
        lastFailure = err.code;
        req.socket.destroy();
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch (err) {
      // Drop the connection rather than send an error page, which the browser
      // would load and audit as if it were the site.
      lastFailure = err.code;
      req.socket.destroy();
    }
  });

  // HTTPS and WebSockets
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      const target = new URL(`http://${req.url}`);
      const port = Number(req.url.slice(req.url.lastIndexOf(':') + 1));
      const address = await resolvePublic(target.hostname, isAllowed);
      if (client.destroyed) return; // closed during the lookup
      const upstream = net.connect(port, address);
      sockets.add(upstream);
      upstream.on('close', () => {
        sockets.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
      upstream.on('error', (err) => {
        lastFailure = err.code;
      });
      upstream.on('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    } catch (err) {
      lastFailure = err.code;
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get lastFailure() { return lastFailure; },
    close() {
      server.close();
      sockets.forEach((socket) => socket.destroy());
    },
  };
}

function withoutProxyHeaders(headers) {
  const { 'proxy-connection': _connection, 'proxy-authorization': _authorization, ...rest } = headers;
  return rest;
}

module.exports = { isPublicAddress, resolvePublic, startPublicProxy };
