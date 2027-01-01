# Publishing Releases

This guide explains how to build and publish SLightSFTP installers for Windows and Linux.

## 🚀 Recommended: Automated GitHub Actions (Easiest)

Use GitHub Actions for automated cross-platform building - no local setup required!

### Setup (One-time)

1. GitHub Actions workflow is already configured in `.github/workflows/release.yml`
2. No additional setup needed - it uses GitHub's built-in runners

### Create a Release

Merge the pull requests. Every Monday the *Auto release* workflow
(`.github/workflows/auto-release.yml`) releases everything merged since the last release, if
CI passed on the newest commit of `master`: it picks the version, updates `package.json`,
`CHANGELOG.md` and the website, commits and tags that, and starts the release build.

| Commit message on `master` (for a pull request: its title) | Release |
| --- | --- |
| `feat: …` | minor (1.4.2 → 1.5.0) |
| `feat!: …`, `fix!: …`, or a `BREAKING CHANGE:` line in the body | major (1.4.2 → 2.0.0) |
| anything else | patch (1.4.2 → 1.4.3) |
| contains `[skip release]` | no release for this change alone; it goes out with the next one |

- The changelog entry is the *Unreleased* section of `CHANGELOG.md`; without one it is
  written from the commit messages.
- To release without waiting for Monday (a security fix, say), start the workflow on the
  *Actions* page or run `gh workflow run auto-release.yml`.
- The highest change wins: one `feat:` among five fixes makes a minor release.
- If CI failed or is still running on the newest commit, the workflow fails and releases
  nothing; start it again once CI has passed.
- `node tools/prepare-release.js --dry-run` prints the version that would come next.
- If a release build fails after its tag was pushed, re-run its failed jobs on the
  *Actions* page, or run `gh workflow run release.yml --ref v1.2.3`.
- The workflow pushes the release commit straight to `master`. A branch protection rule
  that requires pull requests would block it.

To release by hand instead, update the version, then push the commit and its tag together:

```bash
git tag v1.1.0
git push --atomic origin master v1.1.0
```

GitHub Actions will automatically:
- Build Windows installer on Windows runner
- Build Linux installers on Linux runner  
- Create GitHub Release
- Upload all installers as release assets

### Code signing (optional, recommended)

Without certificates the installers are built **unsigned** (Windows SmartScreen and
macOS Gatekeeper warn users). Add these repository secrets (*Settings → Secrets and
variables → Actions*) and the release workflow signs automatically:

