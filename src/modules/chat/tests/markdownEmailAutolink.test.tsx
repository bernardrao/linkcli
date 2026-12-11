import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { test } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/**
 * remark-gfm's e-mail autolinks used a regex lookbehind, which Safari < 16.4
 * (iOS 15) cannot parse: rendering any message threw. The build drops that
 * lookbehind (scripts/vite/legacy-safari-regex.js, also applied to this test
 * run) and relies on the library's own previous-character check instead.
 * Expected links are what the unpatched library produced for each input.
 */
const UNPATCHED_LINKS: Array<[string, string[]]> = [
  ['mail a.b+c@example.com now', ['mailto:a.b+c@example.com']],
  ['x@example.org', ['mailto:x@example.org']],
  ['(x@example.org)', ['mailto:x@example.org']],
  ['say:x@example.org', ['mailto:x@example.org']],
  ['path/x@example.org', []],
  ['中文x@example.org', ['mailto:x@example.org']],
  ['x@example.org_', []],
  ['a-b.c@x.io.', ['mailto:a-b.c@x.io']],
  ['foo.bar@baz.com', ['mailto:foo.bar@baz.com']],
  ['é@x.com', []],
  ['ab+@x.com y', ['mailto:ab+@x.com']],
  ['1a@b.co', ['mailto:1a@b.co']],
];

type MdNode = { type: string; url?: string; children?: MdNode[] };

const linksIn = (markdown: string): string[] => {
  const processor = unified().use(remarkParse).use(remarkGfm);
  const tree = processor.runSync(processor.parse(markdown)) as MdNode;
  const urls: string[] = [];
  const walk = (node: MdNode) => {
    if (node.type === 'link' && node.url) urls.push(node.url);
    node.children?.forEach(walk);
  };
  walk(tree);
  return urls;
};

test('e-mail autolinks match the unpatched library', () => {
  for (const [markdown, expected] of UNPATCHED_LINKS) {
    assert.deepEqual(linksIn(markdown), expected, markdown);
  }
});

// The Vite plugin lives with the build scripts, outside src/ (and the @/ alias).
const loadPlugin = async () => {
  const pluginPath = path.resolve(process.cwd(), 'scripts/vite/legacy-safari-regex.js');
  const plugin = await import(/* @vite-ignore */ pathToFileURL(pluginPath).href);
  return plugin.legacySafariRegex() as { transform(code: string, id: string): { code: string } | null };
};

test('the build removes the lookbehind from the e-mail autolink module', async () => {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('mdast-util-gfm-autolink-literal');
  const modulePath = path.join(path.dirname(entry), 'lib', 'index.js');
  const original = fs.readFileSync(modulePath, 'utf8');
  assert.match(original, /\(\?<=/, 'the unpatched module has the lookbehind (else this patch is obsolete)');

  const result = (await loadPlugin()).transform(original, modulePath);
  assert.ok(result, 'the plugin rewrote the module');
  assert.doesNotMatch(result.code, /\(\?<[=!]/);
});
