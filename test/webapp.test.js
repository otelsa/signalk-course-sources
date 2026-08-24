'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8')
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8')

// The webapp is opened directly (desktop shortcut), bypassing the Signal K
// admin UI entirely, so "not logged in" used to be a dead end -- the banner
// said so but gave no way to actually log in without separately navigating
// to the admin UI by hand. The fix is a login link inside that same banner;
// this only checks the static markup and deliberately does not touch
// app.js's authRequired detection/polling, which is unchanged.
function authBannerHtml () {
  const match = indexHtml.match(/<div class="auth-banner[^"]*" id="authBanner"[\s\S]*?<\/div>/)
  assert.ok(match, 'expected an #authBanner div in index.html')
  return match[0]
}

test('the auth banner contains a login link', () => {
  assert.match(authBannerHtml(), /<a\b[^>]*id="authLoginLink"[^>]*>/)
})

test('the login link points at the Signal K admin UI login route, as a path relative to this webapp\'s own origin', () => {
  const anchor = authBannerHtml().match(/<a\b[^>]*id="authLoginLink"[^>]*>/)[0]
  // A relative path (not e.g. a hardcoded "http://noomi-lookout:3000/...")
  // so it still works when this webapp is reached via a different
  // hostname/IP than the one it happens to be tested against.
  assert.match(anchor, /href="\/admin\/#\/login"/)
})

test('the login link opens in a separate tab without handing the admin UI a window.opener back-reference', () => {
  const anchor = authBannerHtml().match(/<a\b[^>]*id="authLoginLink"[^>]*>/)[0]
  assert.match(anchor, /target="_blank"/)
  assert.match(anchor, /rel="noopener"/)
})

test('the login link is nested inside the existing #authBanner element, not a separate always-visible element', () => {
  // app.js only ever toggles the "hidden" class on the whole #authBanner
  // element (see the next test) and never rewrites its innerHTML, so
  // nesting the link inside it is what makes "only show it while logged
  // out" work with no JS changes at all.
  const banner = authBannerHtml()
  assert.match(banner, /class="auth-banner hidden" id="authBanner"/)
  assert.match(banner, /id="authLoginLink"/)
})

test('app.js needed no changes for this -- it still only toggles the banner\'s hidden class, it does not know the login link exists', () => {
  assert.doesNotMatch(appJs, /authLoginLink/)
  assert.match(appJs, /els\.authBanner\.classList\.toggle\('hidden', !state\.authRequired\)/)
})
