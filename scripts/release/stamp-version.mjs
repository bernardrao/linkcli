#!/usr/bin/env node
/**
 * Sets the version in package.json (and package-lock.json) to the build time:
 *
 *   YY.MDD.HMM  ->  26.1209.815 = 2026-12-09 08:15, 26.1209.1730 = 17:30
 *
 * Year, month+day and hour+minute (24h, local time), with no leading zeros so
 * it stays valid semver and the Debian version keeps increasing. Every part is
 * compared numerically, so later builds always sort higher.
 *
 * Run it before building, so the client bundle and the server report the same
 * version. `npm run build` does it first (the prebuild script), and so does
 * everything that builds through it (package:deb, start, desktop:*).
 *
 * Optional argument: an ISO date-time to stamp instead of now (for tests).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The version for a moment in local time, e.g. 26.1209.815. */
export function versionForDate(date) {
  const year = date.getFullYear() % 100;
  const monthDay = (date.getMonth() + 1) * 100 + date.getDate();
  const hourMinute = date.getHours() * 100 + date.getMinutes();
  return `${year}.${monthDay}.${hourMinute}`;
}

function writeVersion(file, update) {
  const filePath = path.join(ROOT, file);
  if (!fs.existsSync(filePath)) return;
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  update(json);
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const date = process.argv[2] ? new Date(process.argv[2]) : new Date();
  if (Number.isNaN(date.getTime())) {
    console.error(`Not a date: ${process.argv[2]}`);
    process.exit(1);
  }
  const version = versionForDate(date);
  writeVersion('package.json', (json) => { json.version = version; });
  writeVersion('package-lock.json', (json) => {
    json.version = version;
    if (json.packages?.['']) json.packages[''].version = version;
  });
  console.log(version);
}
