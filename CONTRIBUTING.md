# Contributing to SLightSFTP

## Setup

Requirements: Node.js 22.16 or later (the configuration database uses the built-in
`node:sqlite`) and npm 10.

```bash
npm ci
npm run build        # TypeScript → dist/, plus the HTML / renderer files
npm start            # desktop app (Electron)
npm run start:web    # headless server with the web admin GUI on :3000
```

On a fresh install, sign in as `admin` with the generated password (the desktop app fills it in; `npm run start:web`
prints it); you are asked for a new one.

## Tests

```bash
npm test                 # Jest: unit, integration (real SFTP/FTP/HTTP servers) and GUI DOM tests
npm run test:e2e         # Playwright: the web GUI in Chromium and the Electron app
npx tsc --noEmit         # type-check
```

Every change ships with tests. Integration tests start real listeners on free ports
(`getFreePort()` in `src/__tests__/helpers/test-env.ts`) and use temporary folders, so the
suite runs in parallel and leaves nothing behind. The S3 and Azure backends are tested
against in-process fakes, and in CI also against real S3 (`adobe/s3mock`) and Azurite.

### GUI tests (Playwright)

Every screen is covered by tests that click through it the way a user does, and then
check the result with real SFTP / FTP clients, downloads or the file system:

| Spec | Covers |
| --- | --- |
| `e2e/web-gui.spec.ts` | Sign-in, listeners, users and permissions, sessions, files, activity log |
| `e2e/admin-setup.spec.ts` | Setup wizard, admin two-factor sign-in, read-only users, ended sign-ins |
| `e2e/admin-security.spec.ts` | Brute-force bans, LDAP, protocol security, backup / restore, scheduled backups, API tokens, audit export |
| `e2e/admin-ops.spec.ts` | Dashboard, FTP / FTPS listeners, SSH keys, IP restrictions, quotas, webhooks, recycle bin, shared links, activity-log tools |
| `e2e/cloud.spec.ts` | Cloud storage (S3) in the admin GUI and the portal |
| `e2e/portal.spec.ts` | The file portal (`/files`) and share-link pages (`/s/…`) |
| `e2e/electron-gui.spec.ts` | The desktop app, including its native file dialogs |

The browser specs share the helpers in `e2e/helpers.ts`: `seedAndStart()` seeds a
database and starts `dist/web-only.js` on a free port, `signInAdmin()` opens a signed-in
admin page, and `DialogLog` records and answers `alert` / `confirm` / `prompt`. A spec
fails on any uncaught page error. Run a single file with
`npx playwright test e2e/admin-ops.spec.ts` (after `npm run build`); on a headless Linux
machine run the Electron spec under `xvfb-run`.

## Layout

| Path | What |
| --- | --- |
| `src/main.ts`, `src/preload.ts`, `src/renderer.js`, `src/*.html` | Electron app and GUI |
| `src/web-only.ts`, `src/web-server.ts` | Headless entry point and the web GUI / REST API |
| `src/sftp-server.ts`, `src/ftp-server.ts`, `src/server-manager.ts` | Protocol listeners |
| `src/database.ts`, `src/sqlite.ts` | Configuration database and its schema migrations |
| `src/__tests__/`, `e2e/` | Jest and Playwright tests |
| `tools/` | Developer scripts (built to `dist-tools/`, never shipped) |
| `vendor/ip` | Minimal replacement for an unmaintained transitive dependency |
| `docs/` | Website (GitHub Pages) and release guide |

## Database changes

Add a migration to `DatabaseManager.migrations` and bump `SCHEMA_VERSION` — never edit a
released migration. Migrations run in a transaction; a copy of the old database is saved
before an upgrade, and older versions refuse to open a newer database.

## Commits and pull requests

- One logical change per commit, with a message that says why.
- Add a line to `CHANGELOG.md` under *Unreleased* for anything users or operators notice.
- CI must pass: type-check, Jest on Node 22 and 24, Playwright, the Docker smoke test and
  `npm audit --omit=dev --audit-level=high`.

## Releases

Merges to `master` are released together every Monday, once CI passes (urgent fixes sooner). The pull request title
picks the version: `feat: …` for a feature, `fix: …` (or anything else) for a patch, `!` before
the colon for a breaking change. See [docs/RELEASE.md](docs/RELEASE.md).
