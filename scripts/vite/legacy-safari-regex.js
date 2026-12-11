/**
 * Keeps regular-expression lookbehind, `(?<=…)` and `(?<!…)`, out of the
 * client bundle. Safari before 16.4 (iOS 16.3 and older) cannot parse it and
 * throws "Invalid regular expression: invalid group specifier name" the moment
 * such a regex runs, which takes down whatever is rendering, e.g. every chat
 * message through react-markdown.
 *
 * - transform: mdast-util-gfm-autolink-literal (via remark-gfm) finds e-mail
 *   addresses with a lookbehind for "start, whitespace, punctuation or
 *   symbol". Its handler checks that same previous character itself
 *   (`previous(match, true)`), so the lookbehind is dropped here.
 * - generateBundle: fails the build if any lookbehind is left in the output,
 *   so a dependency upgrade that adds one is noticed instead of shipped.
 */

const AUTOLINK_MODULE = /[\\/]mdast-util-gfm-autolink-literal[\\/]lib[\\/]index\.js$/;
const AUTOLINK_LOOKBEHIND = '(?<=^|\\s|\\p{P}|\\p{S})';
const LOOKBEHIND = /\(\?<[=!]/g;
/**
 * Lookbehinds that are only used after a feature test, so old Safari never
 * builds them. marked (inside mermaid) probes `new RegExp("(?<=1)(?<!1)")` in
 * a try/catch and picks `"(?<!`)()"` only when the probe passed.
 */
const GUARDED = [/new RegExp\("\(\?<=1\)\(\?<!1\)"\)/, /\?"\(\?<!`\)\(\)":/];

/** Vite plugin; see the file comment. Used by vite.config.js. */
export function legacySafariRegex() {
  return {
    name: 'linkcli:legacy-safari-regex',
    enforce: 'pre',
    transform(code, id) {
      if (!AUTOLINK_MODULE.test(id.split('?')[0]) || !code.includes(AUTOLINK_LOOKBEHIND)) {
        return null;
      }
      return { code: code.split(AUTOLINK_LOOKBEHIND).join(''), map: null };
    },
    generateBundle(_options, bundle) {
      const found = [];
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk') continue;
        for (const match of file.code.matchAll(LOOKBEHIND)) {
          const around = file.code.slice(Math.max(0, match.index - 60), match.index + 60);
          if (GUARDED.some((pattern) => pattern.test(around))) continue;
          found.push(`${file.fileName}: …${around}…`);
        }
      }
      if (found.length > 0) {
        this.error(
          'Regex lookbehind in the client bundle breaks Safari < 16.4 '
          + '(scripts/vite/legacy-safari-regex.js):\n' + found.join('\n'),
        );
      }
    },
  };
}
