/**
 * One-time helper to connect TikTok Ads (Marketing API).
 * Open it from the dashboard (with.buyanyinsurance.ae/tools/marketing/api/tiktok-auth) while signed in.
 * It sends you to TikTok to approve access to the ad account; TikTok sends you back here and
 * the access token is saved in the project's Blob store (never shown on screen).
 *
 * Needs TIKTOK_APP_ID and TIKTOK_APP_SECRET in Vercel (from the TikTok for Business developer app),
 * and the app's redirect URL set to https://marketing-dashboard-phi-seven.vercel.app/api/tiktok-auth
 */
const crypto = require('crypto');
const { ingestSecret } = require('../lib/ads-store');
const { writeJson } = require('../lib/json-store');

const REDIRECT_URI = 'https://marketing-dashboard-phi-seven.vercel.app/api/tiktok-auth';
const STATE_MAX_AGE_MS = 15 * 60 * 1000;

function sign(ts) {
  return crypto.createHmac('sha256', `tiktok-auth:${ingestSecret()}`).update(String(ts)).digest('hex').slice(0, 32);
}

function stateOk(state) {
  const [ts, sig] = String(state || '').split('.');
  if (!ts || !sig || Date.now() - Number(ts) > STATE_MAX_AGE_MS) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(ts));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async function handler(req, res) {
  const { TIKTOK_APP_ID, TIKTOK_APP_SECRET } = process.env;
  const wanted = process.env.TIKTOK_ADVERTISER_ID || '7580319212640878609';
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const page = (title, body) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font-family:'Reddit Sans',-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#000065;line-height:1.5}
code{background:#eef2ff;padding:2px 5px;border-radius:3px}.err{background:#fde8e8;color:#8a1c1c;padding:12px;border-radius:6px}.ok{background:#e6f6ef;color:#0a5c3c;padding:12px;border-radius:6px}a{color:#2d6bff}</style></head><body><h1>${title}</h1>${body}</body></html>`);
  };

  if (!TIKTOK_APP_ID || !TIKTOK_APP_SECRET || !ingestSecret()) {
    return page('Connect TikTok Ads', `<p class="err">Set <code>TIKTOK_APP_ID</code> and <code>TIKTOK_APP_SECRET</code> in Vercel (marketing-dashboard → Settings → Environment Variables), redeploy, then open this page again.</p>
<p>Redirect URL to put in the TikTok developer app:<br><code>${esc(REDIRECT_URI)}</code></p>`);
  }

  const { auth_code: authCode, code, state } = req.query || {};
  const grant = authCode || code;

  // Step 1: send the signed-in user to TikTok to approve access
  if (!grant) {
    const ts = Date.now();
    const url = 'https://business-api.tiktok.com/portal/auth?' + new URLSearchParams({
      app_id: TIKTOK_APP_ID,
      state: `${ts}.${sign(ts)}`,
      redirect_uri: REDIRECT_URI,
    });
    res.statusCode = 302;
    res.setHeader('Location', url);
    return res.end();
  }

  // Step 2: TikTok sent the user back. Only accept a sign-in this dashboard started.
  if (!stateOk(state)) {
    return page('Link expired', `<p class="err">This approval link wasn't started from the dashboard or is older than 15 minutes.</p><p>Open <code>with.buyanyinsurance.ae/tools/marketing/api/tiktok-auth</code> again.</p>`);
  }

  try {
    const r = await fetch('https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: TIKTOK_APP_ID, secret: TIKTOK_APP_SECRET, auth_code: grant }),
    });
    const body = await r.json().catch(() => ({}));
    const data = body.data || {};
    if (body.code !== 0 || !data.access_token) {
      return page('Could not connect TikTok', `<p class="err">${esc(body.message || `HTTP ${r.status}`)}</p><p><a href="https://with.buyanyinsurance.ae/tools/marketing/api/tiktok-auth">Try again</a></p>`);
    }
    const ids = (data.advertiser_ids || []).map(String);
    await writeJson('tiktok-token', { access_token: data.access_token, advertiser_ids: ids, connectedAt: new Date().toISOString() });
    const has = ids.includes(String(wanted));
    return page('TikTok Ads connected', `<p class="ok">Connected. TikTok spend now loads in the dashboard automatically.</p>
${has ? '' : `<p class="err">The approved accounts (${esc(ids.join(', ') || 'none')}) don't include ad account ${esc(wanted)}. Approve again and tick that ad account.</p>`}
<p><a href="https://with.buyanyinsurance.ae/tools/marketing">Back to the dashboard</a></p>`);
  } catch (error) {
    console.error('[TikTok auth] error:', error.message);
    return page('Could not connect TikTok', `<p class="err">${esc(error.message)}</p>`);
  }
};