| Secret | What it is |
| --- | --- |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | Windows, [Azure Trusted Signing](https://learn.microsoft.com/azure/trusted-signing/): an Entra app registration with the *Trusted Signing Certificate Profile Signer* role |
| `AZURE_SIGNING_ENDPOINT` | The signing account's regional endpoint, e.g. `https://eus.codesigning.azure.net` |
| `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` | The Trusted Signing account and certificate profile names |
| `AZURE_SIGNING_PUBLISHER` | The publisher name exactly as in the certificate (e.g. your validated legal name) |
| `WIN_CSC_LINK` | Or, instead of Azure: a Windows code-signing certificate (.pfx), base64-encoded or an https URL |
| `WIN_CSC_KEY_PASSWORD` | Its password |
| `MAC_CSC_LINK` | Apple *Developer ID Application* certificate (.p12), base64-encoded |
| `MAC_CSC_KEY_PASSWORD` | Its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | For notarization of the .dmg |

Azure Trusted Signing is the cheapest way to get rid of the Windows SmartScreen warning
(a monthly subscription, no hardware token); when its secrets are set it takes precedence
over `WIN_CSC_LINK`. The macOS build uses the hardened runtime with
`build/entitlements.mac.plist`; signing and notarizing needs a paid Apple Developer
account, and is also what a Homebrew cask needs.

### Windows Package Manager (winget)

The package is `SLightLabs.SLightSFTP`; its manifests are written by
`tools/package-manifests.js` and attached to each release (`package-manifests.zip`). The
first version has to be submitted by hand to
[microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs) (see
`packaging/winget/README.md`), and the Microsoft CLA signed on that pull request.

After that, each release submits itself: the `winget` job in the release workflow runs
`wingetcreate update` with the new MSI and opens the pull request. Add a `WINGET_TOKEN`
repository secret, a classic personal access token with the `public_repo` scope from the
account that owns your winget-pkgs fork. Without the secret the job only shows a warning, and it
never runs for pre-release tags such as `v1.12.0-beta.1`.

Status: the first submission is microsoft/winget-pkgs#498985. In January 2027 its reviewer asked for manifest
schema 1.28.0 (1.12 is the minimum) and a `PrivacyUrl`, which is `docs/privacy.html` on the website: keep that page
true when the app stores or sends something new. To update the submission, copy the files in the release's
`package-manifests.zip` to `manifests/s/SLightLabs/SLightSFTP/<version>/` on the pull request's branch in your
winget-pkgs fork, in place of the older version.

### Homebrew (macOS)

Every release attaches `package-manifests.zip`, written by `tools/package-manifests.js`:
the winget manifests above and `homebrew/Casks/slightsftp.rb`. The cask
belongs in the tap [slightlabs/homebrew-slightsftp](https://github.com/slightlabs/homebrew-slightsftp)
(`Casks/slightsftp.rb`); users install with `brew install --cask slightlabs/slightsftp/slightsftp`.

The `homebrew` job in the release workflow pushes the new cask to the tap. It needs a
`HOMEBREW_TAP_TOKEN` repository secret: a fine-grained personal access token with *Contents: read and
write* on `slightlabs/homebrew-slightsftp` only. Without the secret the release still succeeds, but the job
shows a warning and the tap keeps offering the previous version: copy the cask from the release's
`package-manifests.zip` by hand.
The main homebrew-cask repository asks for a notarized app and some popularity first.

### What every release publishes

- The installers (.msi, .dmg, .AppImage, .deb)
- `SHA256SUMS` — checksums of the installers
- `sbom.cdx.json` — CycloneDX software bill of materials of the shipped dependencies
- Build provenance attestations for each installer (GitHub artifact attestations)
- The Docker image `ghcr.io/<owner>/slightsftp` (amd64 and arm64), signed with Sigstore cosign (keyless) and
  carrying SBOM and SLSA provenance attestations

### Mac build machines, and the check at the end

Both Mac installers are built on `macos-latest` (Apple Silicon). When GitHub has no such machine it cancels the job
after about 15 minutes; the job *build (macOS, on Intel)* then builds the same installers on an Intel machine. If there
is none either, the "Auto release" workflow runs the cancelled jobs again, up to five times. The run then shows a
cancelled job although the release is complete. (To stop a release build that is under way, cancel the run while the
installers are being built, and cancel it again if the Intel job starts.)

The last job, *Check what was published*, downloads the release as a user would: every installer, the Docker image
without signing in, and the Homebrew cask with its checksums. To check a release by hand:

```bash
node tools/check-published.js 1.23.0
```

### Verifying a download

```bash
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify SLightSFTP-1.23.0-setup.msi --repo slightlabs/slightsftp
cosign verify ghcr.io/slightlabs/slightsftp:1.23.0 \
  --certificate-identity-regexp 'https://github.com/slightlabs/slightsftp/.github/workflows/release.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

### Manual Trigger

You can also trigger builds manually from GitHub Actions tab in your repository.

### Website stylesheet

After changing `docs/css/styles.css`, bump the `?v=` on its `<link>` in every `docs/*.html` page
(for example to the next version). Otherwise browsers that visited before keep the old
stylesheet cached and show the new pages without their styles.

### Before pushing: `npm run ci:local`

Runs the CI test job's checks on your machine: the lockfile check (`npm ci --ignore-scripts` in a
temporary copy, so `node_modules` is left alone), the native ssh2 binding, the production audit,
both type-checks and the unit tests. Add `-- --e2e` for the browser/Electron suite, `-- --ts7` for a
TypeScript 7 type-check, or `-- --quick` to skip the unit tests.

### Toolchain notes

- **TypeScript 7**: `tsconfig.json` uses `module`/`moduleResolution` `node16`, which TypeScript 7
  requires (`node10` was removed). The emitted JavaScript is identical to the old settings, and CI
  type-checks with TypeScript 7 as well. The build stays on TypeScript 6 until ts-jest supports 7:
  TypeScript 7 has no JavaScript compiler API. `jest.config.js` gives ts-jest its own CommonJS
  settings.
- **ssh2-sftp-client** (used only by tests and `tools/`) stays on 12.x. Version 13 is ESM-only,
  and Jest 30 can load ES modules only on Node 24.9+, while CI also tests Node 22. Revisit once
  Node 22 is dropped.
- **tar** (dev only, in electron-builder): `npm audit` reports a high advisory that is fixed only in
  tar 8, which broke native builds before (see commit 068381e). Production dependencies audit clean.

## 🔧 Local Building (Advanced)

### Prerequisites

1. **GitHub Personal Access Token** (for automatic publishing)
   - Go to GitHub Settings → Developer settings → Personal access tokens → Tokens (classic)
   - Generate a new token with `repo` scope
   - Set environment variable: `export GH_TOKEN=your_github_token_here`

2. **Platform-specific dependencies**
   - **Linux:** Install Wine for cross-platform Windows builds
   - **Windows:** Native builds work out of the box
   - **macOS:** Additional setup may be required

### Fixing Wine Error on Linux

If you get "wine process failed ENOENT" when building Windows installers from Linux:

```bash
# Install Wine
sudo apt update
sudo apt install wine64 wine32

# Then try building again
npm run dist:win
```

### Building for Current Platform

```bash
# Build for your current platform
npm run dist
```

### Building for Specific Platforms

#### From Linux
```bash
# Install Wine first (required for Windows builds on Linux)
sudo apt update
sudo apt install wine64 wine32

# Build Linux installers (native)
npm run dist:linux

# Build Windows installer (requires Wine)
npm run dist:win
```

#### From Windows
```bash
# Build Windows installer (native)
npm run dist:win

# For Linux builds, use WSL or GitHub Actions
```

### Local Build with Manual Upload

```bash
# Build installers locally
npm run dist:win    # Windows MSI
npm run dist:linux  # Linux AppImage + DEB

# Then manually upload files from release/ directory to GitHub Releases
```

Built files will be in the `release/` directory.

### Automatic Release with GitHub Publishing (Local)

```bash
# Set your GitHub token
export GH_TOKEN=your_github_token_here

# Build and publish to GitHub Releases
npm run release
```

This will:
1. Build installers for the current platform
2. Create a new GitHub Release
3. Upload the installers as release assets
4. Tag the release with the version from package.json

## 📦 Manual Release Process

If you prefer manual control:

1. **Build installers** (using GitHub Actions or locally)
2. **Create GitHub Release:**
   - Go to https://github.com/slightlabs/slightsftp/releases
   - Click "Draft a new release"
   - Tag version: `v1.1.0` (match package.json version)
   - Release title: `SLightSFTP v1.1.0`
   - Describe changes in release notes
   - Attach built files
3. **Publish the release**

## 📂 Built Files

After building, you'll find these files in the `release/` directory:

### Windows
- `SLightSFTP-1.1.0-setup.msi` - Windows MSI installer

### Linux  
- `SLightSFTP-1.1.0.AppImage` - Universal Linux package
- `slightsftp_1.1.0_amd64.deb` - Debian/Ubuntu package

## 🏷️ Version Management

Update version in `package.json` before building:

```json
{
  "version": "1.1.0"
}
```

## 🌐 Website Integration

The website automatically links to GitHub Releases:
- Download buttons point to: https://github.com/slightlabs/slightsftp/releases
- Users can download the appropriate installer for their platform
- No manual website updates needed when publishing new releases

## ⚡ Quick Start (Recommended Workflow)

1. **Update version** in package.json
2. **Commit changes** and push to GitHub
3. **Create and push tag:**
   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```
4. **GitHub Actions builds** all installers automatically
5. **Release is created** with all installers attached
6. **Users download** from your website's download buttons

This approach requires no local build setup and works reliably for all platforms!