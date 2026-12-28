// Fails a release whose in-app update files would not work once uploaded to GitHub.
// Usage: node scripts/check-update-files.mjs <release dir> [tag]
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';

const [dir, tag] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const errors = [];
const expect = (ok, message) => ok || errors.push(message);

const info = load(readFileSync(path.join(dir, 'latest.yml'), 'utf8'));
expect(info.version === version, `latest.yml is for ${info.version}, package.json says ${version}`);
expect(info.files?.length === 1, 'latest.yml must list exactly the installer');
for (const { url, sha512, size } of info.files ?? []) {
  // GitHub renames assets with other characters (a space becomes a dot), so the app would get a 404.
  expect(/^[A-Za-z0-9._-]+\.exe$/.test(url), `GitHub would rename the asset "${url}"`);
  const file = path.join(dir, url);
  if (!existsSync(file)) {
    errors.push(`${url} is listed in latest.yml but was not built`);
    continue;
  }
  const data = readFileSync(file);
  expect(data.length === size, `${url}: size differs from latest.yml`);
  expect(createHash('sha512').update(data).digest('base64') === sha512, `${url}: sha512 differs from latest.yml`);
  expect(existsSync(`${file}.blockmap`), `${url}.blockmap is missing`);
}
const appUpdate = path.join(dir, 'win-unpacked/resources/app-update.yml');
expect(existsSync(appUpdate), 'app-update.yml is missing from the packaged app');

// Only a warning: the release itself is fine, but updating to or from it works less well.
if (tag && tag !== `v${version}`) console.log(`::warning::Tag ${tag} does not match version ${version}: in-app updates look for the tag v${version}.`);
for (const e of errors) console.log(`::error::${e}`);
if (errors.length) process.exit(1);
console.log(`Update files for ${version} are consistent.`);
