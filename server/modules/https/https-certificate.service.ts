import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import selfsigned from 'selfsigned';
import { getAppDataDir } from '@/shared/app-data-dir.js';

/** PEM key/certificate pair the HTTPS listener serves. */
export type HttpsCredentials = {
  key: string;
  cert: string;
  /** Local CA that signed `cert`; null when the operator supplied their own certificate. */
  caCertPath: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
// Long-lived local root: trusting it on a phone once covers every later server cert.
const CA_VALIDITY_DAYS = 3650;
// Apple rejects TLS certificates valid for more than 825 days, even under a user-installed root.
const SERVER_CERT_VALIDITY_DAYS = 397;
const SERVER_CERT_RENEW_BEFORE_DAYS = 30;

function getCertificateDirectory(): string {
  return process.env.HTTPS_CERT_DIR || path.join(getAppDataDir(), 'tls');
}

/** Host names and addresses this machine answers on, so the certificate matches any of them. */
function collectServerNames(): { dnsNames: string[]; ipAddresses: string[] } {
  const dnsNames = new Set(['localhost', os.hostname()]);
  const ipAddresses = new Set(['127.0.0.1', '::1']);

  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === 'IPv4') {
        ipAddresses.add(address.address);
      }
    }
  }

  // HTTPS_HOSTS adds names the machine cannot see itself, such as a DNS alias or NAT address.
  for (const entry of (process.env.HTTPS_HOSTS || '').split(',')) {
    const name = entry.trim();
    if (name) {
      (isIP(name) ? ipAddresses : dnsNames).add(name);
    }
  }

  return { dnsNames: [...dnsNames].filter(Boolean), ipAddresses: [...ipAddresses] };
}

function writePrivateFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

async function createCertificateAuthority(keyPath: string, certPath: string): Promise<void> {
  const now = Date.now();
  const authority = await selfsigned.generate(
    [
      { name: 'commonName', value: `CloudCLI Local CA (${os.hostname()})` },
      { name: 'organizationName', value: 'CloudCLI' },
    ],
    {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notBeforeDate: new Date(now - DAY_MS),
      notAfterDate: new Date(now + CA_VALIDITY_DAYS * DAY_MS),
      extensions: [
        { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      ],
    },
  );
  writePrivateFile(keyPath, authority.private);
  fs.writeFileSync(certPath, authority.cert);
}

async function createServerCertificate(
  authority: { key: string; cert: string },
  keyPath: string,
  certPath: string,
): Promise<void> {
  const now = Date.now();
  const { dnsNames, ipAddresses } = collectServerNames();
  const server = await selfsigned.generate(
    [{ name: 'commonName', value: os.hostname() || 'localhost' }],
    {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notBeforeDate: new Date(now - DAY_MS),
      notAfterDate: new Date(now + SERVER_CERT_VALIDITY_DAYS * DAY_MS),
      ca: authority,
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: [
            ...dnsNames.map((value) => ({ type: 2 as const, value })),
            ...ipAddresses.map((ip) => ({ type: 7 as const, ip })),
          ],
        },
      ],
    },
  );
  writePrivateFile(keyPath, server.private);
  fs.writeFileSync(certPath, server.cert);
}

/**
 * Decides whether the stored server certificate can be served as is. It must be
 * signed by the current CA, not close to expiry, and still name every IPv4
 * address and DNS name the machine answers on (a new LAN address needs a new cert).
 */
export function isServerCertificateCurrent(
  serverCertPem: string,
  caCertPem: string,
  required: { dnsNames: string[]; ipAddresses: string[] } = collectServerNames(),
  now: number = Date.now(),
): boolean {
  try {
    const serverCert = new X509Certificate(serverCertPem);
    const caCert = new X509Certificate(caCertPem);
    if (!serverCert.checkIssued(caCert) || !serverCert.verify(caCert.publicKey)) {
      return false;
    }
    if (Date.parse(serverCert.validTo) - now < SERVER_CERT_RENEW_BEFORE_DAYS * DAY_MS) {
      return false;
    }

    const names = new Set((serverCert.subjectAltName || '').split(',').map((entry) => entry.trim()));
    const hasAllDnsNames = required.dnsNames.every((name) => names.has(`DNS:${name}`));
    // IPv6 spellings vary between encoders, so only IPv4 addresses are compared.
    const hasAllIpv4 = required.ipAddresses
      .filter((ip) => isIP(ip) === 4)
      .every((ip) => names.has(`IP Address:${ip}`));
    return hasAllDnsNames && hasAllIpv4;
  } catch {
    return false;
  }
}

