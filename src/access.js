/**
 * Cloudflare Access verification for the admin console.
 *
 * WHY THIS EXISTS RATHER THAN A PASSWORD
 *
 * The console lists every client's name, email, phone, venue and total. An
 * unguessable URL is not protection for that: it leaks through a shared screen,
 * a browser history, a support ticket, or a referrer header, and it never
 * expires. A password in the Worker would mean a secret in the repo or a hash
 * to manage, plus session cookies, plus a reset flow, all of which is code that
 * can be got wrong.
 *
 * Cloudflare Access is already available on this account, costs nothing at this
 * size, and is configuration rather than code: a policy on
 * augustineevents.com/admin* that allows Becca's and Justin's addresses and
 * emails them a one time PIN. No password exists to leak.
 *
 * WHY THE WORKER STILL CHECKS
 *
 * Access is enforced at the edge, in front of this Worker. Verifying the token
 * here anyway is defence in depth against the failure that actually happens in
 * practice: someone edits the Access application later, narrows its path, or
 * deletes it while debugging, and the console silently becomes public with no
 * error anywhere. With this check, that mistake locks everyone out instead,
 * which is the correct direction for a mistake to fail in.
 *
 * SETUP (once, in the Cloudflare dashboard, by an account admin)
 *
 *   Zero Trust > Access > Applications > Add, Self-hosted
 *     Domain:  augustineevents.com  Path: admin
 *     Policy:  Allow, Emails: raugustinemusic@gmail.com, justinben2335@gmail.com
 *   Then copy the Application Audience (AUD) tag and set both vars:
 *     npx wrangler secret put ACCESS_AUD
 *     ACCESS_TEAM_DOMAIN in wrangler.jsonc vars, e.g. "augustine.cloudflareaccess.com"
 *
 * Until those are set, requireAccess() denies everything. That is deliberate:
 * an admin console that defaults to open when misconfigured is worse than one
 * that defaults to broken.
 */

// JWKS is cached in module scope for the life of the isolate. Access rotates
// keys rarely, and a miss simply refetches.
let jwksCache = { keys: null, fetchedAt: 0, domain: null };
const JWKS_TTL_MS = 60 * 60 * 1000;

/**
 * Drops the cached signing keys.
 *
 * Exported for the tests, which would otherwise leak one test's keys into the
 * next and quietly pass. Also the thing to call if Access ever rotates a key
 * and an isolate needs to notice before the hour is up.
 */
export function resetKeyCache() {
  jwksCache = { keys: null, fetchedAt: 0, domain: null };
}

function b64urlToBytes(s) {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(segment) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(segment)));
}

async function loadKeys(teamDomain) {
  const fresh = jwksCache.keys
    && jwksCache.domain === teamDomain
    && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS;
  if (fresh) return jwksCache.keys;

  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  const body = await res.json();
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache = { keys, fetchedAt: Date.now(), domain: teamDomain };
  return keys;
}

/**
 * Verifies the Access JWT on a request.
 *
 * @returns {{ok: true, email: string}} or {{ok: false, reason: string}}
 */
export async function verifyAccess(request, env) {
  const teamDomain = env.ACCESS_TEAM_DOMAIN;
  // One tag per Access application, comma separated: the live site's /admin
  // app and the preview URLs app are separate applications with separate tags.
  const allowed = String(env.ACCESS_AUD || '').split(',').map((t) => t.trim()).filter(Boolean);
  if (!teamDomain || !allowed.length) return { ok: false, reason: 'Access is not configured' };

  // Access sets the header; the cookie is the fallback for a direct browser hit.
  const token = request.headers.get('Cf-Access-Jwt-Assertion')
    || (/(?:^|;\s*)CF_Authorization=([^;]+)/.exec(request.headers.get('cookie') || '') || [])[1];
  if (!token) return { ok: false, reason: 'No Access token' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'Malformed token' };

  let header, payload;
  try {
    header = decodeJson(parts[0]);
    payload = decodeJson(parts[1]);
  } catch {
    return { ok: false, reason: 'Unreadable token' };
  }

  // Only RS256. Refusing to read alg from the token and act on it is what stops
  // the classic "alg: none" and algorithm confusion attacks.
  if (header.alg !== 'RS256') return { ok: false, reason: 'Unexpected algorithm' };

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) return { ok: false, reason: 'Token expired' };
  // 60 seconds of slack for clock skew between the edge and this isolate.
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return { ok: false, reason: 'Token not yet valid' };
  if (payload.iss !== `https://${teamDomain}`) return { ok: false, reason: 'Wrong issuer' };

  // aud is an array. The application's own tag has to be in it, or this is a
  // valid token for a DIFFERENT application on the same team.
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.some((a) => allowed.includes(a))) return { ok: false, reason: 'Wrong audience' };

  const keys = await loadKeys(teamDomain);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return { ok: false, reason: 'Unknown signing key' };

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) return { ok: false, reason: 'Bad signature' };

  return { ok: true, email: payload.email || payload.common_name || 'unknown' };
}

/**
 * Guard for every admin route. Returns null when the caller is allowed, or the
 * Response to send back when they are not.
 *
 * Denials are a plain 403 with no detail. The reason is logged, not served:
 * anyone who can reach this either belongs here and should see a clean page, or
 * does not and should learn nothing.
 */
export async function requireAccess(request, env) {
  let verdict;
  try {
    verdict = await verifyAccess(request, env);
  } catch (err) {
    console.error('access check failed:', err && err.message);
    verdict = { ok: false, reason: 'verification error' };
  }

  if (verdict.ok) return null;

  console.warn('admin denied:', verdict.reason);
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>Not available</title>' +
    '<body style="font-family:system-ui;padding:40px;max-width:32em;margin:0 auto">' +
    '<h1 style="font-weight:400">Not available</h1>' +
    '<p>This page is for the owners of Augustine Music and Events. ' +
    'If that is you, sign in through the link Cloudflare Access emails you.</p>',
    { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}
