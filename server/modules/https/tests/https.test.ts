import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';

import { ensureHttpsCredentials, isHttpsEnabled, isServerCertificateCurrent, watchHttpsCredentials } from '../https-certificate.service.js';
import { createDualProtocolListener } from '../https-listener.service.js';

test('HTTPS is on unless HTTPS is set to false, 0, no or off', () => {
  const previous = process.env.HTTPS;
  try {
    delete process.env.HTTPS;
    assert.equal(isHttpsEnabled(), true);
    for (const value of ['', 'true', '1', 'yes']) {
      process.env.HTTPS = value;
      assert.equal(isHttpsEnabled(), true, value);
    }
    for (const value of ['false', 'FALSE', '0', 'no', 'off', ' off ']) {
      process.env.HTTPS = value;
      assert.equal(isHttpsEnabled(), false, value);
    }
  } finally {
    if (previous === undefined) delete process.env.HTTPS;
    else process.env.HTTPS = previous;
  }
});

async function withCertificateDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-https-'));
  const previous = { dir: process.env.HTTPS_CERT_DIR, hosts: process.env.HTTPS_HOSTS };
  process.env.HTTPS_CERT_DIR = directory;
  try {
    return await run(directory);
  } finally {
    process.env.HTTPS_CERT_DIR = previous.dir;
    process.env.HTTPS_HOSTS = previous.hosts;
    if (previous.dir === undefined) delete process.env.HTTPS_CERT_DIR;
    if (previous.hosts === undefined) delete process.env.HTTPS_HOSTS;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function request(
  client: typeof http | typeof https,
  url: string,
  options: https.RequestOptions = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    client
      .get(url, options, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
      })
      .on('error', reject);
  });
}

test('generates a local CA and a server certificate it signed for this machine', async () => {
  await withCertificateDirectory(async (directory) => {
    process.env.HTTPS_HOSTS = 'cloudcli.lan,10.9.8.7';
    const credentials = await ensureHttpsCredentials();

    assert.equal(credentials.caCertPath, path.join(directory, 'ca.crt'));
    const ca = new X509Certificate(fs.readFileSync(credentials.caCertPath!, 'utf8'));
    const server = new X509Certificate(credentials.cert);
    assert.equal(ca.ca, true);
    assert.equal(server.ca, false);
    assert.ok(server.checkIssued(ca) && server.verify(ca.publicKey));
    for (const name of ['DNS:localhost', 'DNS:cloudcli.lan', 'IP Address:127.0.0.1', 'IP Address:10.9.8.7']) {
      assert.ok(server.subjectAltName?.includes(name), `missing ${name} in ${server.subjectAltName}`);
    }
    assert.equal(fs.statSync(path.join(directory, 'ca.key')).mode & 0o777, 0o600);
  });
});

test('reuses the server certificate until the machine gains an address it does not cover', async () => {
  await withCertificateDirectory(async () => {
    const first = await ensureHttpsCredentials();
    const second = await ensureHttpsCredentials();
    assert.equal(second.cert, first.cert);

    process.env.HTTPS_HOSTS = '10.1.2.3';
    const third = await ensureHttpsCredentials();
    assert.notEqual(third.cert, first.cert);
    assert.ok(new X509Certificate(third.cert).subjectAltName?.includes('IP Address:10.1.2.3'));
  });
});

test('treats a certificate close to expiry or from another CA as stale', async () => {
  await withCertificateDirectory(async () => {
    const credentials = await ensureHttpsCredentials();
    const caPem = fs.readFileSync(credentials.caCertPath!, 'utf8');
    const required = { dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] };
    assert.equal(isServerCertificateCurrent(credentials.cert, caPem, required), true);

    const expiresAt = Date.parse(new X509Certificate(credentials.cert).validTo);
    assert.equal(isServerCertificateCurrent(credentials.cert, caPem, required, expiresAt - 24 * 60 * 60 * 1000), false);
    assert.equal(isServerCertificateCurrent(credentials.cert, credentials.cert, required), false);
  });
});

