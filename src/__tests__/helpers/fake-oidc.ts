/**
 * A small OpenID Connect provider for tests: discovery, an authorize endpoint
 * that signs in `nextUser` at once, a token endpoint that checks PKCE and the
 * client, and a JWKS. ID tokens are RS256-signed; `tamper` breaks them on purpose.
 */
import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';

export interface FakeOidc {
  issuer: string;
  /** claims of the next person to sign in */
  nextUser: Record<string, unknown>;
  /** make the next ID token wrong in one way */
  tamper: null | 'signature' | 'audience' | 'issuer' | 'expired' | 'nonce' | 'alg-none';
  /** answer the authorize request with an error */
  refuse: string | null;
  tokenRequests: URLSearchParams[];
  close(): Promise<void>;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export async function startFakeOidc(opts: { clientId: string; clientSecret?: string }): Promise<FakeOidc> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string; claims: Record<string, unknown> }>();
  const state: FakeOidc = {
    issuer: '',
    nextUser: { sub: 'u-1', preferred_username: 'alice@contoso.com', email: 'alice@contoso.com', email_verified: true },
    tamper: null,
    refuse: null,
    tokenRequests: [],
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }),
  };

  const idToken = (claims: Record<string, unknown>, nonce: string) => {
    const now = Math.floor(Date.now() / 1000);
    const t = state.tamper;
    state.tamper = null;
    const payload = {
      iss: t === 'issuer' ? 'https://evil.example' : state.issuer,
      aud: t === 'audience' ? 'someone-else' : opts.clientId,
      iat: now, exp: t === 'expired' ? now - 3600 : now + 300,
      nonce: t === 'nonce' ? 'not-the-nonce' : nonce,
      ...claims,
    };
    if (t === 'alg-none') return `${b64({ alg: 'none' })}.${b64(payload)}.`;
    const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(payload)}`;
    const sig = crypto.sign('sha256', Buffer.from(head), t === 'signature' ? otherKey : privateKey).toString('base64url');
    return `${head}.${sig}`;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', state.issuer);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      json(200, { issuer: state.issuer, authorization_endpoint: `${state.issuer}/authorize`, token_endpoint: `${state.issuer}/token`, jwks_uri: `${state.issuer}/jwks` });
    } else if (url.pathname === '/jwks') {
      json(200, { keys: [jwk] });
    } else if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const back = new URL(q.get('redirect_uri')!);
      back.searchParams.set('state', q.get('state')!);
      if (q.get('client_id') !== opts.clientId || q.get('code_challenge_method') !== 'S256' || !q.get('scope')?.split(' ').includes('openid')) {
        back.searchParams.set('error', 'invalid_request');
      } else if (state.refuse) {
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', state.refuse);
        state.refuse = null;
      } else {
        const code = crypto.randomBytes(16).toString('hex');
        codes.set(code, { challenge: q.get('code_challenge')!, nonce: q.get('nonce')!, redirectUri: q.get('redirect_uri')!, claims: { ...state.nextUser } });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { location: back.toString() });
      res.end();
    } else if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const p = new URLSearchParams(body);
        state.tokenRequests.push(p);
        const entry = codes.get(p.get('code') || '');
        codes.delete(p.get('code') || '');
        const challenge = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
        if (!entry || entry.challenge !== challenge || entry.redirectUri !== p.get('redirect_uri') || p.get('client_id') !== opts.clientId) {
          json(400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
        } else if (opts.clientSecret && p.get('client_secret') !== opts.clientSecret) {
          json(401, { error: 'invalid_client', error_description: 'bad client secret' });
        } else {
          json(200, { access_token: 'at', token_type: 'Bearer', id_token: idToken(entry.claims, entry.nonce) });
        }
      });
    } else {
      json(404, { error: 'not found' });
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  state.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
