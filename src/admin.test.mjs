/**
 * End to end tests for the admin console and the client's document pages.
 *
 * These drive the Worker the way a browser does: real Requests to the real
 * fetch handler, real form posts, a real signed Access token, and every
 * migration loaded into in-memory SQLite behind a D1 shim. The point is to
 * know the whole path works, inquiry to signed agreement to paid invoice,
 * before it is deployed rather than after Becca finds out.
 *
 * Run (Node 22): node --experimental-sqlite --test src/admin.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, d1 } from './testdb.mjs';
import worker from './index.js';
import { resetKeyCache } from './access.js';
import { POLICY } from './policy.js';

const db = freshDb();

// --- a real Access token ---------------------------------------------------
const TEAM = 'augustine.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
resetKeyCache();
// The only network call the console makes is fetching Access's signing keys.
globalThis.fetch = async () =>
  new Response(JSON.stringify({ keys: [{ ...pubJwk, kid: 'k1', alg: 'RS256' }] }), { status: 200 });

const now = Math.floor(Date.now() / 1000);
const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
const pl = b64url(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], email: 'raugustinemusic@gmail.com', iat: now, exp: now + 3600 }));
const sig = b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey,
  new TextEncoder().encode(`${h}.${pl}`))));
const TOKEN = `${h}.${pl}.${sig}`;

const sent = [];
const env = {
  augustine_inquiries: d1(db),
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  EMAIL: { send: async (m) => { sent.push(m); } },
};

const BASE = 'https://augustineevents.com';
const call = (req) => worker.fetch(req, env, {});
const get = (path, auth = true) => call(new Request(BASE + path, { headers: auth ? { 'Cf-Access-Jwt-Assertion': TOKEN } : {} }));
const post = (path, fields, { auth = true, origin = BASE } = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    for (const one of [].concat(v)) body.append(k, one);
  }
  return call(new Request(BASE + path, {
    method: 'POST',
    headers: {
      ...(auth ? { 'Cf-Access-Jwt-Assertion': TOKEN } : {}),
      origin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  }));
};
const inquire = (payload) => call(new Request(BASE + '/api/inquiries', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.${Math.floor(Math.random() * 250)}` },
  body: JSON.stringify(payload),
}));

const one = (sql, ...a) => { const r = db.prepare(sql).get(...a); return r && { ...r }; };
const all = (sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }));
const location = (res) => res.headers.get('location') || '';

// ---------------------------------------------------------------------------

// The owners have agreed the terms, so the gate is open in production. These tests
// close it first to prove it still refuses, then open it again further down.
POLICY.confirmed = false;

test('without Access nothing under /admin is served', async () => {
  const res = await get('/admin', false);
  assert.equal(res.status, 403);
  const p = await post('/admin/bookings/new', {}, { auth: false });
  assert.equal(p.status, 403);
});

test('a website inquiry is drafted into a booking with quote, agreement and invoices', async () => {
  const res = await inquire({
    first_name: 'Hannah', last_name: 'Reed', email: 'hannah@example.com',
    event_date: '2027-06-12', venue_address: '1 Example Road, Nashville TN',
    package_type: 'Event Music + Event Rentals', music_package: 'Silver, Duo', music_price: 1100,
    rental_delivery: 'Pickup', message: 'TEST - ignore',
    cart: [{ slug: 'brass-candlestick', qty: 50 }, { slug: 'brass-candelabra-3arm', qty: 8 }],
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  const b = one("SELECT * FROM bookings WHERE client_email = 'hannah@example.com'");
  assert.ok(b, 'a booking was drafted');
  assert.equal(b.status, 'new');
  assert.equal(b.source, 'website');
  assert.equal(b.music_price, 110000);
  assert.deepEqual(JSON.parse(b.cart), [{ slug: 'brass-candlestick', qty: 50 }, { slug: 'brass-candelabra-3arm', qty: 8 }]);
  assert.equal(b.rental_start, '2027-06-11T10:00:00.000Z', 'the default 48 hour window');

  const c = one('SELECT * FROM contracts WHERE booking_id = ?', b.id);
  assert.equal(c.status, 'draft');
  assert.equal(c.total, 24500 + 110000);
  const inv = all('SELECT * FROM invoices WHERE booking_id = ? ORDER BY id', b.id);
  assert.deepEqual(inv.map((v) => v.kind), ['deposit', 'balance']);
  assert.equal(inv[0].amount + inv[1].amount, c.total);
  assert.ok(inv.every((v) => v.status === 'draft'));

  // The inquiry was still stored and Becca still notified, first.
  assert.ok(one("SELECT id FROM inquiries WHERE email = 'hannah@example.com'"));
  assert.ok(sent.some((m) => /New inquiry/.test(m.subject)));
});

test('a tablescape-only inquiry becomes a booking that waits for a price', async () => {
  await inquire({
    first_name: 'Tess', email: 'tess@example.com', event_date: '2027-08-01',
    package_type: 'Custom Tablescapes', ts_guests: '80',
    message: 'TEST - ignore\n\nCustom Tablescape details\nGuests: 80\nSetting: Outdoor',
  });
  const b = one("SELECT * FROM bookings WHERE client_email = 'tess@example.com'");
  assert.equal(b.status, 'new');
  assert.match(b.notes, /tablescape/i);
  assert.equal(one('SELECT COUNT(*) AS n FROM contracts WHERE booking_id = ?', b.id).n, 0);

  const page = await (await get(`/admin/bookings/${b.id}`)).text();
  assert.match(page, /nothing on this booking has a price/);
  assert.match(page, /80 guests &middot; Outdoor/);
  assert.match(page, /value="Custom tablescape design for 80 guests"/);
  assert.doesNotMatch(page, /<h2>Rentals<\/h2>/, 'no rentals section for a tablescape-only booking');
  assert.doesNotMatch(page, /<h2>Music<\/h2>/);

  // Becca adds the design fee as an extra line and makes the documents.
  const res = await post(`/admin/bookings/${b.id}`, {
    client_name: 'Tess', client_email: 'tess@example.com', event_date: '2027-08-01', status: 'new',
    extra_label: ['Custom tablescape design', '', ''], extra_amount: ['650', '', ''],
    music_price: '0', delivery_fee: '0', then: 'generate',
  });
  assert.equal(res.status, 303);
  assert.equal(one('SELECT total FROM contracts WHERE booking_id = ?', b.id).total, 65000);
  assert.equal(one('SELECT status FROM bookings WHERE id = ?', b.id).status, 'draft', 'saving is reviewing');
});

test('the home page lists what needs Becca', async () => {
  const html = await (await get('/admin')).text();
  assert.match(html, /Hannah Reed/);
  assert.match(html, /New inquiries/);
  assert.match(html, /Review/);
});

test('a quote is invisible until sent, and sending opens Becca’s Gmail', async () => {
  const b = one("SELECT * FROM bookings WHERE client_email = 'hannah@example.com'");
  const c = one('SELECT * FROM contracts WHERE booking_id = ?', b.id);

  assert.equal((await get(`/q/${c.token}`, false)).status, 404, 'an unsent quote does not exist yet');

  const res = await post(`/admin/send/quote/${c.id}`, {});
  assert.equal(res.status, 303);
  const to = new URL(location(res));
  assert.equal(to.host, 'mail.google.com');
  assert.equal(to.searchParams.get('to'), 'hannah@example.com');
  assert.equal(to.searchParams.get('authuser'), 'raugustinemusic@gmail.com');
  assert.match(to.searchParams.get('body'), new RegExp(`/q/${c.token}`));
  assert.match(to.searchParams.get('body'), /\$1,345\.00/);

  const q = await get(`/q/${c.token}`, false);
  assert.equal(q.status, 200);
  const html = await q.text();
  assert.match(html, /Your Quote/);
  assert.doesNotMatch(html, /Deposit to hold the date/, 'placeholder deposit figures are not quoted');
  assert.ok(one('SELECT quote_viewed_at FROM contracts WHERE id = ?', c.id).quote_viewed_at);
  assert.equal(one('SELECT status FROM bookings WHERE id = ?', b.id).status, 'draft');
});

test('agreements and invoices cannot be sent while the terms are placeholders', async () => {
  const c = one("SELECT c.* FROM contracts c JOIN bookings b ON b.id = c.booking_id WHERE b.client_email = 'hannah@example.com'");
  const res = await post(`/admin/send/contract/${c.id}`, {});
  assert.equal(res.status, 409);
  assert.equal(one('SELECT status FROM contracts WHERE id = ?', c.id).status, 'draft');
  const v = one('SELECT id FROM invoices WHERE contract_id = ?', c.id);
  assert.equal((await post(`/admin/send/invoice/${v.id}`, {})).status, 409);
});

test('once the terms are confirmed: send, sign, pay', async (t) => {
  POLICY.confirmed = true;
  POLICY.payment_methods = [{ name: 'Venmo', detail: '@Augustine-Events-Test' }, { name: 'Zelle', detail: '' }];
  t.after(() => { POLICY.confirmed = false; });

  const b = one("SELECT * FROM bookings WHERE client_email = 'hannah@example.com'");
  // The old version froze the placeholder terms, so it still cannot go out.
  const old = one('SELECT id FROM contracts WHERE booking_id = ? AND version = 1', b.id);
  const oldInv = one('SELECT id FROM invoices WHERE contract_id = ?', old.id);
  assert.equal((await post(`/admin/send/contract/${old.id}`, {})).status, 409);
  assert.equal((await post(`/admin/send/invoice/${oldInv.id}`, {})).status, 409);
  assert.match(await (await get(`/admin/bookings/${b.id}`)).text(), /old draft terms/);
  // A new version picks up the agreed ones.
  await post(`/admin/bookings/${b.id}/generate`, {});
  const [v2, v1] = all('SELECT * FROM contracts WHERE booking_id = ? ORDER BY version DESC', b.id);
  assert.equal(v2.version, 2);
  assert.equal(v1.status, 'void');
  assert.ok(all('SELECT status FROM invoices WHERE contract_id = ?', v1.id).every((v) => v.status === 'void'));

  assert.equal((await get(`/c/${v2.token}`, false)).status, 404, 'an unsent agreement does not exist yet');
  const send = await post(`/admin/send/contract/${v2.id}`, {});
  assert.equal(send.status, 303);
  assert.match(location(send), /mail\.google\.com/);

  const page = await (await get(`/c/${v2.token}`, false)).text();
  assert.match(page, /Sign the agreement/);
  assert.equal(one('SELECT status FROM contracts WHERE id = ?', v2.id).status, 'viewed');

  // Without ticking the box, nothing is signed.
  const bad = await post(`/c/${v2.token}/sign`, { typed_name: 'Hannah Reed' }, { auth: false });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /tick the box/);

  // A form posted from another site is refused.
  const cross = await post(`/c/${v2.token}/sign`, { typed_name: 'Hannah Reed', agree: 'yes' }, { auth: false, origin: 'https://evil.example' });
  assert.equal(cross.status, 403);

  const ok = await post(`/c/${v2.token}/sign`, { typed_name: 'Hannah Reed', agree: 'yes' }, { auth: false });
  assert.equal(ok.status, 303);
  const signed = one('SELECT * FROM contracts WHERE id = ?', v2.id);
  assert.equal(signed.status, 'signed');
  const s = one('SELECT * FROM signatures WHERE contract_id = ?', v2.id);
  assert.equal(s.typed_name, 'Hannah Reed');
  assert.equal(s.intent_affirmed, 1);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signed.snapshot)))]
    .map((x) => x.toString(16).padStart(2, '0')).join('');
  assert.equal(s.snapshot_sha256, digest, 'the signature is bound to exactly what was shown');
  assert.equal(one('SELECT status FROM bookings WHERE id = ?', b.id).status, 'confirmed');
  assert.ok(sent.some((m) => /^Signed: Hannah Reed/.test(m.subject)), 'the owners are told');
  assert.match(await (await get(`/c/${v2.token}`, false)).text(), /Signed electronically by <strong>Hannah Reed/);

  // Signing twice signs once.
  const again = await post(`/c/${v2.token}/sign`, { typed_name: 'Someone Else', agree: 'yes' }, { auth: false });
  assert.equal(again.status, 400);
  assert.equal(one('SELECT COUNT(*) AS n FROM signatures WHERE contract_id = ?', v2.id).n, 1);

  // The deposit invoice: sent, viewed, paid.
  const dep = one("SELECT * FROM invoices WHERE contract_id = ? AND kind = 'deposit'", v2.id);
  assert.equal((await get(`/i/${dep.token}`, false)).status, 404, 'unsent invoice');
  await post(`/admin/send/invoice/${dep.id}`, {});
  const invHtml = await (await get(`/i/${dep.token}`, false)).text();
  assert.match(invHtml, /@Augustine-Events-Test/);
  assert.doesNotMatch(invHtml, /<th>Zelle<\/th>/, 'a blank payment method is left off');
  const paid = await post(`/admin/invoices/${dep.id}/paid`, { method: 'Venmo', paid_on: '2026-12-06', note: '' });
  assert.equal(paid.status, 303);
  assert.equal(one('SELECT status FROM invoices WHERE id = ?', dep.id).status, 'paid');

  // A later change of plan: a new version keeps the paid deposit and asks
  // only for the rest.
  await post(`/admin/bookings/${b.id}`, {
    client_name: b.client_name, client_email: b.client_email, event_date: b.event_date, status: 'confirmed',
    music_package: 'Silver, Duo', music_price: '1100', delivery_fee: '0',
    'qty_brass-candlestick': '50', 'qty_brass-candelabra-3arm': '8', 'qty_wisteria-chandelier': '1',
    then: 'generate',
  });
  const v3 = one('SELECT * FROM contracts WHERE booking_id = ? ORDER BY version DESC LIMIT 1', b.id);
  assert.equal(v3.version, 3);
  assert.equal(one('SELECT status FROM contracts WHERE id = ?', v2.id).status, 'signed', 'a signed version is never voided');
  assert.equal(one('SELECT status FROM invoices WHERE id = ?', dep.id).status, 'paid', 'a paid invoice is never voided');
  const open = all("SELECT * FROM invoices WHERE contract_id = ? AND status != 'void'", v3.id);
  const owed = open.reduce((n, v) => n + v.amount, 0);
  assert.equal(owed, v3.total - dep.amount);
});

test('two confirmed bookings cannot quietly share the one chandelier', async () => {
  const r = await post('/admin/bookings/new', {});
  const id = Number(/\/admin\/bookings\/(\d+)/.exec(location(r))[1]);
  await post(`/admin/bookings/${id}`, {
    client_name: 'Second Client', client_email: 'second@example.com', event_date: '2027-06-13',
    status: 'confirmed', music_price: '0', delivery_fee: '0', 'qty_wisteria-chandelier': '1',
  });
  const page = await (await get(`/admin/bookings/${id}`)).text();
  assert.match(page, /Inventory overlap/);
  assert.match(page, /Wisteria Chandelier: this booking wants 1, you own 1/);
  assert.match(page, /class="bad"/, 'a real shortfall, not just a pending overlap');

  // A week later is fine.
  await post(`/admin/bookings/${id}`, {
    client_name: 'Second Client', client_email: 'second@example.com', event_date: '2027-06-26',
    status: 'confirmed', music_price: '0', delivery_fee: '0', 'qty_wisteria-chandelier': '1',
  });
  assert.doesNotMatch(await (await get(`/admin/bookings/${id}`)).text(), /Inventory overlap/);
});

test('the inventory page shows holds and saves counts', async () => {
  const html = await (await get('/admin/inventory')).text();
  assert.match(html, /Wisteria Chandelier/);
  const item = one("SELECT * FROM items WHERE slug = 'dinner-plate'");
  const res = await post('/admin/inventory', { [`owned_${item.id}`]: String(item.total_qty + 10), [`repl_${item.id}`]: '4.50' });
  assert.equal(res.status, 303);
  const after = one("SELECT * FROM items WHERE slug = 'dinner-plate'");
  assert.equal(after.total_qty, item.total_qty + 10);
  assert.equal(after.replacement_cost, 450);
  // Prices are not editable here.
  assert.equal(after.unit_price, item.unit_price);
});

test('invoices and bookings lists render', async () => {
  assert.match(await (await get('/admin/invoices')).text(), /AME-\d{4}-D2/);
  assert.match(await (await get('/admin/bookings?show=all')).text(), /Hannah Reed/);
});

test('a cross site post at the console is refused', async () => {
  const res = await post('/admin/bookings/new', {}, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
});

test('a made-up token finds nothing', async () => {
  for (const p of ['/q/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '/c/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '/i/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '/c/short', '/c/lowercase0000000000000000000000']) {
    assert.equal((await get(p, false)).status, 404, p);
  }
});

test('no client-facing page carries an em or en dash', async () => {
  const c = one("SELECT * FROM contracts WHERE status = 'signed' LIMIT 1");
  const v = one("SELECT * FROM invoices WHERE status = 'paid' LIMIT 1");
  for (const p of [`/c/${c.token}`, `/i/${v.token}`]) {
    const html = await (await get(p, false)).text();
    assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/, ''), /[–—]/, p);
  }
});

test('a real browser post with Origin "null" works when the browser says same-origin', async () => {
  const mk = (site) => call(new Request(BASE + '/admin/bookings/new', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': TOKEN, origin: 'null', ...(site ? { 'sec-fetch-site': site } : {}),
      'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  }));
  assert.equal((await mk('same-origin')).status, 303);
  assert.equal((await mk('cross-site')).status, 403, 'a sandboxed frame elsewhere also says null');
  assert.equal((await mk(null)).status, 403);
});

test('pages never ask the browser to send Origin "null"', async () => {
  const res = await get('/admin');
  assert.equal(res.headers.get('referrer-policy'), 'same-origin');
});

test('the booking page shows only what was asked for', async () => {
  await inquire({
    first_name: 'Bree', last_name: 'Stone', email: 'bree@example.com', event_date: '2027-09-18',
    venue_address: 'Not provided', package_type: 'Event Rentals', music_package: 'None', music_price: 0,
    rental_delivery: 'Pickup', delivery_address: 'N/A', message: 'TEST - ignore',
    cart: [{ slug: 'brass-candlestick', qty: 50 }],
  });
  const b = one("SELECT * FROM bookings WHERE client_email = 'bree@example.com'");
  assert.equal(b.venue_address, null, 'placeholders are not copied in');
  assert.equal(b.music_package, null);
  const page = await (await get(`/admin/bookings/${b.id}`)).text();
  const [open] = page.split('Add more rental items');
  assert.match(open, /<h2>Rentals<\/h2>/);
  assert.match(open, /Brass Candlestick Holders/);
  assert.doesNotMatch(open, /Wisteria Chandelier/, 'other items are folded away');
  assert.doesNotMatch(page, /<h2>Music<\/h2>/);
  assert.doesNotMatch(page, /<h2>Custom tablescape<\/h2>/);
  assert.match(page, /Add to this quote/);

  // Saving with nothing changed keeps the same version and links.
  const c1 = one('SELECT * FROM contracts WHERE booking_id = ?', b.id);
  await post(`/admin/bookings/${b.id}`, {
    client_name: b.client_name, client_email: b.client_email, event_date: b.event_date, status: 'new',
    music_package: '', music_price: '', delivery_fee: '', fulfilment: 'pickup',
    'qty_brass-candlestick': '50', extra_label: ['Custom tablescape design', ''], extra_amount: ['', ''],
    rental_start: b.rental_start.slice(0, 16), rental_end: b.rental_end.slice(0, 16), then: 'generate',
  });
  const after = all('SELECT * FROM contracts WHERE booking_id = ?', b.id);
  assert.equal(after.length, 1, 'no new version when nothing on the quote changed');
  assert.equal(after[0].token, c1.token);
});

test('an older inquiry is filled from its stored text, music and items included', async () => {
  db.prepare(`INSERT INTO inquiries (received_at, first_name, last_name, email, event_date, venue_address,
      package_type, music_package, rental_items, rental_delivery, delivery_address, message)
    VALUES ('2026-11-01T10:00:00Z','Cara','Bell','cara@example.com','2027-10-02','Not provided',
      'Event Music + Event Rentals','Sapphire, Duo · $1,500',
      'Wisteria Chandelier x1 at $25.00 = $25.00
Brass Candlestick Holders x50: included in Full Brass Candlestick Collection
Full Brass Candlestick Collection: $175.00
Rental subtotal: $200.00
Priced by the website from the live catalog.',
      'Delivery','12 Oak Lane, Franklin TN','TEST - ignore')`).run();
  const iq = one("SELECT id FROM inquiries WHERE email = 'cara@example.com'");
  const res = await post('/admin/bookings/new', { inquiry_id: String(iq.id) });
  const id = Number(/\/admin\/bookings\/(\d+)/.exec(location(res))[1]);
  const b = one('SELECT * FROM bookings WHERE id = ?', id);
  assert.deepEqual(JSON.parse(b.cart), [{ slug: 'wisteria-chandelier', qty: 1 }, { slug: 'brass-candlestick', qty: 50 }]);
  assert.equal(b.music_package, 'Sapphire Duo, ceremony and cocktail hour');
  assert.equal(b.music_price, 150000);
  assert.equal(b.fulfilment, 'delivery');
  assert.equal(b.delivery_address, '12 Oak Lane, Franklin TN');
  assert.equal(b.venue_address, null);
  assert.equal(one('SELECT total FROM contracts WHERE booking_id = ?', id).total, 2500 + 17500 + 150000);
});

// ---------------------------------------------------------------------------
// Inquiry tracking (src/followups.js has its own tests for the rules)
// ---------------------------------------------------------------------------

test('an inquiry added by hand is tracked from the console', async () => {
  const bad = await (await post('/admin/inquiries/new', { name: 'Ivy Lane', message: 'Loves <brass>' })).text();
  assert.match(bad, /choose where they came from/);
  assert.match(bad, /value="Ivy Lane"/, 'what she typed is kept');
  assert.match(bad, /Loves &lt;brass&gt;/);

  const res = await post('/admin/inquiries/new', {
    name: 'Ivy Lane', channel: 'text', phone: '(615) 555-0111', event_date: '2028-05-06', wants: ['Event Music', 'Event Rentals'], message: 'Loves <brass>',
  });
  const id = Number(/bookings\/(\d+)/.exec(location(res))[1]);
  const page = await (await get(`/admin/bookings/${id}`)).text();
  assert.match(page, /Came from: Text/);
  assert.match(page, /href="sms:6155550111\?&amp;body=Hi%20Ivy/);
  assert.doesNotMatch(page, /Open in Gmail/, 'no email address, no Gmail button');

  db.prepare('UPDATE followups SET received_at = ? WHERE booking_id = ?').run(new Date(Date.now() - 3 * 86400000).toISOString(), id);
  assert.match(await (await get('/admin')).text(), /Needs follow-up[\s\S]*Ivy Lane[\s\S]*not answered yet/);

  assert.equal(location(await post(`/admin/bookings/${id}/contact`, { action: 'contacted', back: 'https://evil.example' })).split('?')[0], `/admin/bookings/${id}`);
  assert.match(await (await get('/admin/inquiries')).text(), /You last contacted them today\. Reminder/);
  await post(`/admin/bookings/${id}/contact`, { action: 'replied', back: '/admin' });
  assert.match(await (await get('/admin/inquiries')).text(), /They last replied today/);
  await post(`/admin/bookings/${id}/contact`, { action: 'no' });
  assert.doesNotMatch(await (await get('/admin/inquiries')).text(), /Ivy Lane/);
});

test('emailing a quote counts as contact, and the edited message goes to Gmail', async () => {
  await inquire({ first_name: 'June', email: 'june@example.com', event_date: '2028-06-10', package_type: 'Event Music',
    music_package: 'Silver, Duo', music_price: 1100, message: 'TEST - ignore' });
  const b = one("SELECT * FROM bookings WHERE client_email = 'june@example.com'");
  const c = one('SELECT * FROM contracts WHERE booking_id = ?', b.id);
  await post(`/admin/send/quote/${c.id}`, {});
  assert.ok(one('SELECT last_contact_at FROM followups WHERE booking_id = ?', b.id).last_contact_at);
  assert.match(await (await get(`/admin/bookings/${b.id}`)).text(), new RegExp(`checking in|/q/${c.token}`, 'i'));
  const res = await post(`/admin/bookings/${b.id}/write`, { subject: 'Hi', body: 'My own words' });
  const to = new URL(location(res));
  assert.equal(to.host, 'mail.google.com');
  assert.equal(to.searchParams.get('body'), 'My own words');
  assert.equal((await post(`/admin/bookings/${b.id}/contact`, { action: 'no' }, { origin: 'https://evil.example' })).status, 403);
});

test('the console still works before the follow-up tables exist', async () => {
  db.exec('ALTER TABLE followups RENAME TO followups_off');
  try {
    assert.equal((await get('/admin')).status, 200);
    assert.match(await (await get('/admin/inquiries')).text(), /not switched on yet/);
    const b = one("SELECT id FROM bookings WHERE client_email = 'june@example.com'");
    const page = await get(`/admin/bookings/${b.id}`);
    assert.equal(page.status, 200);
    assert.doesNotMatch(await page.text(), /Keeping in touch/);
  } finally {
    db.exec('ALTER TABLE followups_off RENAME TO followups');
  }
});

test('"They booked" confirms an inquiry and ends its reminders', async () => {
  const id = Number(/bookings\/(\d+)/.exec(location(await post('/admin/inquiries/new', { name: 'Opal Finch', channel: 'call' })))[1]);
  assert.match(await (await get('/admin/inquiries')).text(), /They booked: Opal Finch/);
  const res = await post(`/admin/bookings/${id}/contact`, { action: 'booked', back: '/admin' });
  assert.equal(location(res).split('?')[0], `/admin/bookings/${id}`);
  assert.equal(one('SELECT status FROM bookings WHERE id = ?', id).status, 'confirmed');
  assert.doesNotMatch(await (await get('/admin/inquiries')).text(), /Opal Finch/);
  assert.match(await (await get('/admin')).text(), /Coming up[\s\S]*Opal Finch/);
});

test('an existing booking keeps its agreed price and what was already paid', async () => {
  const before = sent.length;
  const res = await post('/admin/bookings/add', {
    name: 'Pearl Moss', event_date: '2029-04-14', email: 'pearl@example.com', total: '$150.00', paid: '75', paid_method: 'Venmo', paid_on: '2026-11-02',
    'qty_faux-floral-arrangement': '2', then: 'open',
  });
  const id = Number(/bookings\/(\d+)/.exec(location(res))[1]);
  const b = one('SELECT * FROM bookings WHERE id = ?', id);
  assert.equal(b.status, 'confirmed');
  assert.equal(one('SELECT total FROM contracts WHERE booking_id = ?', id).total, 15000);
  const inv = all('SELECT kind, amount, status, paid_method, paid_at, contract_id FROM invoices WHERE booking_id = ? ORDER BY id', id);
  assert.equal(inv[0].status, 'paid');
  assert.equal(inv[0].paid_at.slice(0, 10), '2026-11-02');
  assert.ok(inv[0].contract_id);
  assert.equal(inv.reduce((n, v) => n + v.amount, 0), 15000, 'only the rest is still owed');
  assert.equal(sent.length, before, 'nobody is emailed');
  const paidId = one("SELECT id FROM invoices WHERE booking_id = ? AND status = 'paid'", id).id;
  assert.equal((await get(`/admin/preview/invoice/${paidId}`)).status, 200);
  assert.match(await (await get('/admin/inventory')).text(), new RegExp(`bookings/${id}"`), 'the florals are held');

  const twice = await (await post('/admin/bookings/add', { name: 'pearl moss', event_date: '2029-04-14', total: '100' })).text();
  assert.match(twice, new RegExp(`already has a booking on this date\\. <a href="/admin/bookings/${id}"`));
});

test('an existing booking: agreed total only, today\'s prices, and mistakes', async () => {
  await post('/admin/bookings/add', { name: 'Only Total', event_date: '2029-05-05', total: '1,200', then: 'another' });
  const a = one("SELECT * FROM bookings WHERE client_name = 'Only Total'");
  assert.deepEqual(JSON.parse(a.extras), [{ label: 'Booking as agreed', amount: 120000 }]);

  await post('/admin/bookings/add', { name: 'List Price', event_date: '2029-05-12', music_package: 'Bronze Solo, ceremony' });
  const b = one("SELECT * FROM bookings WHERE client_name = 'List Price'");
  assert.equal(one('SELECT total FROM contracts WHERE booking_id = ?', b.id).total, 55000);
  assert.equal(b.extras, '[]');

  const n = () => one('SELECT COUNT(*) AS n FROM bookings').n;
  const count = n();
  const bad = async (f) => (await post('/admin/bookings/add', { name: 'Bad One', event_date: '2029-06-01', ...f })).text();
  assert.match(await bad({ total: '12 hundred' }), /check the agreed total/);
  assert.match(await bad({}), /add the agreed total/);
  assert.match(await bad({ total: '100', paid: '200' }), /more than the total/);
  assert.match(await bad({ total: '100', event_date: '' }), /name and the event date/);
  assert.match(await bad({ total: '100', event_date: '' }), /value="Bad One"/);
  assert.equal(n(), count);
});