test('serves HTTPS and loopback HTTP on one port, and upgrades WebSocket-style requests over TLS', async () => {
  await withCertificateDirectory(async () => {
    const credentials = await ensureHttpsCredentials();
    const app = http.createServer((req, res) => {
      res.end(`${(req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'} ${req.url}`);
    });
    app.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n');
    });

    const listener = createDualProtocolListener(app, credentials);
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const { port } = listener.address() as AddressInfo;
    const ca = fs.readFileSync(credentials.caCertPath!, 'utf8');

    try {
      const secure = await request(https, `https://localhost:${port}/secure?x=1`, { ca });
      assert.deepEqual([secure.status, secure.body], [200, 'https /secure?x=1']);

      const plain = await request(http, `http://127.0.0.1:${port}/plain`);
      assert.deepEqual([plain.status, plain.body], [200, 'http /plain']);

      const upgraded = await new Promise<number>((resolve, reject) => {
        https
          .request({ host: 'localhost', port, path: '/ws', ca, headers: { Connection: 'Upgrade', Upgrade: 'test' } })
          .on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode ?? 0); })
          .on('error', reject)
          .end();
      });
      assert.equal(upgraded, 101);

      await assert.rejects(request(https, `https://localhost:${port}/`), /self.signed|unable to verify|issuer/i);
    } finally {
      listener.close();
    }
  });
});

/** The SHA-256 fingerprint of the certificate a fresh TLS connection to the port is served. */
function servedFingerprint(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, servername: 'localhost', rejectUnauthorized: false }, () => {
      resolve(socket.getPeerCertificate().fingerprint256);
      socket.end();
    });
    socket.on('error', reject);
  });
}

const fingerprintOf = (pem: string) => new X509Certificate(pem).fingerprint256;

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('picks up a renewed HTTPS_CERT_FILE/HTTPS_KEY_FILE without a restart, and ignores a mismatched pair', async () => {
  // Two unrelated certificates stand in for "before" and "after" an acme renewal.
  const first = await withCertificateDirectory(() => ensureHttpsCredentials());
  const renewed = await withCertificateDirectory(() => ensureHttpsCredentials());

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-acme-'));
  const certFile = path.join(directory, 'fullchain.pem');
  const keyFile = path.join(directory, 'key.pem');
  fs.writeFileSync(certFile, first.cert);
  fs.writeFileSync(keyFile, first.key);
  const previous = { cert: process.env.HTTPS_CERT_FILE, key: process.env.HTTPS_KEY_FILE };
  process.env.HTTPS_CERT_FILE = certFile;
  process.env.HTTPS_KEY_FILE = keyFile;

  const credentials = await ensureHttpsCredentials();
  assert.equal(credentials.caCertPath, null);
  const listener = createDualProtocolListener(http.createServer((_req, res) => res.end('ok')), credentials);
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as AddressInfo;
  const stop = watchHttpsCredentials(credentials, listener.setCredentials, 20);

  try {
    assert.equal(await servedFingerprint(port), fingerprintOf(first.cert));

    fs.writeFileSync(certFile, renewed.cert);
    fs.writeFileSync(keyFile, renewed.key);
    await waitFor(async () => (await servedFingerprint(port)) === fingerprintOf(renewed.cert));

    // A renewal caught half-written: the new certificate with the old key.
    fs.writeFileSync(certFile, first.cert);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(await servedFingerprint(port), fingerprintOf(renewed.cert));
  } finally {
    stop();
    listener.close();
    if (previous.cert === undefined) delete process.env.HTTPS_CERT_FILE; else process.env.HTTPS_CERT_FILE = previous.cert;
    if (previous.key === undefined) delete process.env.HTTPS_KEY_FILE; else process.env.HTTPS_KEY_FILE = previous.key;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