/**
 * Returns the key and certificate to serve over HTTPS.
 *
 * HTTPS_CERT_FILE / HTTPS_KEY_FILE select an operator-supplied certificate.
 * Otherwise a local CA and a server certificate signed by it are kept in
 * ~/.vlink/tls (or HTTPS_CERT_DIR): the CA is created once, and the server
 * certificate is reissued whenever it nears expiry or the machine's addresses change.
 */
export async function ensureHttpsCredentials(): Promise<HttpsCredentials> {
  const configuredCertFile = process.env.HTTPS_CERT_FILE;
  const configuredKeyFile = process.env.HTTPS_KEY_FILE;
  if (configuredCertFile || configuredKeyFile) {
    if (!configuredCertFile || !configuredKeyFile) {
      throw new Error('HTTPS_CERT_FILE and HTTPS_KEY_FILE must be set together.');
    }
    return {
      cert: fs.readFileSync(configuredCertFile, 'utf8'),
      key: fs.readFileSync(configuredKeyFile, 'utf8'),
      caCertPath: null,
    };
  }

  const directory = getCertificateDirectory();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const caKeyPath = path.join(directory, 'ca.key');
  const caCertPath = path.join(directory, 'ca.crt');
  const serverKeyPath = path.join(directory, 'server.key');
  const serverCertPath = path.join(directory, 'server.crt');

  if (!fs.existsSync(caKeyPath) || !fs.existsSync(caCertPath)) {
    await createCertificateAuthority(caKeyPath, caCertPath);
  }
  const authority = { key: fs.readFileSync(caKeyPath, 'utf8'), cert: fs.readFileSync(caCertPath, 'utf8') };

  const serverCertIsCurrent = fs.existsSync(serverKeyPath)
    && fs.existsSync(serverCertPath)
    && isServerCertificateCurrent(fs.readFileSync(serverCertPath, 'utf8'), authority.cert);
  if (!serverCertIsCurrent) {
    await createServerCertificate(authority, serverKeyPath, serverCertPath);
  }

  return {
    key: fs.readFileSync(serverKeyPath, 'utf8'),
    cert: fs.readFileSync(serverCertPath, 'utf8'),
    caCertPath,
  };
}

// acme clients renew a month or more before expiry, so an hourly look is plenty.
const CREDENTIALS_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Re-reads the credentials every hour and hands changed ones to `apply`: a
 * renewed HTTPS_CERT_FILE/HTTPS_KEY_FILE (e.g. from acme.sh or certbot), or a
 * generated server certificate reissued near expiry or after an address change.
 * A failed read or a pair that does not match (a renewal caught half-written)
 * keeps the current certificate and is retried next time. Returns a stop function.
 */
export function watchHttpsCredentials(
  current: HttpsCredentials,
  apply: (credentials: HttpsCredentials) => void,
  intervalMs = CREDENTIALS_CHECK_INTERVAL_MS,
): () => void {
  let served = current;
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void ensureHttpsCredentials()
      .then((next) => {
        if (next.cert === served.cert && next.key === served.key) return;
        apply(next);
        served = next;
        console.log('[INFO] HTTPS certificate reloaded');
      })
      .catch((error: unknown) => {
        console.warn('[WARN] HTTPS certificate not reloaded, keeping the current one:', error instanceof Error ? error.message : error);
      })
      .finally(() => {
        checking = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * HTTPS is on unless HTTPS=false (or 0/no/off) in the environment, set directly,
 * in .env, or by `cloudcli --http`. Loopback plain HTTP keeps working either way
 * (desktop app, dev server, local tools); other machines are redirected to HTTPS.
 */
export function isHttpsEnabled(): boolean {
  return !/^(0|false|no|off)$/i.test(String(process.env.HTTPS ?? '').trim());
}

/** The generated local CA certificate, or null when HTTPS is off or uses an operator-supplied certificate. */
export function getLocalCaCertificatePath(): string | null {
  if (!isHttpsEnabled() || process.env.HTTPS_CERT_FILE) {
    return null;
  }
  const caCertPath = path.join(getCertificateDirectory(), 'ca.crt');
  return fs.existsSync(caCertPath) ? caCertPath : null;
}
