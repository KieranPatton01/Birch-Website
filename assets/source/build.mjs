// Builds Birch's bundled cookie banner assets. Run from this folder:
//   npm ci && node build.mjs            (bundle + rules from the pinned npm package)
//   node build.mjs --update-easylist    (also refresh easylist_cookie.txt)
// Output: app/src/main/assets/cookie_banners/
import crypto from 'node:crypto';
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '../../app/src/main/assets/cookie_banners');
const pkgDir = path.join(here, 'node_modules/@duckduckgo/autoconsent');
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
fs.mkdirSync(out, { recursive: true });

const banner = `/*! Birch cookie banner script. Includes DuckDuckGo autoconsent ${pkg.version}
 * (https://github.com/duckduckgo/autoconsent). This Source Code Form is subject to the terms of the
 * Mozilla Public License, v. 2.0 (autoconsent_LICENSE.txt, https://mozilla.org/MPL/2.0/). Bundled and
 * minified by esbuild, which also leaves out calls to console and debugger, from the unchanged
 * @duckduckgo/autoconsent ${pkg.version} npm package (https://www.npmjs.com/package/@duckduckgo/autoconsent)
 * and birch-entry.mjs, which is beside this file in the app. That file and the build script are at
 * https://birchbrowser.com/assets/source/birch-entry.mjs and .../build.mjs */`;

await build({
    entryPoints: [path.join(here, 'birch-entry.mjs')],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    minify: true,
    legalComments: 'inline',
    // Belt and braces for Birch's no-logs rule (autoconsent's own logs are also switched off).
    drop: ['console', 'debugger'],
    banner: { js: banner },
    outfile: path.join(out, 'autoconsent_birch.js'),
});

fs.copyFileSync(path.join(pkgDir, 'rules/compact-rules.json'), path.join(out, 'autoconsent_rules.json'));
fs.copyFileSync(path.join(pkgDir, 'LICENSE'), path.join(out, 'autoconsent_LICENSE.txt'));
// The MPL asks that whoever gets the bundle can get its source: Birch's part of it goes along.
fs.copyFileSync(path.join(here, 'birch-entry.mjs'), path.join(out, 'birch-entry.mjs'));

if (process.argv.includes('--update-easylist')) {
    const res = await fetch('https://secure.fanboy.co.nz/fanboy-cookiemonster.txt');
    if (!res.ok) throw new Error(`EasyList Cookie List download failed: ${res.status}`);
    const text = await res.text();
    if (!text.startsWith('[Adblock Plus') || !text.includes('Easylist Cookie List')) {
        throw new Error('Unexpected EasyList Cookie List contents');
    }
    verifyAbpChecksum(text);
    const target = path.join(out, 'easylist_cookie.txt');
    const oldText = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    const oldLines = new Set(oldText.split(/\r?\n/));
    const newLines = new Set(text.split(/\r?\n/));
    const added = [...newLines].filter((l) => !oldLines.has(l)).length;
    const removed = [...oldLines].filter((l) => !newLines.has(l)).length;
    fs.writeFileSync(target, text);
    // No signature is published for this list, so show what changed for a human to review.
    console.log(`easylist_cookie.txt sha256 ${sha256(oldText)} -> ${sha256(text)}`);
    console.log(`easylist_cookie.txt lines: +${added} -${removed}. Review with: git diff -- ${path.relative(process.cwd(), target)}`);
}

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Checks an Adblock Plus "! Checksum:" line when the list has one. */
function verifyAbpChecksum(rawText) {
    // Line endings are normalised first: in a JS regex `.` does not match `\r`, so a CRLF list
    // would otherwise never match and the check would be skipped.
    const text = rawText.replace(/\r/g, '');
    const match = /^\s*!\s*checksum[\s\-:]+([\w+/=]+).*\n/im.exec(text);
    if (!match) {
        console.log('easylist_cookie.txt has no "! Checksum:" line; review the diff before committing.');
        return;
    }
    const body = text.replace(match[0], '').replace(/\n+/g, '\n');
    const expected = crypto.createHash('md5').update(body, 'utf8').digest('base64').replace(/=+$/, '');
    if (expected !== match[1].replace(/=+$/, '')) {
        throw new Error('EasyList Cookie List checksum mismatch');
    }
}

for (const f of fs.readdirSync(out)) {
    console.log(`${f}\t${fs.statSync(path.join(out, f)).size} bytes`);
}
