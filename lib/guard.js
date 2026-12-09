'use strict';

// Request gatekeeping. tailherdr hands out a shell, so every request has to
// prove it came through `tailscale serve` from an allowed person and device.
//
// What each check is for:
//   path secret  - tailscaled prepends it when proxying; a local process that
//                  connects straight to the loopback port doesn't know it.
//   Host         - blocks DNS rebinding.
//   login        - identity header set by tailscale serve (absent for Funnel
//                  traffic and for tagged devices, so those fail closed).
//   ip           - optional device allowlist; the login header is per person,
//                  not per device.
//   Origin       - stops other websites open in an allowed browser from
//                  driving the API or opening the terminal WebSocket.

const crypto = require('node:crypto');

function header(req, name) {
  const v = req.headers[name];
  return typeof v === 'string' ? v : '';
}

function secretMatches(candidate, secret) {
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function deny(status, why) {
  return { ok: false, status, why };
}

function createGuard(cfg) {
  const origin = 'https://' + cfg.host;

  // Authenticates the request and strips the path secret.
  function check(req) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return deny(400, 'bad url');
    }

    let pathname = url.pathname;
    if (cfg.secret) {
      const m = /^\/([^/]+)(\/.*)?$/.exec(pathname);
      if (!m || !secretMatches(m[1], cfg.secret)) return deny(404, 'path secret');
      pathname = m[2] || '/';
    }

    if (header(req, 'host').toLowerCase() !== cfg.host) return deny(403, 'host');

    const login = header(req, 'tailscale-user-login').toLowerCase();
    if (!login || !cfg.logins.includes(login)) return deny(403, 'login');

    if (cfg.ips.length) {
      // The proxy appends the address it saw, so only the last entry is trusted.
      const ip = header(req, 'x-forwarded-for').split(',').pop().trim();
      if (!cfg.ips.includes(ip)) return deny(403, 'ip');
    }

    return { ok: true, pathname, query: url.searchParams };
  }

  // Browsers send Origin on every WebSocket handshake and on POST. Same-origin
  // GET fetches omit it, so fall back to Sec-Fetch-Site there.
  function sameOrigin(req) {
    if (req.headers.origin !== undefined) return req.headers.origin === origin;
    return req.headers['sec-fetch-site'] === 'same-origin';
  }

  return { check, sameOrigin, origin };
}

module.exports = { createGuard };
