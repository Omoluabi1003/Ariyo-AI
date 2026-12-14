const { saveSubscription } = require('./store');
const { clientIp, rateLimited } = require('../_ssrf-guard');

const MAX_BODY_BYTES = 16 * 1024;

// Only the fields a Web Push subscription actually has are stored;
// arbitrary JSON from the caller is dropped, not persisted.
function validateSubscription(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { endpoint, expirationTime, keys } = value;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch (error) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (expirationTime !== null && expirationTime !== undefined && typeof expirationTime !== 'number') {
    return null;
  }
  if (!keys || typeof keys !== 'object') return null;
  const { p256dh, auth } = keys;
  const base64Url = /^[A-Za-z0-9_-]+={0,2}$/;
  if (typeof p256dh !== 'string' || p256dh.length > 256 || !base64Url.test(p256dh)) return null;
  if (typeof auth !== 'string' || auth.length > 128 || !base64Url.test(auth)) return null;
  return {
    endpoint,
    expirationTime: expirationTime ?? null,
    keys: { p256dh, auth },
  };
}

async function parseBody(req) {
  if (req.body) {
    // Platform-parsed body: enforce the same size cap on its JSON form.
    if (typeof req.body === 'object') {
      return JSON.stringify(req.body).length <= MAX_BODY_BYTES ? req.body : null;
    }
    return null;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Allow', 'POST');
    res.end('Method Not Allowed');
    return;
  }

  if (rateLimited(`push-subscribe:${clientIp(req)}`, 10, 10 * 60 * 1000)) {
    res.statusCode = 429;
    res.end('Too many requests.');
    return;
  }

  const subscription = validateSubscription(await parseBody(req));
  if (!subscription) {
    res.statusCode = 400;
    res.end('Invalid subscription payload.');
    return;
  }

  try {
    await saveSubscription(subscription);
    res.statusCode = 201;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
  } catch (error) {
    console.error('Failed to persist subscription', error);
    res.statusCode = 500;
    res.end('Failed to persist subscription.');
  }
};
