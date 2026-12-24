# Developer tools

Scripts for local testing. They are compiled to `dist-tools/` (not `dist/`), so they
never ship in the desktop packages or the Docker image.

| Command | What it does |
| --- | --- |
| `npm run setup:testusers` | Creates test users, listeners and folders in `./config.db` |
| `npm run test:client` | Exercises a running server over SFTP and FTP |
| `npm run tools:build && node dist-tools/tools/test-vp-permissions.js` | Checks virtual-path permissions against a running server |
| `npm run tools:build && node dist-tools/tools/server-only.js` | Starts the listeners without any GUI |
| `node tools/production-sbom.js > sbom.cdx.json` | CycloneDX SBOM of the shipped dependencies (used by the release workflow) |
| `node tools/prepare-release.js --dry-run` | Prints the next version; without `--dry-run` it updates the version and changelog (used by the auto-release workflow) |
| `node tools/check-published.js <version>` | Checks a published release as a user meets it: installers, Docker image without signing in, Homebrew tap (used by the release workflow) |
| `tools/msi-privacy.js` | Adds the privacy page to the Windows installer; `electron-builder` runs it during `npm run dist:win` |
| `node tools/generate-icons.js` | Builds every app icon (PNG sizes for Linux, `.ico` for Windows, 1024 px for macOS) from `assets/icon.svg`; commit the results |
| `npm run test:auto` | Windows: starts a server, runs the test client against it, stops it (`tools/run-tests-with-server.ps1`) |

## Benchmarks

```bash
npm run bench                                    # builds, then every scenario
node tools/bench/bench.js --only stat,download --seconds 10
node tools/bench/bench.js --build /other/checkout/dist   # the same on another build
```

Starts its own SFTP server (child process, temporary folder, fresh database and keys) and
measures download and upload MB/s, three downloads at once with the STAT round-trip time
of another client meanwhile, STATs per second (activity logging on), 4 KB upload latency
and listings per second of a 2,000-entry folder. Compare builds on the same machine and
run twice: the numbers depend on the CPU and the disk cache. Options are listed at the top
of `tools/bench/bench.js`; `src/__tests__/bench-tools.test.ts` keeps every scenario working.

## Load testing

```bash
npm run tools:build
# against its own throwaway server (temp folder, no setup):
node dist-tools/tools/load-test.js --self --protocol sftp --clients 50 --files 5 --size 1MB
# against a running server:
node dist-tools/tools/load-test.js --host sftp.example.com --port 2222 --user load --password '…' --clients 100 --size 10MB
```

Each client uploads, downloads and verifies (SHA-256) its files; the run reports aggregate
throughput, p50 / p95 / max per-file latency and failures, and exits non-zero on any error.
Reference run (laptop, load generator and server in one process, loopback):

| Scenario | Result |
| --- | --- |
| SFTP, 50 clients × 5 × 1 MB | 500 transfers, 0 failed, 45 MB/s, upload p95 1.7 s |
| SFTP, 8 clients × 100 MB | 16 transfers, 0 failed, 57 MB/s, peak RSS 201 MB (streams, no buffering) |
| FTP, 30 clients × 5 × 1 MB | 300 transfers, 0 failed, 63 MB/s, p95 < 0.5 s |
