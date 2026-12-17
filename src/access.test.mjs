/**
 * Tests for Cloudflare Access verification.
 *
 * These matter more than their size suggests: this module is the only thing
 * standing between the open internet and every client's contact details. Each
 * test below is a way a JWT check is commonly got wrong.
 *
 * A real RSA keypair is generated per run and a real JWT signed with it, so the
 * verification path under test is the production one, not a mock of it.
 *
 * Run: node --test src/access.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccess, requireAccess, resetKeyCache } from './access.js';

const TEAM = 'augustine.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']
);
const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const KID = 'test-key-1';

/** Serve the JWKS the way the Access certs endpoint would. */
function stubCerts(keys = [{ ...pubJwk, kid: KID, alg: 'RS256' }]) {
  // Cold every time. Without this a previous test's keys stay cached in module
  // scope and answer for this one, which makes the negative tests pass for the
  // wrong reason.
  resetKeyCache();
  globalThis.fetch = async (url) => {
    assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys }), { status: 200 });
  };
}

async function makeToken(over = {}, { sign = true, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT', ...header }));
  const p = b64url(JSON.stringify({
    iss: `https://${TEAM}`, aud: [AUD], email: 'raugustinemusic@gmail.com',
    iat: now, exp: now + 3600, ...over,
  }));
  const body = new TextEncoder().encode(`${h}.${p}`);
  const sig = sign
    ? b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, body)))
    : b64url(new Uint8Array(256));
  return `${h}.${p}.${sig}`;
}

const req = (token, viaCookie = false) => new Request('https://augustineevents.com/admin', {
  headers: token
    ? (viaCookie ? { cookie: `CF_Authorization=${token}` } : { 'Cf-Access-Jwt-Assertion': token })
    : {},
});

// --- the happy path --------------------------------------------------------

test('a properly signed token for this application is accepted', async () => {
  stubCerts();
  const v = await verifyAccess(req(await makeToken()), env);
  assert.equal(v.ok, true);
  assert.equal(v.email, 'raugustinemusic@gmail.com');
});

test('the CF_Authorization cookie works as well as the header', async () => {
  stubCerts();
  const v = await verifyAccess(req(await makeToken(), true), env);
  assert.equal(v.ok, true);
});

// --- misconfiguration must fail closed ------------------------------------

test('an unconfigured Worker denies everyone rather than letting everyone in', async () => {
  stubCerts();
  const token = await makeToken();
  for (const bad of [{}, { ACCESS_TEAM_DOMAIN: TEAM }, { ACCESS_AUD: AUD }]) {
    const v = await verifyAccess(req(token), bad);
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.match(v.reason, /not configured/);
  }
});

test('a certs outage with no cached keys denies rather than admits', async () => {
  resetKeyCache();
  globalThis.fetch = async () => { throw new Error('network down'); };
  const res = await requireAccess(req(await makeToken()), env);
  assert.ok(res, 'must return a denial response, not null');
  assert.equal(res.status, 403);
});

test('a certs outage with keys already cached keeps working', async () => {
  // The other half of the previous test, and the reason the cache exists. Once
  // this isolate has the keys, a blip at Cloudflare must not lock Becca out of
  // her own console in the middle of a Friday.
  stubCerts();
  assert.equal((await verifyAccess(req(await makeToken()), env)).ok, true);

  globalThis.fetch = async () => { throw new Error('network down'); };
  assert.equal((await verifyAccess(req(await makeToken()), env)).ok, true,
    'a warm cache should survive a certs outage');
});

// --- the classic JWT mistakes ---------------------------------------------

test('alg none is refused', async () => {
  stubCerts();
  const t = await makeToken({}, { header: { alg: 'none' } });
  assert.match((await verifyAccess(req(t), env)).reason, /algorithm/);
});

test('HS256 is refused, so the public key cannot be used as an HMAC secret', async () => {
  stubCerts();
  const t = await makeToken({}, { header: { alg: 'HS256' } });
  assert.match((await verifyAccess(req(t), env)).reason, /algorithm/);
});

test('a token signed by the wrong key is refused', async () => {
  stubCerts();
  assert.match((await verifyAccess(req(await makeToken({}, { sign: false })), env)).reason, /signature/);
});

test('an expired token is refused', async () => {
  stubCerts();
  const t = await makeToken({ exp: Math.floor(Date.now() / 1000) - 10 });
  assert.match((await verifyAccess(req(t), env)).reason, /expired/);
});

test('a token for a different Access application is refused', async () => {
  // The single most likely real mistake: a valid token from another app on the
  // same Cloudflare team, which is signed by the same keys and is not expired.
  stubCerts();
  const t = await makeToken({ aud: ['b'.repeat(64)] });
  assert.match((await verifyAccess(req(t), env)).reason, /audience/);
});

test('a token from a different team is refused', async () => {
  stubCerts();
  const t = await makeToken({ iss: 'https://someone-else.cloudflareaccess.com' });
  assert.match((await verifyAccess(req(t), env)).reason, /issuer/);
});

test('a token whose kid matches nothing in the JWKS is refused', async () => {
  stubCerts([{ ...pubJwk, kid: 'some-other-key', alg: 'RS256' }]);
  assert.match((await verifyAccess(req(await makeToken()), env)).reason, /signing key/);
});

test('no token, garbage token and empty token are all refused', async () => {
  stubCerts();
  for (const t of [null, 'garbage', 'a.b', 'a.b.c.d', '..']) {
    assert.equal((await verifyAccess(req(t), env)).ok, false, String(t));
  }
});

// --- the guard's response --------------------------------------------------

test('a denial is a plain 403 that explains nothing', async () => {
  stubCerts();
  const res = await requireAccess(req(await makeToken({ aud: ['nope'] })), env);
  assert.equal(res.status, 403);
  const body = await res.text();
  assert.doesNotMatch(body, /audience|token|jwt|aud/i, 'must not tell a prober why it failed');
});

test('an allowed caller gets null, meaning carry on', async () => {
  stubCerts();
  assert.equal(await requireAccess(req(await makeToken()), env), null);
});

test('ACCESS_AUD may list several applications, comma separated', async () => {
  stubCerts();
  const both = { ...env, ACCESS_AUD: `${'b'.repeat(64)}, ${AUD}` };
  assert.equal((await verifyAccess(req(await makeToken()), both)).ok, true);
  const other = { ...env, ACCESS_AUD: 'b'.repeat(64) };
  assert.equal((await verifyAccess(req(await makeToken()), other)).ok, false);
});
