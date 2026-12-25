// Only people signed in at with.buyanyinsurance.ae/tools get in. That dashboard passes on the token
// Cloudflare signed at sign-in, and it is checked here against Cloudflare's public keys. No shared secret.
import { createRemoteJWKSet, compactVerify } from 'jose';

// Edge runtime: this project is CommonJS and jose is an ES module, which only the bundled edge build accepts.
export const config = { matcher: '/(.*)', runtime: 'edge' };

const CLIENT_ID = '4b47d38957ceba202df6e497566d59028a9ecf0589e3e1037676c818d1ec6fa7';
const ISSUER = 'https://buyanyinsurance.cloudflareaccess.com/cdn-cgi/access/sso/oidc/' + CLIENT_ID;
const SESSION_SECONDS = 10 * 3600;
const keys = createRemoteJWKSet(new URL(ISSUER + '/jwks'));

// Called by the ads scripts, the daily cron and Microsoft's sign-in. The first two and the cron check their own secrets.
const OPEN = ['/api/bing-ingest', '/api/google-ingest', '/api/bing-auth'];

async function signedIn(token) {
  if (!token) return false;
  try {
    const { payload } = await compactVerify(token, keys, { algorithms: ['RS256'] });
    const c = JSON.parse(new TextDecoder().decode(payload));
    const age = Date.now() / 1000 - c.iat;
    return c.iss === ISSUER && [].concat(c.aud).includes(CLIENT_ID) && age > -60 && age < SESSION_SECONDS && !!c.email;
  } catch (e) {
    return false;
  }
}

export default async function middleware(request) {
  const url = new URL(request.url);
  if (OPEN.includes(url.pathname)) return;
  if (url.pathname === '/api/llm-visibility' && url.searchParams.get('run')) return;
  // TikTok's redirect back after approval; the handler only accepts a state the signed-in step created
  if (url.pathname === '/api/tiktok-auth' && url.searchParams.get('auth_code') && url.searchParams.get('state')) return;
  if (await signedIn(request.headers.get('x-tools-identity'))) return;
  if (url.pathname === '/') return Response.redirect('https://with.buyanyinsurance.ae/tools/marketing', 302);
  return new Response('Open this from with.buyanyinsurance.ae/tools', { status: 403, headers: { 'Cache-Control': 'no-store' } });
}
