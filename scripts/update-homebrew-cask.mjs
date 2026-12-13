// Writes the Homebrew cask (install recipe) for a release, with the checksums of its Mac .dmg files.
//   node scripts/update-homebrew-cask.mjs <version> <arm64.dmg> <x64.dmg> <output Casks/imadia.rb>
// The release workflow runs it after each release and pushes the result to the tap repository
// (github.com/<owner>/homebrew-imadia), so `brew install --cask <owner>/imadia/imadia` gets the new version.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [version, armDmg, intelDmg, out] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version || '') || !armDmg || !intelDmg || !out) {
  console.error('Usage: node scripts/update-homebrew-cask.mjs <version> <arm64.dmg> <x64.dmg> <Casks/imadia.rb>');
  process.exit(1);
}
const repo = process.env.GITHUB_REPOSITORY || 'Shauden-356/Media-Render';
// The download website once its address is settled (SITE_URL), else the GitHub repository.
const homepage = process.env.SITE_URL || `https://github.com/${repo}`;
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const cask = `cask "imadia" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${sha256(armDmg)}",
         intel: "${sha256(intelDmg)}"

  url "https://github.com/${repo}/releases/download/v#{version}/Imadia-mac-#{arch}.dmg"
  name "Imadia"
  desc "Find and download the images, audio and video on web pages"
  homepage "${homepage}"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: :ventura

  app "Imadia.app"

  zap trash: [
    "~/Library/Application Support/Imadia",
    "~/Library/Application Support/Media Zipper",
    "~/Library/Logs/Imadia",
    "~/Library/Preferences/com.shauden356.mediazipper.plist",
    "~/Library/Saved Application State/com.shauden356.mediazipper.savedState",
  ]

  caveats <<~EOS
    Imadia is not signed with a paid Apple certificate, so the first time you open it macOS
    says "Imadia" Not Opened. Click Done, then open System Settings > Privacy & Security,
    scroll down to Security and click "Open Anyway" next to "Imadia" was blocked. You only
    need to do this once; Imadia updates itself after that.
  EOS
end
`;

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, cask);
console.log(`Wrote ${out} for Imadia ${version}`);
