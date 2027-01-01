import * as crypto from 'crypto';

/**
 * The certificate library (ESM-only, loaded when first needed). It wants a
 * reflect polyfill loaded before it. Keep a single version of it installed: its
 * versions share one registry (tsyringe) and break each other in one process.
 */
export function loadX509(): any {
  require('reflect-metadata');
  const x509 = require('@peculiar/x509');
  x509.cryptoProvider.set(crypto.webcrypto);
  return x509;
}
