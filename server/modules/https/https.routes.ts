import express from 'express';

import { getLocalCaCertificatePath } from './https-certificate.service.js';

/**
 * Serves the local CA certificate so phones and other machines can install and
 * trust it once; afterwards the server's HTTPS certificate is accepted without warnings.
 * Mounted before authentication: a CA certificate is public by design.
 */
export function createHttpsRoutes(): express.Router {
  const router = express.Router();
  // /cloudcli-ca.crt is the name earlier builds printed; it keeps working.
  router.get(['/vlink-ca.crt', '/cloudcli-ca.crt'], (_request, response) => {
    const caCertPath = getLocalCaCertificatePath();
    if (!caCertPath) {
      response.status(404).end();
      return;
    }
    response.type('application/x-x509-ca-cert');
    response.setHeader('Content-Disposition', 'attachment; filename="vlink-ca.crt"');
    response.sendFile(caCertPath);
  });
  return router;
}
