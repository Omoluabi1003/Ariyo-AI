const { Readable } = require('node:stream');
const { AUDIO_ALLOW_SUFFIXES, clientIp, fetchGuarded, pipeWithCap, rateLimited } = require('./_ssrf-guard');

// Host allowlist (dot-boundary suffix match) plus, on every hop
// (initial URL + each redirect), protocol and public-IP validation —
// see ./_ssrf-guard.js. Previously the allowlist regexes had no dot
// boundary (evilsuno.ai matched), there was no protocol check, and
// redirects were followed unchecked to any host.
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_CONTENT_LENGTH = 10 * 1024 * 1024; // finite files (songs)
const MAX_STREAM_BYTES = 256 * 1024 * 1024; // live streams: ~4.4h at 128kbps

module.exports = async (req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.end('Method Not Allowed');
    return;
  }

  if (rateLimited(`proxy-audio:${clientIp(req)}`, 300, 10 * 60 * 1000)) {
    res.statusCode = 429;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Too many requests' }));
    return;
  }

  const target = req.query?.url;
  if (!target) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Missing url' }));
    return;
  }

  let url;
  try {
    url = new URL(String(target));
  } catch (error) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Invalid url' }));
    return;
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Invalid protocol' }));
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const headers = {};

  if (req.headers?.range) {
    headers.Range = req.headers.range;
  }

  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';

  try {
    let upstream = await fetchGuarded(url, {
      method,
      headers,
      signal: controller.signal,
      allowSuffixes: AUDIO_ALLOW_SUFFIXES,
    });

    if (!upstream.ok && method === 'HEAD') {
      upstream = await fetchGuarded(url, { headers, signal: controller.signal, allowSuffixes: AUDIO_ALLOW_SUFFIXES });
    }

    if (!upstream.ok && upstream.status !== 206) {
      res.statusCode = upstream.status || 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Upstream error' }));
      return;
    }

    const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
    const contentRange = upstream.headers.get('content-range');
    const contentLength = upstream.headers.get('content-length');
    const isLiveStream = !contentLength && !contentRange;

    if (contentLength && Number(contentLength) > MAX_CONTENT_LENGTH && !contentRange && req.method !== 'HEAD') {
      res.statusCode = 413;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Response too large' }));
      return;
    }

    res.statusCode = upstream.status;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', isLiveStream ? 'no-store' : 'public, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    // Upstream URL is no longer echoed: resolved URLs can carry signed
    // stream tokens that should not be reflected to any caller.
    res.setHeader('X-Proxy-Status', String(upstream.status));
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (contentLength) res.setHeader('Content-Length', contentLength);

    if (req.method === 'HEAD') {
      res.end();
    } else if (upstream.body && typeof upstream.body.getReader === 'function') {
      const nodeStream = Readable.fromWeb(upstream.body);
      pipeWithCap(nodeStream, res, isLiveStream ? MAX_STREAM_BYTES : MAX_CONTENT_LENGTH);
    } else {
      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (buffer.length > MAX_CONTENT_LENGTH) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Response too large' }));
        return;
      }
      res.end(buffer);
    }
  } catch (error) {
    if (error.statusCode === 403) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Blocked host' }));
    } else if (error.name === 'AbortError') {
      res.statusCode = 504;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Proxy timeout' }));
    } else {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Proxy failure' }));
    }
  } finally {
    clearTimeout(timer);
  }
};
