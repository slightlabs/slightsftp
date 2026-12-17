/**
 * Adds a "Privacy" page to the Windows installer, after the welcome page: what
 * SLightSFTP sends over the network by itself, and how to turn it off. SignPath
 * Foundation requires showing this during installation (docs/code-signing.html).
 *
 * electron-builder runs this on the generated WiX project ("msiProjectCreated" in
 * package.json). Silent installs (msiexec /quiet, winget) show no pages at all.
 */
'use strict';
const fs = require('fs');

const NOTICE = [
  'SLightSFTP has no telemetry or advertising. Your users, files and logs stay on your server.',
  'When an administrator uses the dashboard, SLightSFTP asks GitHub for the latest version number, at most every six hours in '
    + "normal use. GitHub sees this computer's IP address and SLightSFTP's version.",
  'To turn this off, set the system environment variable SLIGHTSFTP_NO_UPDATE_CHECK to 1 before you start SLightSFTP.',
  'SLightSFTP connects to other systems only when you set that up, for example cloud storage or email.',
  'Privacy details: https://slightsftp.download/code-signing.html#privacy',
];

const text = (id, y, height, value, extra = '') =>
  `<Control Id="${id}" Type="Text" X="25" Y="${y}" Width="320" Height="${height}" NoPrefix="yes" ${extra}Text="${value}"/>`;

const DIALOG = `
      <UI>
        <Dialog Id="PrivacyDlg" Width="370" Height="270" Title="!(loc.InstallDirDlg_Title)">
          <Control Id="Next" Type="PushButton" X="236" Y="243" Width="56" Height="17" Default="yes" Text="!(loc.WixUINext)">
            <Publish Event="NewDialog" Value="InstallScopeDlg">1</Publish>
          </Control>
          <Control Id="Back" Type="PushButton" X="180" Y="243" Width="56" Height="17" Text="!(loc.WixUIBack)">
            <Publish Event="NewDialog" Value="WelcomeDlg">1</Publish>
          </Control>
          <Control Id="Cancel" Type="PushButton" X="304" Y="243" Width="56" Height="17" Cancel="yes" Text="!(loc.WixUICancel)">
            <Publish Event="SpawnDialog" Value="CancelDlg">1</Publish>
          </Control>
          <Control Id="BannerBitmap" Type="Bitmap" X="0" Y="0" Width="370" Height="44" TabSkip="no" Text="!(loc.InstallDirDlgBannerBitmap)"/>
          ${text('Title', 6, 15, '{\\WixUI_Font_Title}Privacy', 'Transparent="yes" ')}
          ${text('Description', 23, 15, 'What SLightSFTP sends over the network', 'Transparent="yes" ')}
          <Control Id="BannerLine" Type="Line" X="0" Y="44" Width="370" Height="0"/>
          ${text('Telemetry', 56, 28, NOTICE[0])}
          ${text('UpdateCheck', 88, 42, NOTICE[1])}
          ${text('TurnOff', 134, 28, NOTICE[2])}
          ${text('Other', 166, 28, NOTICE[3])}
          ${text('Link', 200, 15, NOTICE[4])}
          <Control Id="BottomLine" Type="Line" X="0" Y="234" Width="370" Height="0"/>
        </Dialog>
      </UI>
`;

/** The WiX project with the page between the welcome and install scope pages. */
function addPrivacyPage(wxs) {
  const replaceOnce = (source, from, to) => {
    // fail the build rather than ship an installer without the notice
    if (source.split(from).length !== 2) throw new Error(`msi-privacy: expected exactly one ${from} in the WiX project; did electron-builder change its template?`);
    return source.replace(from, () => to);
  };
  const go = (dialog, control, value) => `<Publish Dialog="${dialog}" Control="${control}" Event="NewDialog" Value="${value}"`;
  let out = replaceOnce(wxs, go('WelcomeDlg', 'Next', 'InstallScopeDlg'), go('WelcomeDlg', 'Next', 'PrivacyDlg'));
  out = replaceOnce(out, go('InstallScopeDlg', 'Back', 'WelcomeDlg'), go('InstallScopeDlg', 'Back', 'PrivacyDlg'));
  const ui = '<UIRef Id="WixUI_InstallDir"/>';
  return replaceOnce(out, ui, ui + DIALOG);
}

module.exports = {
  addPrivacyPage,
  msiProjectCreated: file => fs.writeFileSync(file, addPrivacyPage(fs.readFileSync(file, 'utf8'))),
};
