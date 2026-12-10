#!/usr/bin/env node
/**
 * Regenerates every raster icon from public/logo.svg (the artwork, cropped to
 * a square around the terminal). Run it after changing the logo:
 *
 *   node scripts/release/generate-icons.mjs
 *
 * Two variants are written:
 *   - "any": the logo as drawn, transparent around it. Browser tabs, the in-app
 *     logo, notifications, the desktop window.
 *   - "maskable": a full-bleed dark tile with the logo inside the central safe
 *     zone. Android crops home-screen icons to a circle or squircle and iOS
 *     fills transparency with black, so those get this variant instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC = path.join(ROOT, 'public');
const logoSvg = fs.readFileSync(path.join(PUBLIC, 'logo.svg'), 'utf8');

// The maskable tile matches the terminal's own background, so the crop edge is invisible.
const MASKABLE_BACKGROUND = '#12161C';
// Android's safe zone is the central circle of 80% diameter; the tile's corners
// must fit inside it, so the logo is scaled to 62% of the edge.
const MASKABLE_LOGO_SCALE = 0.62;

const ANY_SIZES = {
  'favicon.png': 64,
  'logo-32.png': 32,
  'logo-64.png': 64,
  'logo-128.png': 128,
  'logo-256.png': 256,
  'logo-512.png': 512,
};
const PWA_SIZES = [72, 96, 128, 144, 152, 192, 384, 512];

function renderAny(size) {
  return sharp(Buffer.from(logoSvg), { density: Math.ceil((72 * size) / 784) * 2 })
    .resize(size, size)
    .png()
    .toBuffer();
}

async function renderMaskable(size) {
  const inner = Math.round(size * MASKABLE_LOGO_SCALE);
  const logo = await renderAny(inner);
  return sharp({ create: { width: size, height: size, channels: 4, background: MASKABLE_BACKGROUND } })
    .composite([{ input: logo, gravity: 'center' }])
    .png()
    .toBuffer();
}

for (const [file, size] of Object.entries(ANY_SIZES)) {
  fs.writeFileSync(path.join(PUBLIC, file), await renderAny(size));
}
for (const size of PWA_SIZES) {
  fs.writeFileSync(path.join(PUBLIC, 'icons', `icon-${size}x${size}.png`), await renderAny(size));
  fs.writeFileSync(path.join(PUBLIC, 'icons', `icon-maskable-${size}x${size}.png`), await renderMaskable(size));
}
// iOS home screen: no transparency, the system rounds the corners itself.
fs.writeFileSync(path.join(PUBLIC, 'icons', 'apple-touch-icon.png'), await renderMaskable(180));

console.log(`Wrote ${Object.keys(ANY_SIZES).length + PWA_SIZES.length * 2 + 1} icons from public/logo.svg`);
