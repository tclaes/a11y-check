import { vi, describe, it, expect, beforeAll, afterAll, onTestFinished } from 'vitest';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';

const { isPublicAddress, resolvePublic, startPublicProxy } = (await import('../netlify/lib/public-proxy.js')).default;

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '172.15.0.1', '172.32.0.1', '2606:4700::1111'])('allows %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '224.0.0.1',
    '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'fc00::1', 'fe80::1', '2002:7f00:1::',
    'localhost', '',
  ])('refuses "%s"', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('resolvePublic', () => {
  it('refuses a hostname that resolves to a private address', async () => {
    await expect(resolvePublic('localhost')).rejects.toMatchObject({ code: 'ERR_PRIVATE_ADDRESS' });
  });
});

describe('startPublicProxy', () => {
  let site;
  let host;

  beforeAll(async () => {
    site = http.createServer((req, res) => res.end(`hello ${req.url} ${req.headers.host}`));
    await new Promise((resolve) => { site.listen(0, '127.0.0.1', resolve); });
    host = `127.0.0.1:${site.address().port}`;
  });
  afterAll(() => site.close());

  const withProxy = async (options, run) => {
    const proxy = await startPublicProxy(options);
    try {
      return await run(proxy, Number(new URL(proxy.url).port));
    } finally {
      proxy.close();
    }
  };

  const get = (port) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: `http://${host}/page?q=1`, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });

  const connect = (port) => new Promise((resolve, reject) => {
    let reply = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    socket.on('data', (chunk) => {
      reply += chunk;
      if (reply.endsWith('\r\n\r\n')) socket.write(`GET /tunnel HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('close', () => resolve(reply));
    socket.on('error', reject);
  });

  it('drops HTTP requests to a private address', () =>
    withProxy({}, async (proxy, port) => {
      await expect(get(port)).rejects.toThrow();
      expect(proxy.lastFailure).toBe('ERR_PRIVATE_ADDRESS');
    }));

  it('refuses tunnels to a private address', () =>
    withProxy({}, async (proxy, port) => {
      expect(await connect(port)).toMatch(/^HTTP\/1\.1 403/);
      expect(proxy.lastFailure).toBe('ERR_PRIVATE_ADDRESS');
    }));

  it('forwards HTTP requests and tunnels to an allowed address', () =>
    withProxy({ isAllowed: () => true }, async (proxy, port) => {
      expect(await get(port)).toBe(`hello /page?q=1 ${host}`);
      expect(await connect(port)).toContain('hello /tunnel');
      expect(proxy.lastFailure).toBeNull();
    }));

  it.each([['HTTP', get], ['tunnel', connect]])('opens no %s connection when closed during the lookup', (_name, open) =>
    withProxy({ isAllowed: () => true }, async (proxy, port) => {
      const hits = vi.fn();
      site.on('connection', hits);
      onTestFinished(() => { site.off('connection', hits); });
      let finishLookup;
      const lookup = vi.spyOn(dns.promises, 'lookup').mockImplementation(
        () => new Promise((resolve) => { finishLookup = () => resolve([{ address: '127.0.0.1', family: 4 }]); })
      );
      onTestFinished(() => lookup.mockRestore());
      const request = open(port).catch(() => {});
      await vi.waitFor(() => expect(finishLookup).toBeDefined());
      proxy.close();
      await request;
      finishLookup();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(hits).not.toHaveBeenCalled();
    }));
});
