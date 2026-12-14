// Shared SSRF guard for the audio proxies.
//
// Threat model: the radio proxy intentionally accepts arbitrary public
// stream URLs (no hard allowlist, so any station keeps working), which
// makes it an open proxy by design. What it must never do is reach
// non-public addresses: loopback, private, link-local (incl. cloud
// metadata 169.254.169.254), CGNAT, reserved/documentation ranges, or
// IPv4-mapped IPv6 forms of any of those — including via redirects or
// DNS names that resolve to them.
//
// Known residual risk: DNS is checked, then fetch() re-resolves, so a
// fast-flux/rebinding name could theoretically swap answers between the
// check and the connect (TOCTOU). Closing that fully requires pinning
// the validated IP with Host/SNI override, which Node's fetch does not
// support cleanly. Every redirect hop is re-validated, which removes
// the practical redirect-to-internal attack.

const dns = require('node:dns').promises;
const net = require('node:net');

const DENY_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.home', '.corp'];

function isBlockedIpv4(parts) {
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24 IETF special
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay (deprecated)
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

// Expand an IPv6 literal to 8 16-bit groups, or null if unparseable.
function expandIpv6(ip) {
  let addr = ip.toLowerCase().split('%')[0]; // strip zone id
  const dotted = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[1].split('.').map(Number);
    if (p.some((n) => n > 255)) return null;
    const hex = ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
    addr = addr.slice(0, addr.length - dotted[1].length) + hex;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.some((g) => Number.isNaN(g) || g > 0xffff) ? null : groups;
}

function isBlockedIp(ip) {
  if (!ip) return true;
  const bare = String(ip).replace(/^\[|\]$/g, '');
  if (net.isIPv4(bare)) {
    return isBlockedIpv4(bare.split('.').map(Number));
  }
  if (net.isIPv6(bare)) {
    const g = expandIpv6(bare);
    if (!g) return true;
    if (g.every((x) => x === 0)) return true; // :: unspecified
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
    // IPv4-mapped ::ffff:a.b.c.d and NAT64 64:ff9b::a.b.c.d — judge the embedded IPv4.
    const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if (mapped || nat64) {
      return isBlockedIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
    if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo (embeds IPv4)
    if (g[0] === 0x2002) return true; // 6to4 (embeds IPv4)
    return false;
  }
  return true; // not an IP literal at all — caller should have resolved it
}

// Suffix allowlists. A host matches only on a dot boundary:
// "suno.ai" and "cdn1.suno.ai" match, "evilsuno.ai" does not.
const AUDIO_ALLOW_SUFFIXES = [
  'suno.ai', 'suno.com', 'raw.githubusercontent.com', 'githubusercontent.com',
  'github.io', 'cloudfront.net', 'anchor.fm', 'agidigbostream.com.ng',
  'asurahosting.com', 'instainternet.com', 'mixlr.com', 'fastcast4u.com',
  'wnyc.org', 'webgateready.com', 'alonhosting.com', 'infomaniak.ch',
  'radioca.st', 'servoserver.com.ng', 'radionigeria.gov.ng', 'ubc.go.ug',
  'listen2myradio.com', 'hearthis.at', 'rcast.net', 'gotright.net',
  'ifastekpanel.com', 'radiorelax.ua', 'ihrhls.com', 'bbcmedia.co.uk',
  'streaming.faajifmradio.com', 'myradiostream.com', 'musicradio.com',
  'tunein.cdnstream1.com', 'getaj.net', 'rte.ie', 'virginradio.co.uk',
  'talksport.com', 'galcom.org', 'streamguys1.com', 'streamtheworld.com',
  'radio.co', 'zeno.fm', 'akamaized.net', 'mystreaming.net', 'securenetsystems.net',
];
const RADIO_ALLOW_SUFFIXES = [
  ...AUDIO_ALLOW_SUFFIXES,
  'streamonkey.net', 'radio12345.com', 'capitalfm.co.ke', 'radio.co.za',
  'mediahubaustralia.com', 'radio.tunein.com',
];

function hostMatchesSuffixes(hostname, suffixes) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return suffixes.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

// Validate one URL (initial target or a redirect hop). Throws an Error
// with .statusCode set on rejection. `allowSuffixes` null = any public
// host; otherwise the host must also be on the allowlist.
async function assertPublicUrl(url, { allowSuffixes = null } = {}) {
  const reject = (message) => {
    const error = new Error(message);
    error.statusCode = 403;
    throw error;
  };
  if (!['http:', 'https:'].includes(url.protocol)) reject('Invalid protocol');
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || DENY_HOST_SUFFIXES.some((s) => hostname.endsWith(s))) {
    reject('Blocked host');
  }
  if (allowSuffixes && !hostMatchesSuffixes(hostname, allowSuffixes)) {
    reject('Host not allowed');
  }
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) reject('Blocked host');
    return;
  }
  let results;
  try {
    results = await dns.lookup(hostname, { all: true });
  } catch (error) {
    reject('Blocked host');
  }
  if (!results.length || results.some((r) => isBlockedIp(r.address))) {
    reject('Blocked host');
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// fetch() with manual redirect handling: EVERY hop is re-validated
// (protocol, allowlist, DNS/public-IP) before it is followed.
async function fetchGuarded(initialUrl, { method = 'GET', headers = {}, signal, allowSuffixes = null, maxRedirects = 5 } = {}) {
  let url = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertPublicUrl(url, { allowSuffixes });
    const response = await fetch(url.toString(), {
      method,
      headers,
      signal,
      redirect: 'manual',
    });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    if (response.body && typeof response.body.cancel === 'function') {
      response.body.cancel().catch(() => {});
    }
    url = new URL(location, url);
  }
  const error = new Error('Too many redirects');
  error.statusCode = 502;
  throw error;
}

// Best-effort in-memory rate limiter (per serverless instance).
const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    buckets.set(key, hits);
    return true;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) buckets.clear();
  return false;
}

function clientIp(req) {
  // Platform-set headers only; first x-forwarded-for entry is spoofable.
  const headers = req.headers || {};
  const value = headers['x-vercel-forwarded-for'] || headers['x-real-ip'] || '';
  return String(value).split(',')[0].trim().slice(0, 64) || 'unknown';
}

// Pipe an upstream body to res counting actual bytes (content-length
// can lie or be absent on live streams). Destroys both sides past the
// cap or after an idle stall.
function pipeWithCap(nodeStream, res, maxBytes, idleTimeoutMs = 60_000) {
  let sent = 0;
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      nodeStream.destroy(new Error('Upstream idle timeout'));
      res.destroy();
    }, idleTimeoutMs);
    if (idleTimer.unref) idleTimer.unref();
  };
  armIdle();
  nodeStream.on('data', (chunk) => {
    sent += chunk.length;
    armIdle();
    if (sent > maxBytes) {
      clearTimeout(idleTimer);
      nodeStream.destroy(new Error('Response too large'));
      res.destroy();
    }
  });
  nodeStream.on('end', () => clearTimeout(idleTimer));
  nodeStream.on('error', () => {
    clearTimeout(idleTimer);
    res.destroy();
  });
  nodeStream.pipe(res);
}

module.exports = {
  AUDIO_ALLOW_SUFFIXES,
  RADIO_ALLOW_SUFFIXES,
  assertPublicUrl,
  clientIp,
  fetchGuarded,
  hostMatchesSuffixes,
  isBlockedIp,
  pipeWithCap,
  rateLimited,
};
