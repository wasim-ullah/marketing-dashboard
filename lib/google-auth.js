/**
 * Google API access with a service account, no extra packages.
 *
 * Needs GOOGLE_SERVICE_ACCOUNT_JSON: the whole JSON key file of a service account that has
 *   - Search Console: added as a user (Restricted is enough) on sc-domain:buyanyinsurance.ae
 *   - GA4: Viewer on property 352139705
 * The key is signed into a short-lived access token (RS256 JWT, OAuth 2.0 JWT bearer grant).
 */
const crypto = require('crypto');

const tokenCache = {}; // scope -> { token, expires }

function serviceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    if (!sa.client_email || !sa.private_key) return null;
    sa.private_key = sa.private_key.replace(/\\n/g, '\n');
    return sa;
  } catch (e) {
    return null;
  }
}

const b64url = (input) => Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

async function accessToken(scope) {
  const cached = tokenCache[scope];
  if (cached && cached.expires > Date.now() + 60000) return cached.token;
  const sa = serviceAccount();
  if (!sa) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is missing or not valid JSON');

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(sa.private_key);
  const jwt = `${header}.${claims}.${b64url(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.status}`);
  }
  tokenCache[scope] = { token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

async function googleJson(url, scope, body) {
  const token = await accessToken(scope);
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && (data.error.message || data.error.status)) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

module.exports = { googleJson, serviceAccount };
