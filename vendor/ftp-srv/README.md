# ftp-srv, SLightSFTP's copy

The FTP protocol layer of SLightSFTP: [ftp-srv](https://github.com/autovance/ftp-srv) 4.6.3 (MIT, see `LICENSE`),
which has had no release since 2023. The code is the original except for:

- **Passive ports** (`src/helpers/find-port.js`, `src/connector/passive.js`): every port of the range is tried, not five;
  ports that Windows reserves are skipped; the port is opened once instead of tested, closed and opened again, which could
  leave `PASV` without an answer. When no port is free the answer is `425`.
- **Signals** (`src/index.js`): no `SIGTERM` / `SIGINT` / `SIGQUIT` handlers. The original ended the process 100 ms after a
  signal, before running transfers had finished.
- The command-line program and its `yargs` dependency are left out.
- The typings allow a function for `pasv_url`, which the code always did.

After a change here, raise the `-slightsftp.N` version, run `npm install`, and list the change above.
Tests: `src/__tests__/vendored-ftp-srv.test.ts` and the FTP server's own.
