# SLightSFTP

**A free, open-source SFTP, FTPS and WebDAV server with a point-and-click GUI.**
Install it, create users, share files, all without config files. It covers what usually needs
a paid server (Serv-U, Cerberus, CompleteFTP): Let's Encrypt certificates, single sign-on with
Microsoft Entra ID or Google, user groups, a browser file portal with share links, and running as a
Windows service.

[![CI](https://github.com/slightlabs/slightsftp/actions/workflows/ci.yml/badge.svg)](https://github.com/slightlabs/slightsftp/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/slightlabs/slightsftp)](https://github.com/slightlabs/slightsftp/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**[Download](https://github.com/slightlabs/slightsftp/releases/latest)** for Windows, macOS
or Linux · [Docker](#docker) · [Website](https://slightsftp.download/) ·
[Set up an SFTP server on Windows in 5 minutes](https://slightsftp.download/guides/windows-sftp-server.html) ·
[How it compares](https://slightsftp.download/compare.html)

![A short tour: adding a user, putting them in a group, then signing in to the file portal](docs/images/demo.gif)

**Try it in one command** (Docker), then open http://localhost:3000 and sign in as `admin` with the
password shown by `docker logs slightsftp`:

```bash
docker run -d --name slightsftp -p 3000:3000 -p 2222:2222 -v slightsftp-data:/data ghcr.io/slightlabs/slightsftp
```

## Why SLightSFTP

- **Point and click.** A desktop app and a browser admin GUI. There's no YAML and no command line
  unless you want one (Docker, headless, REST API).
- **Secure by default.** Modern SSH algorithms, scrypt password hashing, a forced password change on
  first sign-in, two-factor sign-in (optional or required), brute-force bans, and users confined to their folders.
- **Free and open source (MIT)**, including the features others put in paid editions.
- **Tested.** More than 1,500 unit and integration tests plus a browser and Electron end-to-end suite
  run on every change. Releases ship with SHA-256 checksums, build attestations and an SBOM.

![SLightSFTP dashboard](docs/images/dashboard.png)

## Screenshots

| | |
| --- | --- |
| ![Users](docs/images/users.png) Users | ![Editing a user](docs/images/edit-user.png) Per-user settings: keys, quota, IP allow-list, speed limits |
| ![Browser file portal](docs/images/portal.png) Browser file portal (`/files`) | ![Share link](docs/images/share-link.png) Share link, as the recipient sees it |
| ![Live sessions](docs/images/sessions.png) Live sessions | ![Dark mode](docs/images/dashboard-dark.png) Dark mode |

The screenshots are generated from a seeded demo server with `npm run screenshots`.

## Features

- Multiple SFTP, FTP and FTPS (explicit TLS) listeners
- Desktop GUI (Electron) and a browser-based admin GUI, optionally over HTTPS
- Multi-user support with password and public key authentication
- Administrator and read-only roles for the GUI
- Virtual path mapping with granular per-user, per-path permissions
- Cloud storage folders: point a virtual path at an Amazon S3 bucket (or MinIO, Wasabi,
  Cloudflare R2, Backblaze B2, ...) or an Azure Blob container (*Cloud Storage* panel)
- WebDAV at `/webdav/`: map your files as a network drive in Windows Explorer or macOS Finder
- Free Let's Encrypt certificates for HTTPS and FTPS, renewed automatically
- Single sign-on for the web GUI and file portal (OpenID Connect: Entra ID, Google, Okta,
  Keycloak)
- Email alerts (listener down, failed backup or certificate renewal, banned addresses) and
  optional emails about file activity
- Automatic actions: move or copy files after an upload, delete or archive old files on a schedule
- Browser file portal (`/files`) with search, previews, ZIP downloads and share links, LDAP / Active Directory sign-in,
  two-factor sign-in, brute-force protection, quotas, speed limits, recycle bin,
  webhooks, syslog export, API tokens and configuration backup
- Users can never leave their virtual paths (`..` is confined)
- Salted scrypt password hashing; forced password change on first login
- Stable SFTP host keys (Ed25519 and RSA) with fingerprints you can share with users
- Live sessions, activity log and a REST API ([docs](https://slightlabs.github.io/slightsftp/api.html))
- Prometheus metrics (`/metrics`) and health checks (`/healthz`, `/readyz`) for monitoring
- User groups: give many users the same listeners, permissions and folders at once
- Runs as a Windows service (starts with Windows, keeps running when you sign out), as a
  Docker container, or headless under systemd
- SQLite database for configuration storage; system tray support

See [ROADMAP.md](ROADMAP.md) for what's coming next, [CONTRIBUTING.md](CONTRIBUTING.md) to build and test it, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Docker

```bash
docker run -d --name slightsftp \
  -p 3000:3000 -p 2222:2222 \
  -v slightsftp-data:/data -v /srv/files:/files \
  -e WEB_HTTPS=true \
  ghcr.io/slightlabs/slightsftp:latest
```

Open https://localhost:3000, sign in as `admin` with the password shown by `docker logs slightsftp`
(you will be asked for a new one), and share a folder under `/files` with the setup wizard. The server
runs as user 1000, which needs write access to it: `sudo chown 1000:1000 /srv/files`. The image runs on
Intel/AMD and 64-bit ARM (Raspberry Pi, ARM servers and NAS devices). Configuration, keys and the recycle bin are kept in the `/data` volume.
For FTP, also publish port 2121 and the passive range `30000-30009`, and set
`FTP_PASV_URL` to the server's public address. Behind a reverse proxy (nginx, Caddy,
Traefik), set `TRUST_PROXY` to the proxy's address or range (e.g. `TRUST_PROXY=172.16.0.0/12`)
so brute-force protection sees real client addresses. Outside Docker, `WEB_HOST=127.0.0.1`
(or *Listen on address* in the web GUI server settings) keeps the web GUI reachable only through
the proxy. See `docker-compose.yml` and the
[production checklist](https://slightsftp.download/operations.html#production-checklist).

Scheduled backups (*Security → Backup & Restore*) go to `/data/backups` by default; mount
another volume (e.g. `-v /mnt/backup/slightsftp:/backups`) and set the folder to `/backups`
so they do not live on the same disk as the data.

Logging: `LOG_LEVEL` (`info`; `http` adds one line per web request, `debug` per file
operation), `LOG_FORMAT=json` for one JSON object per line (log collectors), and
`LOG_FILES=false` to log to stdout only (`SLIGHTSFTP_LOG_DIR` moves the log files). Every web response carries an `X-Request-Id`
that also appears in the log lines written while handling it.

For a production setup (reverse proxy, upgrades and rollback, backups, monitoring,
hardening) see [Running in Production](https://slightlabs.github.io/slightsftp/operations.html).
On Windows, the desktop app can install itself as a service (*Listeners → Windows service*;
see [Windows service](https://slightlabs.github.io/slightsftp/operations.html#windows-service)).

Run **one container per data volume**: the configuration is a SQLite database, so two
instances must not share `/data`. Sign-ins to the web GUI and the file portal are stored
in it, so restarting or updating the container does not sign anyone out.

To print the installed version without starting the server:

```bash
docker run --rm ghcr.io/slightlabs/slightsftp node /app/dist/web-only.js --version
```

## Installation

Download the installer for Windows (.msi), macOS (.dmg) or Linux (.AppImage, .deb) from
[Releases](https://github.com/slightlabs/slightsftp/releases), or run the Docker image
above. To build from source, see [CONTRIBUTING.md](CONTRIBUTING.md):

```bash
npm ci
npm start            # desktop app
npm run start:web    # headless server with the web admin GUI on :3000
```

## First sign-in

- Username: `admin`
- Password: generated on the first start; you choose your own when you sign in. The desktop app fills
  it in, a headless server prints it to the console (`docker logs slightsftp`), and it is in
  `initial-admin-password.txt` next to `config.db`. Set `SLIGHTSFTP_ADMIN_PASSWORD` before the first
  start to choose it yourself.

## Configuration

Everything is configured in the GUI and stored in a SQLite database, `config.db`, with
its secrets encrypted by the master key in `secret.key` next to it — back up both, or use
the built-in (scheduled, passphrase-encrypted) backups. See the
[configuration guide](https://slightlabs.github.io/slightsftp/configuration.html).

## Code signing policy

How installers are built, approved and verified, and what SLightSFTP sends over the network:
[code signing policy](https://slightsftp.download/code-signing.html). The installers are not code-signed yet.

## Help and feedback

Open **Help & feedback** in the admin GUI, or go straight to GitHub:
[report a bug](https://github.com/slightlabs/slightsftp/issues/new?template=bug_report.yml),
[request a feature](https://github.com/slightlabs/slightsftp/issues/new?template=feature_request.yml) or
[ask a question](https://github.com/slightlabs/slightsftp/issues/new?template=question.yml).
Report security problems [privately](SECURITY.md).

## Support the project

If SLightSFTP is useful to you, you can support its development through
[GitHub Sponsors](https://github.com/sponsors/sujithsuranga) or
[Buy Me a Coffee](https://buymeacoffee.com/sujithsuranga).
