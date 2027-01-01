# Changelog

## v1.23.1 — 2027-01-01

### Added
- A [privacy policy](https://slightsftp.download/privacy.html): what SLightSFTP stores on your server, for how long, and what
  it sends. The Windows installer links to it.

### Changed
- The files for the Windows Package Manager use its current format and link to the privacy policy.

## v1.23.0 — 2027-01-01

### Added
- SFTP: post-quantum key exchange (`mlkem768x25519-sha256`) in the Docker image and the desktop app. Clients that support
  it, such as OpenSSH 9.9 and later, use it by themselves; all others connect as before.

### Changed
- SFTP uses a new major version of the SSH library (ssh2 2.0), with more protection against misbehaving clients.
- SFTP: the old `zlib` compression is no longer offered with the "compatible" algorithms; `zlib@openssh.com` still is.

## v1.22.4 — 2027-01-01

### Changed
- The library that creates Let's Encrypt certificate requests is updated to a new major version, and now also creates the
  self-signed certificate. Existing certificates stay as they are.

## v1.22.3 — 2027-01-01

### Changed
- Email notifications use a new major version of the mail library (nodemailer 11), which is stricter about addresses. Saved
  senders whose name contains an "@", such as `me@example.com <files@example.com>`, keep working.
- The library for Amazon S3 and compatible storage is updated.

## v1.22.2 — 2026-12-24

### Fixed
- The release build could not write the list of included software, so v1.22.1 was never published. This version contains its
  changes.

## v1.22.1 — 2026-12-24

### Changed
- The tools that build and test SLightSFTP are updated to versions without known security problems. The app itself does not
  contain them and was not affected.

## v1.22.0 — 2026-12-24

### Added
- Automatic actions: rules that move or copy files once they have been uploaded (over SFTP, FTP, WebDAV, the file portal
  or an upload link), and that delete or move old files on a schedule. By user, folder and file name, on local folders and
  cloud storage; with a preview, "Run now", the recycle bin, entries in the activity log and an email alert when one fails.
  In the desktop app, the web GUI and the REST API.

### Changed
- FTP: renames are logged with full paths, also when the client used names relative to its current folder.
- The configuration database gets a new table. As with every such upgrade, a copy of the old one is kept next to it.

## v1.21.4 — 2026-12-24

### Changed
- The Windows installer includes the licences of the service wrapper WinSW and the libraries built into it.
- The website says that other products' names belong to their owners, and shows the right copyright years.

## v1.21.3 — 2026-12-24

### Fixed
- SFTP: on about 1 in 256 new servers the listener could not start ("Malformed OpenSSH private key"), because the SSH
  library had created an unreadable Ed25519 host key. Such keys are no longer stored, and one that is already there is
  renamed to `ssh_host_ed25519_key.broken` and replaced at the next start. This concerned servers first installed with
  1.20.0 or later, and older ones where the Ed25519 key was switched on.

### Changed
- SFTP: the server no longer tries to answer a client that has already disconnected, for example during a transfer
  slowed down by a speed limit. The current SSH library ignores such answers, but its next major version does not.

## v1.21.2 — 2026-12-24

### Security
- Brute-force protection: password guesses sent all at once could get past the limit of failed attempts, because the
  ban was only checked before each password was. This concerned every way of signing in (SFTP, FTP, web GUI, file
  portal, WebDAV) and share link passwords. Guesses still being checked when the address is banned are now refused.
- Log files: a line break in a name sent by a client could look like another log entry. Such characters are now shown
  as `\n`.

### Changed
- Updated Electron and other packages.
- Releases no longer wait for a certain kind of Mac build machine, and each one is checked after it is published:
  the installers, the Docker image and Homebrew.

## v1.21.1 — 2026-12-24

### Fixed
- SFTP: clients that prefer the key exchange `diffie-hellman-group-exchange-sha256` could not connect, because the
  server offered it without supporting it. They now use another one that both sides know.

## v1.21.0 — 2026-12-23

### Added
- File portal: large uploads continue where they stopped after a lost connection, a page reload or a server restart.
  Unfinished uploads are removed after a day.
- Activity log: filter the whole log by user, action, date and failures. *Save* exports every matching entry as CSV
  (`GET /api/activity/export`); it used to stop at 1,000 entries in the browser. Times in the file are UTC.
- SFTP: the OpenSSH extensions `posix-rename`, `fsync` and `statvfs`, used by WinSCP, sshfs and OpenSSH. Free space is
  shown within the user's quota.

### Fixed
- Uploads over the web (portal, WebDAV and share links) that took longer than about five minutes were cut off.
- Stopping the headless server (`docker stop`, systemd, Ctrl+C) with an FTP listener running cut off transfers at once.
  They now get the grace period (`SHUTDOWN_GRACE_MS`), as SFTP transfers do, and the rest of the shutdown runs too.
- FTP passive mode failed when five ports in a row of the range were in use; every port is now tried. Two clients asking
  at the same moment could leave one waiting without an answer.
- *Web GUI Server → Edit*: an address typed right after the dialog opened could be replaced by the old one
  and not saved.

### Changed
- The FTP protocol library, without updates since 2023, is now maintained as part of SLightSFTP (`vendor/ftp-srv`).

## v1.20.0 — 2026-12-23

### Added
- Accounts can expire on a date or be turned off, without losing their files or settings. Every way of signing in,
  open sessions, API tokens and share links stop at once.
- Two-factor sign-in: ten recovery codes for a lost phone, each good for one sign-in. If you already use two-factor
  sign-in, create yours in *Two-factor*.
- Two-factor sign-in can be required, for everyone who uses the admin GUI, for every user (*Security*), or for the
  members of a group. Users set it up at their next sign-in. SFTP, FTP, API tokens and single sign-on are not affected.
- SFTP: Ed25519 host key. New installations have it next to the RSA key. Existing ones keep showing only their RSA
  key until you choose *Security → Protocol Security → SFTP host keys → Ed25519 and RSA*, because clients that
  remember the old key may ask users to confirm the new one.

## v1.19.1 — 2026-12-23

### Fixed
- Homebrew: `brew upgrade` offers the current version again; the tap had stayed on 1.16.6. A release that cannot
  update Homebrew or winget now shows a warning.

### Changed
- Security updates of the packages used to build and test SLightSFTP. The packages it ships with had no known
  vulnerabilities.

## v1.19.0 — 2026-12-19

Fixes from a full code review. Upgrading is recommended for every installation.

### Added
- SFTP: clients can cut or extend a file (set its size), by path and while it is open. It needs Write permission and
  counts towards the quota. Finished files in cloud storage cannot be resized; the client is told so (#50).
- FTP: clients that do not sign in are disconnected after 30 seconds, and idle ones after 5 minutes. Transfers are
  never idle.

### Changed
- SFTP `REMOVE` deletes files only; folders are removed with `RMDIR`, when empty.
- A shared folder, or a folder that contains another shared folder, can no longer be renamed, moved or removed by
  its users over SFTP, FTP, WebDAV or the portal.
- Portal: restoring a deleted file needs Write permission for its folder at that moment.
- Deleted files of a removed account stay in the administrators' recycle bin as "name (deleted account)"; a new
  account with the same name does not see them.
- Alert emails no longer wait for the batch of an earlier event, and a failed email is tried again for up to a day
  instead of being dropped (#46).
- Web GUI: *Web GUI Server → Edit* in the browser saves HTTPS and the listen address for the next start; the port is
  set with `WEB_PORT` (#57).

### Fixed
- Permissions, quota and sign-in checks are stricter in several places.
- WebDAV: moving or copying a file or folder onto its own parent folder, or onto itself through another path, deleted
  it. It is now refused (#38).
- SFTP and FTP: a rename that fails no longer removes the file it was going to replace (#39).
- A configuration backup that is refused no longer replaces the encryption key, which made saved passwords
  unreadable (#40).
- Clearing the activity log by date, and automatic clean-up, no longer remove later entries of the same day (#41).
- Hidden files (names starting with a dot) can be downloaded from the portal and share links (#42).
- SFTP: cloud folders with thousands of files can be listed (#43), clients that only create folders or rename are not
  seen as idle (#49), and closing a file after an invalid read or write no longer hangs (#52).
- Cloud folders given through a group work while they are still empty (#44).
- Headless server: alerts are sent for listeners that fail at start-up (#45).
- Syslog over TCP uses a changed server or port at once (#47).
- Let's Encrypt: changing from staging to production requests a new certificate (#48).
- The activity log no longer shows a failed sign-in before each successful SFTP sign-in with a key or password (#51).
- Uploads with names up to the file system's limit work in the portal, share links and WebDAV; longer names give a
  clear message (#53).
- Share links: link previews and other `HEAD` requests no longer use up a download (#54).
- WebDAV: file names with control characters no longer break the folder listing (#55).
- Web GUI: live updates are not shown several times after the connection was lost (#56), sizes of a terabyte and more
  are shown (#58), removing a user's last SSH key is saved, and the date for clearing the log is in local time.
- `POST /api/login` without a body answers 400 instead of 500 (#59).

## v1.18.0 — 2026-12-17

### Added
- *Help & feedback* in the admin GUI (browser and desktop app): report a bug, request a feature or ask a question on
  GitHub, with your version and setup filled in. Nothing is sent until you submit the form on GitHub.
- A *Question* form on GitHub, next to the bug report and feature request forms.

## v1.17.0 — 2026-12-17

### Added
- Show a privacy page in the Windows installer, release weekly

## v1.16.7 — 2026-12-15

### Changed
- Release automatically after every merge to master

## v1.16.6 — 2026-12-15

### Documentation
- macOS: the [troubleshooting page](https://slightsftp.download/troubleshooting.html#macos-unsigned)
  explains how to open the unsigned app on macOS 15 (Sequoia) and later, where right-click → Open no
  longer works (#36, thanks @ProstoAndriuha). The app itself is unchanged from v1.16.5.

## v1.16.5 — 2026-12-14

### Added
- `node dist/web-only.js --version` prints the version and exits without starting the server; in
  Docker: `docker run --rm ghcr.io/slightlabs/slightsftp node /app/dist/web-only.js --version`
  (#34, thanks @ProstoAndriuha).

### Fixed
- Share links: screen readers now announce the password field on a password-protected link as
  "Password" (#35, thanks @ProstoAndriuha).

## v1.16.4 — 2026-12-13

### Added
- Homebrew: `brew install --cask slightlabs/slightsftp/slightsftp`. Each release updates the tap, and
  the cask explains how to open the app while it is not notarized.
- Guides: [SFTP with Active Directory sign-in](https://slightsftp.download/guides/sftp-server-active-directory.html)
  and [Moving from FileZilla Server](https://slightsftp.download/guides/filezilla-server-alternative.html).

## v1.16.3 — 2026-12-13

### Changed
- Dependency updates: AWS SDK for S3 3.1186.0, nodemailer 10.6.4.

## v1.16.2 — 2026-12-13

### Changed
- A new, simpler app icon: a folder with transfer arrows in the admin screen's indigo. It is drawn
  from one SVG (`assets/icon.svg`, rebuilt into every size with `node tools/generate-icons.js`), so
  it stays sharp in the launcher, taskbar and tray. The web admin, file portal and website show it
  as the browser tab icon.

## v1.16.1 — 2026-12-13

### Fixed
- Linux (.deb, AppImage): the app shows its own icon in the app launcher and dock instead of a
  generic gear, and the open window is grouped under the launcher icon.
- Desktop app: the logo in the sign-in window, and the window and tray icons, load in the installed
  app (they only worked when run from source).
- Linux desktop app: listeners still on ports 22 and 21 from an older version move to 2222 and 2121
  when the app starts, since only root can use ports below 1024 on Linux.
- A listener that cannot open its port says why: a port below 1024 needs the system administrator,
  or another program already uses it.
- Sign-in window: no empty button under *Sign In* when single sign-on is off.

## v1.16.0 — 2026-12-10

### Added
- File portal: select several files and folders to download as one ZIP or delete together; a
  folder downloads as a ZIP from its own row.
- File portal: search the folder you are in and everything below it.
- File portal: click a picture, video, audio or text file to see it in the page (a PDF opens in a new
  tab). HTML and scripts are shown as text, never run. Each ZIP file entry and preview is recorded in
  the activity log as a download, and follows the same permissions and speed limits.
- Admin screen: keyboard and screen reader support. The menu, tabs and dialogs work from the keyboard,
  dialogs close with Escape, and every field has a name that is read out.

### Changed
- Admin screen: a new look in light and dark that matches the file portal, with icons in the menu and
  a layout that fits narrow windows.
- Editing a user is split into tabs: *Sign-in*, *Access*, *Folders* and *Limits*. Adding a user shows
  the usual fields, with the rest under *More options*.
- File portal: file type icons, and a layout that fits phones.

### Fixed
- A file portal download that broke off half-way is cut off cleanly, so the browser reports it as failed.

## v1.15.2 — 2026-12-10

### Security
- A fresh install no longer starts with the published password `admin123`. The first password is
  generated: the desktop app fills it in, a headless server prints it to the console
  (`docker logs slightsftp`), and it is kept in `initial-admin-password.txt` next to `config.db` until
  you choose your own. Set `SLIGHTSFTP_ADMIN_PASSWORD` before the first start to choose it yourself.
- The password `admin123` no longer signs anyone in over SFTP, FTP or WebDAV. Those clients cannot
  change it, so a desktop install nobody had signed in to yet accepted it from the whole network. It
  still opens the web GUI, file portal and desktop app, which ask for a new one straight away.
  **If one of your users has exactly this password, set a new one for them.**
- Fresh desktop installs leave the plain FTP listener off. Existing installs keep their settings.
- Removed the unmaintained `mv`, `rimraf` and `glob` packages from what ships (three moderate
  `npm audit` findings, in code SLightSFTP never ran).

### Added
- The Docker image also runs on 64-bit ARM: Raspberry Pi, ARM servers and NAS devices.

### Changed
- The Windows and Docker guides use the setup wizard instead of the longer manual steps.

## v1.15.1 — 2026-12-07

### Security
- Single sign-on: an ID token whose algorithm is the name of a built-in JavaScript property
  (`constructor`, `toString`, ...) is refused as unsupported straight away. Before, it went on
  to fetch the provider's keys and only then failed the signature check, so it could not sign
  anyone in.

### Changed
- Code: the server code no longer uses `any` types, except for the desktop app's IPC
  arguments, which, like a web request's body, are unchecked input validated by the admin
  service. Input from the GUI, the REST API and other servers (ACME, OIDC, GitHub) is now
  typed, and errors are read through `errorMessage()` / `errorCode()`
  (`src/service-errors.ts`). Nothing changes for users, except that an error without a
  message is now shown by its name instead of as an empty text.
- Tests: the SFTP test client uses the published `@types/ssh2-sftp-client` typings instead of
  a hand-written stub.

## v1.15.0 — 2026-12-07

The desktop app and the web GUI now share one implementation of every admin action
(`src/admin-service.ts`). Before, each had its own copy, and the copies had drifted apart.

### Security
- Desktop app: these changes were not recorded in the activity log, but are now: brute-force,
  directory (LDAP), audit-export, recycle-bin and backup-schedule settings, plain settings,
  revoking an API token, and purging or emptying the recycle bin. Revoking a token from the
  desktop app also closes live web GUI connections opened with it.
- Read-only GUI users are refused by the admin service itself, in addition to the checks in
  each front end.
- Desktop file browser: links that lead outside the user's folder are left out of listings, as
  in the web GUI, and one broken link no longer makes the whole listing fail. Downloads from the
  desktop app are recorded in the activity log.

### Fixed
- Web GUI / REST API: saving a running listener as disabled restarted it, which then failed.
  It now stops it.
- Desktop app: an enabled listener now starts when you create or re-enable it, as in the web
  GUI. Changing the trusted proxies setting in the desktop app applies to its running web GUI
  straight away.
- Desktop app: "clear entries before a date" with no date no longer reaches the database.
- Desktop app: an account deleted while its first-login password change was open no longer
  crashes the sign-in window; it is refused like a wrong password.
- Web GUI: an API call answered "signed out" returns to the login page even when the page made
  it with a URL object.
- REST API: adding or removing a user's listener subscription or virtual path for an unknown
  user answers 404, and these changes are now recorded in the activity log, as is disconnecting
  an SFTP / FTP session.

### Changed
- Activity log entries for the same action now read the same from both front ends (for example
  `Deleted user 'bob'` instead of `/users/bob` from the desktop app). Action names are
  unchanged: entries from the web GUI keep their `WEB_` prefix.
- One permission rule (`src/access-policy.ts`) for SFTP, FTP, WebDAV, the file portal and share
  links, instead of a copy in each protocol. Nothing changes for users.
- Code layout: the web server's admin API routes (`admin-api.ts`) and the browser's IPC shim
  (`web-shim.js`, now a real file) left `web-server.ts`; `database.ts` is split into one file
  per area under `src/db/`; the build copies the GUI's static files with
  `tools/copy-static.js` instead of an inline script.
- Typing: request fields and sessions are typed instead of cast to `any`, and the GUI scripts
  are type-checked in CI (`npm run typecheck:gui`).

## v1.14.0 — 2026-12-07

Fixes from a full security review of the code.

### Upgrade note
- **Single sign-on with "Ignore the domain"** now needs the new *Allowed domains* list
  (e.g. `contoso.com`). Until you fill it in, single sign-on refuses those sign-ins. Before,
  `alice@gmail.com` could sign in as your user `alice` whenever the identity provider accepted
  outside accounts (guests, personal accounts). Add your domains under
  *Security → Single Sign-On* and save.

### Security
- FTP: a client path that looked like a server path (e.g. `/srv/data/file`) was used as that
  server path directly. This skipped the read-only and per-folder permission checks for files
  inside the user's own folders. Every FTP path is now read as a path in the user's view.
- SFTP: a file opened only for writing (or appending) could also be read. A drop-box user with
  append access but no read access could download other people's files.
- SFTP: appending to a file always counted against the quota as if it were a rewrite at the
  offset the client sent, so appends at offset 0 never used any quota.
- SFTP: one connection could keep guessing passwords until the address was banned, and with
  `127.0.0.1` and other allowlisted addresses it could guess forever. A connection is now dropped
  after 6 failed attempts, and as soon as its address is banned.
- SFTP and FTP: refusals for unknown users, the wrong listener or a blocked address took less
  time than a wrong password, so the response time showed which accounts exist. They now take the
  same time, and FTP no longer says "not subscribed to this listener".
- SFTP and FTP sessions now end when an administrator deletes the user, resets their password,
  or changes their keys, allowed addresses, listeners, folders, groups or permissions. Before,
  the session kept what it was given at sign-in until the client disconnected. A save that
  changes nothing doesn't disconnect anyone.
- FTP with "TLS required" now refuses `USER` and `PASS` until the client has switched to TLS.
  Before, it refused the session only after the password had already crossed the network in plain
  text.
- Listings over SFTP, FTP, WebDAV, the file portal, share links and the admin file browser leave
  out symbolic links that lead outside the shared folder.
- WebDAV: deleting a folder that contained a symbolic link to another folder deleted the files
  in that other folder. A `COPY` or `MOVE` with overwrite removed the existing destination
  before checking the user was allowed to write there.
- Files in the recycle bin count against their owner's quota until they are purged (users can
  empty their own bin in the file portal). Uploading and deleting in a loop could otherwise fill
  the server's disk past any quota.
- Share links stop working when the owner loses web file access. A password-protected link
  only shows who shared it once it is unlocked. A range request that continues a download (video
  players, resumed downloads) no longer counts as another download, and a range from the start
  of the file can't be used to get past the download limit.
- Two-factor sign-in can't be set up again while it is on. Before, someone using an open
  session could replace the authenticator without the current code.
- Live connections to the web GUI opened with an API token are closed when the token is revoked
  or expires, or when the user loses GUI access.
- "Change password" (web GUI and file portal): wrong current passwords count towards an address
  ban, as failed sign-ins do. A password changed with an API token ends every sign-in.
- Clearing the activity log, and editing a webhook, are now recorded in the activity log.
- The admin API refuses to delete a virtual path through another user's URL.
- Upload file names that Windows reads differently (`:`, `<>"|?*`, device names such as `CON`
  or `nul.txt`, a trailing dot or space) are refused.
- Memory used to track failed sign-ins and unlocked share links is now bounded.

### Fixed
- FTP passive mode: when two clients behind the same NAT address were connected and one left,
  the other could get the wrong passive address.
- The web GUI's file browser and download no longer block the server while reading large folders.

## v1.13.0 — 2026-12-06

### Security
- The web GUI sends `Strict-Transport-Security` (HSTS) when it uses a trusted certificate,
  for example from Let's Encrypt. It turns on as soon as a renewed certificate arrives, without a
  restart. The self-signed certificate doesn't send it, so browsers still let you past their warning.
- New *Listen on address* setting for the web GUI server (`WEB_HOST` for the headless server),
  for example `127.0.0.1` behind a reverse proxy on the same machine.
- The sign-in page and the dashboard show a red "not encrypted" warning when they are opened over
  plain HTTP from another machine.
- CodeQL code scanning runs on every push and pull request.
- Desktop app: with debug logging on, signing in wrote the whole user record to the log,
  including the password hash. Only the user name is logged now.
- Email address checks refuse very long input straight away. Before, a pasted 100 kB "address"
  in the email or Let's Encrypt settings kept the server busy for seconds (admin only).
- SFTP and FTP session IDs use a cryptographic random number generator.

### Fixed
- Portal: signing out now clears the user's name from the page.
- Tests: the benchmark and SSH-key end-to-end tests failed about 1 run in 256, because ssh2's key
  generator sometimes writes an Ed25519 key it can't read back. The product doesn't use it.
- Admin GUI: checkboxes placed inside their label rendered as a full-width box on a line of
  their own. This affected "Enable single sign-on", "Send email notifications", the Let's
  Encrypt and scheduled-backup switches, and the terms checkbox.

### Website and docs
- New comparison page (vs FileZilla Server, SFTPGo and commercial servers) and guides:
  set up an SFTP server on Windows, share files with clients, and sign in with Microsoft 365
  or Google.
- New home page headline, an animated demo, search and link-preview metadata, a sitemap and
  robots.txt. The stylesheet link is versioned, so returning visitors get the current styles.
- README: a clearer introduction, badges and the demo GIF.
- GitHub issue templates for bug reports and feature requests.

### Tooling
- `npm run screenshots` also records the README demo GIF (`tools/png-to-gif.js`) and the
  guides' screenshots.
- Tests for the website: links, anchors, images, metadata, navigation and the sitemap.

## v1.12.0 — 2026-12-05

### Added
- **Single sign-on** (OpenID Connect) for the web GUI and the file portal: Microsoft Entra ID,
  Google Workspace, Okta, Keycloak and other providers. Uses the authorization code flow with PKCE,
  and checks the ID token's signature, issuer, audience, expiry and nonce. A sign-in maps to an
  existing user, who must have GUI or web file access. Configure it under Security → Single Sign-On.
- **Email notifications** (SMTP with STARTTLS or TLS):
  - alerts when a listener cannot start, a scheduled backup or certificate renewal fails, or an
    address is banned;
  - optionally, uploads, downloads, deletes, sign-ins and share links, collected into one email;
  - a "Send test email" button; failures are logged as `EMAIL_FAILED`.
- **Let's Encrypt certificates** (ACME, HTTP-01) for HTTPS and FTPS. They are issued and renewed
  automatically 30 days before expiry, and running servers switch to a new certificate without a
  restart.
- **WebDAV** at `/webdav`, so a user's folders can be mapped as a network drive in Windows
  Explorer, the macOS Finder or GNOME Files. It follows the same permissions, quotas, bandwidth
  limits and recycle bin as SFTP, and is turned on under Listeners → WebDAV.
- **User groups**: listeners, permissions and folders given to a group apply to all its members,
  combined with each user's own settings (database schema version 3).
- **Windows service**: the listeners can run as a service (WinSW) that survives logoff and
  reboots, managed from the desktop app. `web-only.js --stop` stops a headless server.
- A listener that cannot start at boot is recorded in the activity log (`LISTENER_START_FAILED`).
- Screenshots in the README and on the website, generated with `npm run screenshots`.

### Release and tooling
- Windows builds are signed with Azure Trusted Signing when its secrets are set, otherwise with a
  .pfx certificate.
- A winget job submits each release to winget-pkgs once a `WINGET_TOKEN` secret is set.
- Releases check that packages ship ssh2's native crypto module and, on Windows, the service wrapper.
- `npm run ci:local` runs CI's checks locally, including a clean `npm ci` lockfile check.
- `tsconfig.json` is ready for TypeScript 7 and emits the same JavaScript. CI also type-checks with
  TypeScript 7 and type-checks `tools/`.
- Electron 45.6.1. New dependencies: `@peculiar/x509` (certificate requests) and `nodemailer`.

## v1.11.0 — 2026-12-05

### Performance
- FTP commands and deletes no longer block the server: FTP path checks (including the
  symlink checks on every command), uploads, renames and listings, and moving files to the
  recycle bin (SFTP, FTP and the portal) now run on Node's I/O thread pool.

### Tools
- `npm run bench`: SFTP benchmarks (download and upload throughput, latency under load,
  STATs per second, small-upload latency, large listings) against a build, on a throwaway
  server. See `tools/README.md`.

## v1.10.1 — 2026-12-05

### Fixed
- SFTP: for a user with a storage quota, the first upload after a delete or rename held up
  every other request of the session (folder listings, file checks) while their usage was
  measured again, which takes a walk of all their folders: seconds or minutes on large
  trees, long enough for clients to time out. Only that upload's writes wait for the
  measurement now.

### Tests
- Every test run starts from a fresh folder for generated keys and certificates, created
  before the first test, so a run on a developer machine starts exactly like one on a new
  CI runner.

## v1.10.0 — 2026-12-05

### Performance
- SFTP requests no longer block the server: file reads and writes, opens, stats, folder
  listings, renames, deletes, folder creation and the symlink checks on every path run on
  Node's I/O thread pool, so one client on a slow disk (USB drive, network share) no longer
  stalls every other connection, the web portal and the desktop GUI. Requests still take
  effect in the order the SFTP specification requires: overlapping reads and writes on a
  file, and anything that changes a path, in the order received; the rest side by side.
- The Docker image now compiles ssh2's native crypto module, which roughly doubles SFTP
  encryption throughput (AES-128-GCM about 350 to 690 MB/s on an Intel N100). The server
  logs a warning when running under Node without it.
- Upload checksums (SFTP, FTP, the portal, share links, cloud uploads) are computed as the
  bytes arrive instead of reading every finished file back from disk, halving the disk
  reads an upload costs.
- The activity log no longer halves the rate of SFTP metadata requests (STAT, OPEN, folder
  listings, each logged as an entry): database statements are prepared once and reused, and
  the entries logged in one event-loop turn are written in a single transaction. STATs per
  second with logging on went from about 6,900 to 10,700 (12,200 with no logging at all).
- Storage quotas: usage is kept as a running figure and refreshed in the background, so
  users with a quota no longer have an upload freeze for a full walk of their folders every
  30 seconds (3 to 5 seconds each with 100,000 files). Simultaneous uploads share one
  measurement, and folders are measured in parallel.

### Fixed
- SFTP: scripted OpenSSH sessions (`sftp -b`) hung after their last command until the idle
  timeout dropped them, because the server never closed its side of the SFTP channel.
- SFTP: folders with more than about 3,000 entries could not be listed (clients reported
  "Received message too long" and disconnected). Listings are now sent in pages.
- SFTP: READ, FSTAT and CLOSE accepted any file-descriptor number as a handle, so a signed-in
  user could read from, or close, files the server process itself had open (such as its
  database). Only handles the session opened are accepted now.
- Quotas: after a delete or rename, writes to files that were already open were not checked
  against the quota until the next file was opened.
- SFTP: a READ asking for more than 255 KB is answered with at most 255 KB (as OpenSSH
  does) instead of allocating whatever size the client asks for, up to 4 GB.
- Web admin GUI: when the live-update connection dropped (for example while the server
  restarted), it stopped for good until the page was reloaded, because the page called a
  logger that only exists on the server.
- Web admin GUI: a page whose sign-in has ended (logged out, expired, password changed
  elsewhere, user deleted) now goes back to the sign-in page. It used to keep refreshing,
  with every refresh failing.
- Logging out no longer leaves background refreshes running.
- The Activity Log settings say correctly that old entries are purged once a day as well as
  at startup.

### Tests
- Complete GUI test suite: new Playwright specs for the setup wizard, two-factor sign-in,
  read-only users, every Security section (bans, LDAP, protocol security, backup and
  restore, scheduled backups, API tokens, audit export), the dashboard, FTP / FTPS
  listeners, SSH keys, IP restrictions, quotas, webhooks, the recycle bin, shared links and
  the activity-log tools. The portal tests add the recycle bin, quota display, folder links
  and download limits; the desktop tests add the native file dialogs. 81 GUI tests in all.

## v1.9.1 — 2026-12-03

### Dependencies
- The desktop app now runs on Electron 45 (45.5.0), up from Electron 44.
- Updated express 5.3.0, ldapts 9.3.6, ws 8.23.1, the AWS SDK for S3 and other minor and
  patch releases.
- Development: Jest 30, @types/node 26 and Playwright 1.65. The TypeScript `lib` setting is
  now ES2022.
- Build and release workflows use the current major versions of the GitHub Actions they
  depend on (setup-node v7, upload-artifact v7, download-artifact v8, docker/build-push v7,
  login v4, setup-buildx v4).

## v1.9.0 — 2026-12-03

### Fixed — permissions (SFTP, FTP, file portal, share links)
- **"Apply to subdirectories" was ignored.** With it off, permissions now cover only the
  mapped folder and the entries directly in it; subfolders are listed but cannot be opened.
- **Rename could destroy a file without Delete permission.** Renaming onto an existing file
  now needs Delete on it, and the replaced file goes to the recycle bin (SFTP and FTP).
  Renaming onto a folder is refused.
- **Append-only users could create and overwrite files.** Append now only adds to the end of
  an existing file (FTP `APPE`, resuming at the current end). Write covers creating,
  overwriting and editing. On the listener level, Create is needed for new files and Edit for
  existing ones.
- **Paths outside every mapping fell back to the first mapping**, so for example `/stray.txt`
  was written into `/docs`. Such paths are now refused. Users without a `/` mapping see
  read-only folders leading to their mappings (`/` → `photos` → `2024`); this also works in
  the file portal.
- SFTP `STAT` of a missing nested path no longer creates folders; only a missing mapped root
  folder is created.
- FTP `LIST` failed for users with List but not Read permission.
- FTP `SITE CHMOD` was unrestricted. It is now accepted but never changes modes, and needs
  the listener's Edit permission.
- The file portal no longer lets a user rename a mapped root folder, and it re-checks the
  account's IP restriction on every request instead of only at sign-in.
- Share links re-check the owner's current access on every visit: a folder link needs List
  and Read, a file link Read, an upload link Write.

### Fixed — transfers and audit
- SFTP resumed uploads were truncated, because files opened for writing without TRUNC were
  opened with `w`. SFTP read-write opens (`rw`) failed.
- FTP `APPE` and `REST` + `STOR` truncated the file instead of appending or resuming.
- FTP deletes were logged twice, and before the delete had happened. A failed delete was also
  reported to webhooks and metrics as a delete. Each delete is now one event after success;
  a failure logs `DELETE_FAILED`.
- Share-link download limits could be exceeded by concurrent downloads; they are now claimed
  atomically. Concurrent drop-box uploads of the same name no longer overwrite each other.
- SFTP transfers were slowed to a few hundred KB/s on some systems by Nagle's algorithm
  interacting with delayed ACKs. The server now sets `TCP_NODELAY`.

### Fixed — sign-in and operations
- Changing or resetting a password now ends all of that user's admin-GUI **and** file-portal
  sign-ins, except the session that made the change. Deleting a user ends them too. In the
  desktop app this works even when the web server is not running.
- The desktop app now purges old activity-log entries every day, not only at startup.
- The headless server no longer overrides `SLIGHTSFTP_CERT_DIR` with the working directory.

### Improved — GUI
- The virtual-path dialog explains Write, Append, Rename and "Also apply these permissions to
  subfolders"; its labels are clickable, and its path placeholder matches the platform.
- Fixed: the Edit and Remove buttons of a virtual path submitted, and closed, the whole Edit
  User dialog.
- Edit User names the user being edited. The GUI role can only be chosen when GUI access is
  on, and an existing role is kept.
- The activity log has a filter box and a "Failures only" switch.
- The Security panel starts with jump links to its sections.
- The theme and 2FA buttons are no longer red like Logout. The listener button is now called
  "Edit", since it changes more than the port.
- The setup wizard shows the file-portal address.
- The file portal's Size and Modified columns line up for files and folders.
- The browser sign-in page no longer shows a close button that did nothing.

### Documentation
- Configuration, API and the virtual-path permissions guide now describe the exact
  permission behaviour. The API reference adds `GET /api/users/:username/usage`, the portal
  trash, share and account endpoints, and the `sshAlgorithms` / `tlsMinVersion` settings.
- Troubleshooting now uses `LOG_LEVEL=debug` (there is no `DEBUG=slightsftp:*`) and the real
  default ports. The download page adds macOS, and the docs index lists every page.

### Upgrade notes
These permission changes are deliberate and may refuse things that used to work:
- Renaming onto an existing file needs Delete permission.
- Users with Append but not Write can no longer create or overwrite files. Give them Write
  if they upload new files.
- Paths outside every mapping are refused instead of landing in the first mapping. Give
  users a `/` mapping if they relied on that.
- Mappings with "Apply to subdirectories" switched off no longer reach their subfolders.
  Check such mappings before upgrading.

## v1.8.1 — 2026-11-27

### Fixes
- Release workflow: the software bill of materials step failed, so v1.8.0 published only
  its Docker image and no installers. `npm sbom --omit=dev` also left out most shipped
  packages; `tools/production-sbom.js` now builds the SBOM from the full tree minus the
  packages the lockfile marks as dev-only. There are no changes to the application.

## v1.8.0 — 2026-11-27

### Fixed
- FTP sessions were never removed when a client disconnected: ftp-srv connections emit no
  `close` event, so every FTP sign-in stayed in the live sessions list, its transfer
  statistics stayed in memory for the life of the process, and no LOGOUT was logged.
  Sessions now end on the server's `disconnect` event.

### Added
- `tools/load-test.ts`: concurrent SFTP / FTP upload-download-verify load test with
  throughput and latency percentiles (`--self` starts its own throwaway server), and a
  concurrency regression test in the suite (30 simultaneous clients, a 64 MB transfer).
- Documentation: a *Running in Production* guide (deployment model, Docker, reverse proxy,
  upgrades and rollback, backup and restore, monitoring, hardening checklist).
- Scheduled backups: every N hours (default daily) a configuration backup is written to a
  folder (default `backups` next to `config.db`), encrypted when a passphrase is set, and
  the newest N (default 7) are kept. Configure under *Security → Backup & Restore* or
  `GET/PUT /api/backup/schedule`; *Back up now* / `POST /api/backup/schedule/run`.
- Structured logging: `LOG_FORMAT=json` writes one JSON object per line; `LOG_FILES=false`
  logs to stdout only. Web requests get an `X-Request-Id` (a proxy's id is kept), which is
  added to every log line written while handling the request, and an access log at the
  `http` level (`LOG_LEVEL=http`).
- Monitoring: Prometheus metrics at `GET /metrics` (API token required) — sessions,
  listener status, sign-ins, transfers and bytes by protocol, bans, plus process and
  Node.js runtime metrics — and health checks `GET /healthz` (liveness) and `GET /readyz`
  (fails while an enabled listener is down). The Docker `HEALTHCHECK` now uses `/readyz`,
  so a listener that cannot start marks the container unhealthy.

### Changed
- Repository: `SECURITY.md` (private vulnerability reporting), `CONTRIBUTING.md` (build,
  test, layout, database migrations) and Dependabot (npm, GitHub Actions, Docker). Sixteen
  outdated status and how-to documents, three abandoned `.skip` test suites and two test
  suites that were excluded from runs were removed; helper scripts moved to `tools/`.
- Logs: no colour codes when the output is not a terminal (`docker logs`, journald), ISO
  8601 timestamps in log files, and per-operation SFTP messages (path mapping, permission
  checks) moved to the `debug` level. The undated "daily" log file, which was never
  pruned, is gone; `combined.log` and `error.log` rotate at 10 MB.
- Graceful shutdown. On SIGTERM / SIGINT (`docker stop`, systemd, Ctrl+C) the headless
  server stops accepting connections, gives transfers in progress up to
  `SHUTDOWN_GRACE_MS` (default 5 s) to finish, disconnects the remaining clients,
  delivers pending webhooks and syslog messages, and closes the database. A second signal
  exits at once. `docker-compose.yml` allows 20 s (`stop_grace_period: 30s`).
- Stopping or restarting a listener now disconnects its SFTP clients (before, they could
  keep working and the stop waited until they left). The desktop app now finishes closing
  servers and the database before it quits.
- Uncaught exceptions in the headless server are logged and trigger a graceful exit with
  code 1, so Docker or systemd restarts it; unhandled promise rejections are logged.
- The configuration database has a schema version (`PRAGMA user_version`) and is upgraded
  by numbered migrations, each in its own transaction. Before an upgrade changes an
  existing database, a copy is saved next to it (`config.db.v<old>-<time>.bak`, newest
  three kept). A database or backup written by a newer version is refused with a clear
  message instead of being opened; the desktop app shows it in a dialog.
- Web GUI and file portal sign-ins are stored in the configuration database (only a
  SHA-256 hash of each session token), so restarting or updating the server no longer
  signs everyone out. Sessions are left out of backups; restoring one keeps the current
  sign-ins. Changing your portal password now signs out your other portal sessions.
- The configuration database now runs on Node's built-in SQLite (`node:sqlite`) in WAL
  mode instead of sql.js. sql.js kept the whole database in memory and rewrote the entire
  file after every change; now each change is written to disk as it is made, so large
  activity logs no longer slow the server down and a crash loses nothing that was saved.
  Existing `config.db` files open as they are. Requires Node.js 22.16 or later.
- Foreign keys are now enforced (sql.js silently switched them off). The activity log is
  kept when a listener is deleted (older databases are upgraded to drop the cascading
  delete), and leftover permissions or subscriptions of deleted users are removed.

### Security
- Releases publish `SHA256SUMS`, a CycloneDX SBOM and build provenance attestations for
  the installers; the Docker image is signed with Sigstore cosign and carries SBOM and
  SLSA provenance. Windows and macOS installers are signed (and the .dmg notarized) when
  the maintainer's certificates are configured — see `docs/RELEASE.md`.
- SFTP no longer accepts SHA-1: by default the SSH listener offers only modern key
  exchange (curve25519, DH groups 16/18, group exchange SHA-256), AEAD/CTR ciphers and
  SHA-2 MACs, and disconnects clients that can only use `ssh-rsa` (SHA-1) host key
  signatures — as OpenSSH itself does since 8.8. Choose *Compatible* under
  *Security → Protocol Security* for clients that need SHA-1. The minimum TLS version for
  HTTPS and FTPS is configurable (TLS 1.2 default, or 1.3 only).
- An uncaught error no longer makes the logger exit the process immediately (winston's
  exception handlers did, which skipped the graceful shutdown and could close the desktop
  app); the entry points handle them.
- `npm audit` reports no known vulnerabilities in the shipped dependencies. The
  unmaintained `ip` package under `ftp-srv` (GHSA-2p57-rm9w-gvfp, no fixed release) is
  replaced by a minimal vendored implementation of the one function `ftp-srv` uses
  (`vendor/ip`). CI now fails on high-severity advisories in production dependencies.
- Developer scripts no longer ship in the desktop packages and the Docker image. Among
  them was a one-off script that reset the `admin` password to `admin123`; it and three
  other obsolete scripts were removed, and the test tools moved to `tools/` (built to
  `dist-tools/` with `npm run tools:build`). Builds now start from an empty `dist/` and
  leave out TypeScript declaration files.
- Configuration backups can be encrypted with a passphrase (AES-256-GCM, key derived with
  scrypt), from the desktop app, the web GUI, or `POST /api/backup` with
  `{ "passphrase": "..." }`. Restore with `{ "bundle": ..., "passphrase": "..." }`.
  Downloading an unencrypted backup now asks for confirmation.
- Secrets stored in `config.db` — cloud storage credentials, the LDAP bind password,
  webhook signing secrets and two-factor secrets — are now encrypted (AES-256-GCM) with a
  master key kept outside the database: `secret.key` next to `config.db` (created on first
  start, owner-only) or the `SLIGHTSFTP_MASTER_KEY` environment variable. Existing
  plaintext values are encrypted on the first start. Configuration backups include the
  key file. **Copy `secret.key` together with `config.db`** if you move a server by hand.
- Symlinks inside a shared folder can no longer lead users out of it. Every SFTP, FTP,
  file portal, share link and web API path is now checked after following symlinks; a
  link (or dangling link) pointing outside the user's folders is refused. Before, only
  `..` was blocked, so a link such as `docs/etc -> /etc` exposed the target.
- The live-events WebSocket of the web GUI now requires a signed-in session (or an API
  token). Before, anyone who could reach the web port could watch the activity feed.
- Web GUI sessions now end after 24 hours on the server, and immediately when the user is
  deleted, loses GUI access or has their password reset (a password change also signs out
  the user's other sessions).
- The default `admin` / `admin123` account is only created on a fresh install. Deleting or
  renaming it is now permanent; before, it came back with the default password on restart.
- `GET /api/settings` no longer returns the LDAP bind password, and `PUT /api/settings/:key`
  only accepts plain GUI settings (security settings have their own validated endpoints).
- Web sign-in checks the password before revealing whether an account has GUI access, and
  unknown accounts take as long to reject as a wrong password.
- `config.db` is now readable by its owner only (existing files are fixed on start).
- Dependency updates for published advisories (`ws`, `body-parser`, `path-to-regexp`,
  `proxy-addr`, `lodash`, ...).
- **Reverse proxies**: set the trusted proxies (`TRUST_PROXY` environment variable or the
  `trustProxy` setting, e.g. `loopback` or `10.0.0.0/8`) and brute-force bans, IP
  allow-lists and the activity log see the real client address. Before, every client
  behind a proxy shared the proxy's address — and a proxy on the same host was never banned.
  Without the setting, `X-Forwarded-For` is ignored.
- Security headers on every page (Content-Security-Policy, no framing by other sites,
  `nosniff`, same-origin referrers), and state-changing requests sent from another site's
  page are refused (cross-site request forgery).
- Password checks for every sign-in (SFTP, FTP, web GUI, portal, share links) no longer
  block the server while they run, so a burst of login attempts cannot stall transfers.
  The file portal no longer reveals by response time whether an account exists.
- SFTP clients must finish signing in within 30 seconds, and each listener accepts at most
  200 concurrent connections (`maxConnectionsPerListener` setting).
- The activity log API returns at most 1000 entries per request; backups up to 200 MB.
- **Desktop app windows are isolated**: the dashboard and sign-in pages run sandboxed,
  without Node.js access, and talk to the app only through an allow-listed bridge; they
  cannot open new windows or navigate to other sites. A script injected into a page can
  no longer run programs on the computer.

- **Deleting a user now revokes their API tokens and share links.** Before, they stayed
  in the database, and a new account created later with the same name inherited them.
  Folder and listener access of deleted users and listeners is also removed.

- **LDAP StartTLS**: *Use StartTLS* upgrades `ldap://` connections before any password is
  sent (a server that refuses it fails the sign-in instead of falling back). *Test
  connection* warns when passwords would be sent unencrypted.

- **Read-only GUI users**: a user's *GUI role* can now be *Read-only*: they see the
  dashboard but cannot change anything, download users' files or configuration backups,
  or see share-link tokens and webhook URLs. Enforced by the server for the web GUI, the
  REST API (including their API tokens) and the desktop app. Existing GUI users stay
  administrators, and the last administrator cannot be deleted or demoted.
- The desktop app's internal API now refuses every request except sign-in until someone
  has signed in.

### Fixes
- `config.db` is written atomically, so a crash or power loss during a save can no longer
  leave a truncated database. Activity log writes are batched instead of rewriting the
  whole file for every event.
- Each live activity event was sent to the web GUI twice.
- SFTP: clients that preserve timestamps on upload (WinSCP's default, `put -p`) no
  longer get "unsupported operation" errors; `FSTAT` reports the size of an open file.
- FTP passive mode on a listener bound to `0.0.0.0` now advertises the address the client
  connected to instead of `0,0,0,0` (unless `FTP_PASV_URL` is set).
- The admin file browser lists folders that contain broken symbolic links.
- Activity of the web GUI and desktop app (not tied to a listener) is stored without a
  listener reference instead of the non-existent listener `0`.
- Docker: the health check works with `WEB_HTTPS=true` (it always reported *unhealthy*),
  and the headless server now prunes the activity log by its retention period.
- Linux and macOS packages keep configuration, keys and logs in the per-user application
  data folder (e.g. `~/.config/SLightSFTP`) instead of the read-only program folder.
  Windows installs are unchanged.

### Upgrade notes
- Running from source or with `npm` needs Node.js 22.16 or newer and npm 10 or newer
  (installers and the Docker image include their own runtime).
- SFTP clients that can only use SHA-1 (`ssh-rsa` signatures, `hmac-sha1`) are
  disconnected. Set *SSH algorithms* to *Compatible* if you still have such clients.
- **Copy `secret.key` together with `config.db`** when moving a server by hand (backups
  include it). Stored secrets are encrypted with it on first start.
- The first start upgrades `config.db` and saves a copy of the old file next to it
  (`config.db.v<N>-<time>.bak`). An older version refuses to open the upgraded file:
  restore that copy to roll back.
- Stopping a listener or the server now disconnects connected users after a grace period
  (`SHUTDOWN_GRACE_MS`, default 5 s). With Docker, give `docker stop` at least that long.

## v1.7.0 — 2026-10-19

### New
- **Cloud storage folders**: point a user's virtual path at an Amazon S3 bucket (or an
  S3-compatible service such as MinIO, Wasabi, Cloudflare R2 or Backblaze B2) or an Azure
  Blob container. SFTP, FTP, the file portal, share links and the admin file browser all
  work there. Add connections in the new *Cloud Storage* panel (with *Test connection*),
  then choose the bucket as the *Storage* of a virtual path. Quotas, speed limits,
  checksums and webhooks work as for local folders.
- REST API: `/api/storage`. The API documentation now also covers API tokens, the recycle
  bin, audit export, backup / restore, update checks and directory sign-in.

### Security
- **FTP permissions for relative paths**: after changing into a read-only folder, FTP
  checked file names relative to that folder against the *root* folder's permissions, so
  uploads, deletes and renames there could be allowed. Upgrade is recommended if you give
  FTP users folders with different permissions.
- The desktop app now runs on **Electron 44** (was Electron 28, which no longer receives
  security fixes).

### Fixes
- FTP now maps nested virtual paths (e.g. `/reports` inside `/`) to the right folder.
- SFTP file handles are closed when a client disconnects without closing them.
- The features page no longer describes the old password hashing.

### Upgrade notes
- Running from source or with `npm` needs Node.js 22.12 or newer (installers and the
  Docker image include their own runtime).
- In a cloud folder, deletes are permanent (the recycle bin covers local folders), and
  files cannot be moved between a bucket and a local folder with a single rename.
- Configuration backups include cloud storage access keys: store them safely.

## v1.6.0 — 2026-10-19

### New
- **LDAP / Active Directory sign-in**: users can sign in with their directory password over
  SFTP, FTP, the web GUI, the file portal and the desktop app (Security → Directory Sign-in).
- **macOS installer** (`.dmg`, Intel and Apple Silicon). It is not signed: the first time,
  right-click the app and choose *Open*.
- **First-run setup wizard**: share a first folder with a user in one step on a new install.
- **Dark mode** for the dashboard (follows the system, or pick with the 🌓 button).
- **Update notifications**: the dashboard shows when a newer release is available.

### Fixes
- Release builds no longer fail on extra build-record artifacts.

## v1.5.0 — 2026-10-19

### New
- **Docker image**: `ghcr.io/slightlabs/slightsftp` runs the headless server with the web
  admin GUI; data lives in the `/data` volume (see `docker-compose.yml`). FTP passive mode
  can be set with `FTP_PASV_URL`, `FTP_PASV_MIN`, `FTP_PASV_MAX`.
- **Storage quotas** per user, enforced over SFTP, FTP, the portal and share links.
- **Speed limits** per user (upload / download KB/s), shared across all their sessions.
- **Recycle bin**: deleted files can be restored by the user (portal) or an admin, and
  are purged after a retention period (default 30 days).
- **API tokens**: personal access tokens (`Authorization: Bearer sst_…`) for scripts.
- **Backup & restore** of the whole configuration, including the SFTP host key and TLS
  certificate.
- **Audit export**: forward activity to syslog / SIEM (RFC 5424, UDP or TCP) and record a
  SHA-256 checksum of every uploaded file.

### Upgrade notes
- The recycle bin is on by default; deleted files now go there. Turn it off or change the
  retention in *Recycle Bin*.

## v1.4.0 — 2026-10-19

### Security
- **SFTP public-key sign-in now verifies signatures.** Earlier versions accepted any
  signature for a listed public key, so anyone who knew a user's *public* key could sign
  in as that user. Upgrade is strongly recommended if you use key-based logins.
- **Brute-force protection**: repeated failed logins from one address (SFTP, FTP, web
  GUI, file portal, share-link passwords) ban it temporarily. Ban list with Unban in the
  new Security panel; loopback is never banned by default.
- **Two-factor sign-in (TOTP)** for the desktop app, web GUI and file portal, with any
  authenticator app. Admins can reset a user's 2FA.
- **Per-user IP allow-lists**: restrict accounts to addresses / CIDR ranges.

### New
- **Webhooks**: notify Slack, Teams or any URL on uploads, downloads, deletes, sign-ins,
  failed sign-ins and share links — with user / path filters, HMAC signatures and retries.
- **Live transfers**: files in progress with speed, and per-session totals, on the
  dashboard and in Active Sessions.
- **OpenSSH public keys**: paste `authorized_keys` lines (Ed25519, RSA, ECDSA), several
  per user.

### Upgrade notes
- Existing single base64 public keys keep working; they are shown in OpenSSH format
  after the user is next saved.
- Brute-force protection is on by default (5 failures in 10 minutes → 15 minute ban);
  adjust it in Security.

## v1.3.0 — 2026-10-19

### New
- **Browser file portal** at `/files`: users with portal access browse, upload
  (button or drag and drop, with progress), download, create folders, rename and
  delete — limited by the same virtual-path permissions as SFTP/FTP.
- **Share links**: expiring, optionally password-protected download links for files
  and folders, upload-only "request files" links, download limits, QR codes,
  "My links" with revoke, and a Shared Links panel for admins.
- **HTTPS for the web GUI** with an automatically generated certificate (or your own).
- **FTPS (explicit TLS)** per FTP listener: off, optional or required.
- **Forced password change** when signing in with the default password or when an
  admin requires it ("Require password change at next GUI login").
- SFTP **host key fingerprint** shown on each SFTP listener.
- Real **REST API documentation** on the website.
- The activity log records completed **uploads and downloads with their size** for
  SFTP and FTP (previously SFTP only logged "OPEN").

### Security
- Passwords are stored as **salted scrypt** hashes; existing SHA-256 hashes are
  upgraded automatically at the next successful login.
- The SFTP host key is now persistent. Previously every restart created a new key,
  so clients warned that the server identity had changed.
- User APIs no longer return password hashes.

### Upgrade notes
- The first sign-in with `admin` / `admin123` now asks for a new password.
- SFTP clients will see a new host key once after upgrading; it stays stable from
  then on (compare it with the fingerprint shown on the listener).
- The web portal is off for existing users; enable it per user in Edit User.

## v1.2.0 — 2026-10-19

### Security
- **SFTP and FTP path traversal fixed.** Clients could use `..` to list and download
  files outside their virtual root (including `config.db`). Paths are now normalised and
  confined to the user's virtual paths on both protocols.
- **File browser traversal fixed** in the web API (`/api/files/browse`) and the desktop
  `browse-files` / `download-file` handlers.
- **GUI script injection fixed.** File names, paths, usernames and other server data are
  now HTML-escaped before rendering. With `nodeIntegration` enabled, a malicious file name
  uploaded over FTP/SFTP could previously execute code in the admin dashboard.

### Fixes
- Users created or given a new password from the **web GUI** could never log in: the
  password was hashed twice. The same bug broke the default `admin` login of a fresh
  `web-only` install.
- SFTP uploads failed for users without a listener-level permission row; WRITE now honours
  the access granted when the file was opened. Append-only users can open files in append mode.
- Saving a user in the **Edit User** dialog silently removed download (Read) permission and
  could never turn "List Directories" off. A *Read Files* permission was added to the dialog.
- **Edit Port** in the listener dialog never worked (the listener id was not filled in).
  In the desktop app a running listener is now restarted on its new port.
- The web GUI's Settings, Activity Log maintenance, File download, folder picker and
  Edit User / Edit Listener actions failed with "Unknown IPC channel"; all are now
  backed by REST endpoints.
- Web GUI logout now returns to the login page.
- Server (FTP/SFTP) activity is pushed live to web GUI clients over WebSocket.
- Starting the web GUI server on a busy port now fails cleanly instead of hanging (and
  could crash the desktop app).
- Desktop app: logging in no longer leaks hidden login windows, never stacks a second
  dashboard, and no longer adds a duplicate tray icon on every login.
- Default listeners use non-privileged ports again (SFTP 2222, FTP 2121) and old
  development databases are migrated.
- *Help → About* shows the real application version.

### Testing
- New true end-to-end suite: web API → live SFTP/FTP listeners → real clients.
- The Electron main process (`main.ts`) is now tested with a real backend (all IPC handlers).
- The real dashboard (`index.html` + `renderer.js`) and login window are tested in jsdom.
- Contract tests keep the GUI, the Electron IPC handlers, the preload whitelist and the
  web-mode IPC shim in sync.
- Playwright GUI suites drive the real web GUI in Chromium and the real Electron app.
- CI runs the GUI suites; releases are only built after the whole test suite passes.
