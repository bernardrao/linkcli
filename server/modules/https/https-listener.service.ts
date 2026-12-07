import type http from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

import type { HttpsCredentials } from './https-certificate.service.js';

// First byte of every TLS connection (a handshake record).
const TLS_HANDSHAKE_RECORD = 0x16;
// Connections that never send a byte are dropped instead of being held open forever.
const FIRST_BYTE_TIMEOUT_MS = 30_000;

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return normalized === '::1' || normalized.startsWith('127.');
}

/**
 * Exposes a TCP socket as a plain JS duplex stream. TLS on a bare net.Socket
 * reads from the native handle and would never see the first chunk that was
 * already read (to sniff the protocol) and unshifted; a JS stream replays it.
 */
function createReplayStream(socket: net.Socket): Duplex {
  const stream = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk, encoding, callback) {
      socket.write(chunk, encoding, callback);
    },
    final(callback) {
      socket.end(callback);
    },
    destroy(error, callback) {
      socket.destroy(error ?? undefined);
      callback(error);
    },
  });

  socket.on('data', (chunk) => {
    if (!stream.push(chunk)) {
      socket.pause();
    }
  });
  socket.on('end', () => stream.push(null));
  socket.on('close', () => stream.destroy());
  return stream;
}

/** Answers plain-HTTP requests from other machines with a redirect to the same URL over HTTPS. */
function createHttpsRedirectServer(): http.Server {
  return createHttpServer((request, response) => {
    const host = request.headers.host;
    if (!host) {
      response.writeHead(400, { 'Content-Type': 'text/plain' });
      response.end('This server only accepts HTTPS.\n');
      return;
    }
    // 307 rather than 301: browsers cache 301s forever, which would break HTTP if HTTPS is turned off later.
    response.writeHead(307, { Location: `https://${host}${request.url || '/'}` });
    response.end();
  });
}

/**
 * Wraps the app's HTTP server in one TCP listener that speaks both protocols on
 * the same port, chosen per connection from its first byte:
 * - TLS handshakes are decrypted and handed to `httpServer`;
 * - plain HTTP from loopback also reaches `httpServer`, because in-process
 *   helpers (plugin and browser-use proxies, the desktop shell) call
 *   http://127.0.0.1:<port> and must keep working;
 * - plain HTTP from anywhere else is redirected to https://.
 *
 * `httpServer` keeps every request and WebSocket upgrade handler; only listen()
 * moves to the returned server.
 */
export type DualProtocolListener = net.Server & {
  /**
   * Serves a new key/certificate to connections from now on (open ones keep
   * theirs). Throws, keeping the current pair, when the two do not match.
   */
  setCredentials: (credentials: HttpsCredentials) => void;
};

export function createDualProtocolListener(httpServer: http.Server, credentials: HttpsCredentials): DualProtocolListener {
  let secureContext = tls.createSecureContext({ key: credentials.key, cert: credentials.cert });
  const redirectServer = createHttpsRedirectServer();

  const listener = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(FIRST_BYTE_TIMEOUT_MS, () => socket.destroy());

    socket.once('data', (firstChunk: Buffer) => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(firstChunk);

      if (firstChunk[0] === TLS_HANDSHAKE_RECORD) {
        const tlsSocket = new tls.TLSSocket(createReplayStream(socket), {
          isServer: true,
          secureContext,
          ALPNProtocols: ['http/1.1'],
        });
        // The TLS socket sits on a JS stream, which has no peer address of its own.
        for (const property of ['remoteAddress', 'remotePort', 'remoteFamily'] as const) {
          Object.defineProperty(tlsSocket, property, { value: socket[property] });
        }
        // Browsers that do not trust the certificate abort the handshake; that is not a server error.
        tlsSocket.on('error', () => tlsSocket.destroy());
        httpServer.emit('connection', tlsSocket);
      } else if (isLoopbackAddress(socket.remoteAddress)) {
        httpServer.emit('connection', socket);
      } else {
        redirectServer.emit('connection', socket);
      }

      socket.resume();
    });
  }) as DualProtocolListener;

  listener.setCredentials = (next) => {
    secureContext = tls.createSecureContext({ key: next.key, cert: next.cert });
  };
  return listener;
}
