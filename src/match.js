// URL matching shared by waitForURL and request routing. A matcher is a glob string (** matches
// anything, * matches anything except "/"), a RegExp, or a function receiving a URL object.

function globToRegexSource(glob) {
  // Escape regex characters, then turn ** (any text) and * (text without "/") into regexes.
  // A placeholder stops the ** replacement from being rewritten by the * replacement.
  return String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
}

function matchUrl(matcher, href) {
  if (typeof matcher === 'function') return !!matcher(new URL(href));
  if (matcher instanceof RegExp) return matcher.test(href);
  return new RegExp(`^${globToRegexSource(matcher)}$`).test(href);
}

module.exports = { matchUrl, globToRegexSource };
