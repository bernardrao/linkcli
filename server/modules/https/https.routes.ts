import express from 'express';

import { getLocalCaCertificatePath } from './https-certificate.service.js';

/**
 * Serves the local CA certificate so phones and other machines can install and
 * trust it once; afterwards the server's HTTPS certificate is accepted without warnings.
 * Mounted before authentication: a CA certificate is public by design.
 */
export function createHttpsRoutes(): express.Router {
  const router = express.Router();
  // /vlink-ca.crt and /cloudcli-ca.crt are the names earlier builds printed; they keep working.
  router.get(['/linkcli-ca.crt', '/vlink-ca.crt', '/cloudcli-ca.crt'], (_request, response) => {
    const caCertPath = getLocalCaCertificatePath();
    if (!caCertPath) {
      response.status(404).end();
      return;
    }
    response.type('application/x-x509-ca-cert');
    response.setHeader('Content-Disposition', 'attachment; filename="linkcli-ca.crt"');
    response.sendFile(caCertPath);
  });
  return router;
}
