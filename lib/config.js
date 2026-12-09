'use strict';

const os = require('node:os');
const path = require('node:path');

function list(value) {
  return (value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

// Reads TAILHERDR_* settings. Throws on anything that would leave the service
// open: it is better not to start than to start unprotected.
function loadConfig(env) {
  const cfg = {
    host: (env.TAILHERDR_HOST || '').toLowerCase(),
    logins: list(env.TAILHERDR_ALLOWED_LOGINS).map((s) => s.toLowerCase()),
    ips: list(env.TAILHERDR_ALLOWED_IPS),
    secret: env.TAILHERDR_PATH_SECRET || '',
    session: env.TAILHERDR_SESSION || '',
    herdr: env.TAILHERDR_HERDR_BIN || 'herdr',
    uploadDir: env.TAILHERDR_UPLOAD_DIR || path.join(os.homedir(), '.cache', 'tailherdr', 'uploads'),
    maxUploadBytes: (Number(env.TAILHERDR_MAX_UPLOAD_MB) || 25) * 1024 * 1024,
    uploadTtlMs: (Number(env.TAILHERDR_UPLOAD_TTL_DAYS) || 7) * 24 * 60 * 60 * 1000,
    maxClients: Number(env.TAILHERDR_MAX_CLIENTS) || 4,
  };

  const listen = env.TAILHERDR_LISTEN || '127.0.0.1:7433';
  if (listen.includes('/')) {
    cfg.listen = { path: listen };
  } else {
    const i = listen.lastIndexOf(':');
    const host = i === -1 ? '127.0.0.1' : listen.slice(0, i).replace(/^\[|\]$/g, '');
    const port = Number(i === -1 ? listen : listen.slice(i + 1));
    if (!LOOPBACK.has(host)) throw new Error(`TAILHERDR_LISTEN must be a loopback address or a unix socket path, got "${host}"`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TAILHERDR_LISTEN has an invalid port');
    cfg.listen = { host, port };
  }

  if (!cfg.host) throw new Error('TAILHERDR_HOST is required (the tailnet hostname the page is served on)');
  if (!cfg.logins.length) throw new Error('TAILHERDR_ALLOWED_LOGINS is required (comma-separated Tailscale logins)');
  if (cfg.secret && !/^[A-Za-z0-9_-]{16,}$/.test(cfg.secret)) {
    throw new Error('TAILHERDR_PATH_SECRET must be at least 16 characters of [A-Za-z0-9_-]');
  }
  if (!cfg.secret && !cfg.listen.path) {
    throw new Error('TAILHERDR_PATH_SECRET is required when listening on a TCP port');
  }
  if (cfg.session && !/^[A-Za-z0-9._-]+$/.test(cfg.session)) throw new Error('TAILHERDR_SESSION has invalid characters');

  return cfg;
}

module.exports = { loadConfig };
