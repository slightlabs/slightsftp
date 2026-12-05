# winget manifests

Manifests for submitting SLightSFTP to the Windows Package Manager
([microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs)).

In winget-pkgs, the files go under the case-sensitive path
`manifests/s/SLightLabs/SLightSFTP/<version>/`. For a new release, update
`PackageVersion`, `InstallerUrl`, `InstallerSha256` (the MSI's digest is listed in
the release's `SHA256SUMS`) and `ReleaseNotes`, or generate them with
`wingetcreate update SLightLabs.SLightSFTP --version <version> --urls <msi-url>`.
The first submission needs the Microsoft CLA signed on the pull request.
