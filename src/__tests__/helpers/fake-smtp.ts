/**
 * A small SMTP server for tests: EHLO, STARTTLS, implicit TLS, AUTH PLAIN /
 * LOGIN, MAIL / RCPT / DATA. Records each delivered message.
 */
import * as net from 'net';
import * as tls from 'tls';

export interface FakeMessage { from: string; to: string[]; data: string; user?: string; secure: boolean }

export interface FakeSmtp {
  port: number;
  messages: FakeMessage[];
  close(): Promise<void>;
}

export async function startFakeSmtp(opts: { key?: string; cert?: string; implicitTls?: boolean; user?: string; pass?: string; rejectRcpt?: boolean } = {}): Promise<FakeSmtp> {
  const messages: FakeMessage[] = [];
  const sockets = new Set<net.Socket>();

  const session = (socket: net.Socket, secure: boolean, greet = true) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buf = '';
    let from = '';
    let to: string[] = [];
    let inData = false;
    let data = '';
    let user: string | undefined;
    let authStep: null | 'user' | 'pass' = null;
    let pendingUser = '';
    const send = (line: string) => socket.write(`${line}\r\n`);
    const checkAuth = (u: string, p: string) => {
      if (u === opts.user && p === opts.pass) { user = u; send('235 2.7.0 Authentication successful'); } else send('535 5.7.8 Authentication credentials invalid');
    };
    if (greet) send('220 fake.smtp ESMTP');
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push({ from, to, data, user, secure });
            send('250 2.0.0 OK queued');
          } else {
            data += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
          }
          continue;
        }
        if (authStep === 'user') { pendingUser = Buffer.from(line, 'base64').toString(); authStep = 'pass'; send('334 UGFzc3dvcmQ6'); continue; }
        if (authStep === 'pass') { authStep = null; checkAuth(pendingUser, Buffer.from(line, 'base64').toString()); continue; }
        const [cmd, ...rest] = line.split(' ');
        const arg = rest.join(' ');
        switch (cmd.toUpperCase()) {
          case 'EHLO':
            socket.write(`250-fake.smtp\r\n${!secure && opts.cert ? '250-STARTTLS\r\n' : ''}250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n`);
            break;
          case 'HELO': send('250 fake.smtp'); break;
          case 'STARTTLS': {
            send('220 2.0.0 Ready to start TLS');
            socket.removeAllListeners('data');
            const secureSocket = new tls.TLSSocket(socket, { isServer: true, key: opts.key, cert: opts.cert });
            session(secureSocket as unknown as net.Socket, true, false); // no second greeting after STARTTLS
            return;
          }
          case 'AUTH': {
            const [mech, initial] = arg.split(' ');
            if (mech.toUpperCase() === 'PLAIN') {
              const [, u, p] = Buffer.from(initial || '', 'base64').toString().split('\0');
              checkAuth(u, p);
            } else if (mech.toUpperCase() === 'LOGIN') {
              authStep = 'user';
              send('334 VXNlcm5hbWU6');
            } else send('504 unknown mechanism');
            break;
          }
          case 'MAIL':
            if (opts.user && !user) { send('530 5.7.0 Authentication required'); break; }
            from = /<([^>]*)>/.exec(arg)?.[1] || ''; to = []; data = ''; send('250 OK'); break;
          case 'RCPT':
            if (opts.rejectRcpt) { send('550 5.1.1 Mailbox unavailable'); break; }
            to.push(/<([^>]*)>/.exec(arg)?.[1] || ''); send('250 OK'); break;
          case 'DATA': inData = true; send('354 End data with <CR><LF>.<CR><LF>'); break;
          case 'RSET': from = ''; to = []; send('250 OK'); break;
          case 'NOOP': send('250 OK'); break;
          case 'QUIT': send('221 Bye'); socket.end(); break;
          default: send('502 Command not implemented');
        }
      }
    });
  };

  const server = opts.implicitTls
    ? tls.createServer({ key: opts.key, cert: opts.cert }, s => session(s as unknown as net.Socket, true))
    : net.createServer(s => session(s, false));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as net.AddressInfo).port,
    messages,
    close: () => new Promise<void>(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
