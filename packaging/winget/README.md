# winget manifests

Manifests for submitting SLightSFTP to the Windows Package Manager
([microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs)).

In winget-pkgs, the files go under the case-sensitive path
`manifests/s/SLightLabs/SLightSFTP/<version>/`. Once the package is
listed, a new version can also be submitted with
`wingetcreate update SLightLabs.SLightSFTP --version <version> --urls <msi-url>`.
The first submission needs the Microsoft CLA signed on the pull request.

`tools/package-manifests.js <version> SHA256SUMS <dir>` writes these files for any release
(the release workflow attaches them as `package-manifests.zip`).

Once the package is in winget, releases are submitted automatically by the `winget` job
in `.github/workflows/release.yml` (it needs the `WINGET_TOKEN` secret; see
`docs/RELEASE.md`).
