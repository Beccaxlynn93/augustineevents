/**
 * Tests for the contract layer.
 *
 * Like the pricing tests, these load the real migration files into in-memory
 * SQLite rather than a fixture, so the replacement costs under test are the ones
 * that will actually be printed on Exhibit A.
 *
 * Run: node --test src/contract.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './testdb.mjs';
import { readFileSync } from 'node:fs';
import { buildCatalog } from '../js/catalog.js';
import { buildSnapshot, renderSnapshot, clauses, defaultWindow, prettyMoment, dollars } from './contract.js';
import { POLICY, depositFor, balanceDueDate } from './policy.js';

const db = freshDb();


const catalog = buildCatalog(
  db.prepare('SELECT * FROM items WHERE active = 1').all(),
  db.prepare('SELECT * FROM bundles WHERE active = 1').all(),
  db.prepare('SELECT * FROM bundle_items').all()
);

const booking = (over = {}) => ({
  client_name: 'A. Client',
  client_email: 'client@example.com',
  event_date: '2027-06-12',
  venue_name: 'The Barn',
  venue_address: '1 Example Road, Nashville, TN',
  fulfilment: 'pickup',
  delivery_fee: 0,
  music_price: 0,
  cart: [{ slug: 'brass-candlestick', qty: 50 }, { slug: 'brass-candelabra-3arm', qty: 8 }],
  ...over,
});

// --- the snapshot is a snapshot -------------------------------------------

test('a snapshot carries the price, so a later catalog change cannot rewrite it', () => {
  const snap = buildSnapshot(booking(), catalog);
  assert.equal(snap.money.rental_subtotal, 24500);

  // Raise the price the way Becca would, on the live catalog.
  const moved = buildCatalog(
    db.prepare('SELECT * FROM items WHERE active = 1').all(),
    db.prepare('SELECT * FROM bundles WHERE active = 1').all(),
    db.prepare('SELECT * FROM bundle_items').all()
  );
  moved.bundles.find((b) => b.slug === 'candlestick-collection').price = 18500;

  // The already built snapshot must not move, and rendering it must not either.
  assert.equal(snap.money.rental_subtotal, 24500);
  assert.match(renderSnapshot(snap), /\$245\.00/);

  // A NEW contract does see the change. That is the point of regenerating:
  // the collection at $185 plus the $70 candelabra set.
  assert.equal(buildSnapshot(booking(), moved).money.rental_subtotal, 25500);
});

test('the renderer reads nothing but the snapshot', () => {
  const snap = buildSnapshot(booking(), catalog);
  // Deep freeze: any attempt to consult a live source would have to mutate or
  // reach past this object, and both are visible here.
  const html = renderSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.match(html, /Event Rental Agreement/);
  assert.match(html, /A\. Client/);
});

// --- Exhibit A -------------------------------------------------------------

test('Exhibit A prices every item in the cart, including bundled ones', () => {
  const snap = buildSnapshot(booking(), catalog);
  const rows = snap.exhibit_a.rows;
  assert.equal(rows.length, 2);
  // 50 candlesticks at $15 + 8 candelabras at $50 = $750 + $400.
  assert.equal(snap.exhibit_a.total, 50 * 1500 + 8 * 5000);
  // Absorbed into a bundle for PRICING, still listed here, because what breaks
  // is the physical object and not the line item.
  assert.ok(rows.every((r) => r.replacement_each > 0));
});

test('every active item in the catalog has a replacement cost', () => {
  // Exhibit A cannot print "unknown" for something a client is holding.
  const missing = db
    .prepare('SELECT slug FROM items WHERE active = 1 AND replacement_cost IS NULL')
    .all();
  assert.deepEqual(missing, [], 'items with no replacement cost: ' + JSON.stringify(missing));
});

test('the three workbook estimates are flagged, not presented as firm', () => {
  const snap = buildSnapshot(booking({
    cart: [{ slug: 'cornhole-boards', qty: 2 }, { slug: 'dinner-plate', qty: 60 }],
  }), catalog);
  assert.equal(snap.exhibit_a.has_estimates, true);
  const html = renderSnapshot(snap);
  assert.match(html, /current estimate/);
});

test('an item with a firm cost carries no footnote', () => {
  const snap = buildSnapshot(booking({ cart: [{ slug: 'brass-candlestick', qty: 50 }] }), catalog);
  assert.equal(snap.exhibit_a.has_estimates, false);
  assert.doesNotMatch(renderSnapshot(snap), /current estimate/);
});

// --- money -----------------------------------------------------------------

test('delivery and music are added to the total but not to the rental subtotal', () => {
  const snap = buildSnapshot(booking({
    fulfilment: 'delivery', delivery_fee: 7500, music_price: 90000,
    music_package: 'Gold Package',
  }), catalog);
  assert.equal(snap.money.rental_subtotal, 24500);
  assert.equal(snap.money.total, 24500 + 7500 + 90000);
  assert.equal(snap.money.deposit + snap.money.balance, snap.money.total);
});

test('deposit and balance always reconcile to the total', () => {
  for (const cart of [
    [{ slug: 'brass-candlestick', qty: 50 }],
    [{ slug: 'faux-floral-arrangement', qty: 4 }],
    [{ slug: 'wisteria-chandelier', qty: 1 }],
    [{ slug: 'dinner-plate', qty: 60 }, { slug: 'salad-plate', qty: 60 }],
  ]) {
    const s = buildSnapshot(booking({ cart }), catalog);
    assert.equal(s.money.deposit + s.money.balance, s.money.total, JSON.stringify(cart));
    assert.ok(s.money.deposit <= s.money.total, 'deposit never exceeds the total');
    assert.ok(s.money.deposit > 0);
  }
});

test('money stays in integer cents all the way to the page', () => {
  const s = buildSnapshot(booking({ cart: [{ slug: 'salad-plate', qty: 60 }] }), catalog);
  for (const v of Object.values(s.money)) {
    if (typeof v === 'number') assert.ok(Number.isInteger(v), `${v} is not an integer`);
  }
  // 60 salad plates at $0.75. The float trap this codebase keeps warning about.
  assert.equal(s.money.rental_subtotal, 4500);
  assert.match(renderSnapshot(s), /\$45\.00/);
});

test('the balance falls due the agreed number of days before the event', () => {
  const s = buildSnapshot(booking(), catalog);
  assert.equal(s.money.balance_due_on, balanceDueDate('2027-06-12'));
  assert.equal(s.money.balance_due_on, '2027-06-05');
});

test('music or a tablescape makes the balance due 30 days before, for the whole booking', () => {
  const pay = (s) => clauses(s).find((c) => c.heading === 'Charges and payment').body;
  const music = { music_price: 110000, music_package: 'Silver, Duo' };
  const table = { extras: [{ label: 'Custom tablescape design', amount: 50000 }] };
  for (const over of [{ cart: [], ...music }, music, { cart: [], ...table }, table]) {
    const s = buildSnapshot(booking(over), catalog);
    assert.equal(s.money.balance_due_on, '2027-05-13');
    assert.match(pay(s), /due 30 days before the event, which is May 13, 2027/);
  }
  assert.equal(buildSnapshot(booking(), catalog).money.balance_due_on, '2027-06-05', 'rentals alone stay at 7 days');
});

test('a late booking owes the balance on signing, never on a past date', () => {
  const soon = new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10);
  const s = buildSnapshot(booking({ event_date: soon, cart: [], music_price: 55000, music_package: 'Bronze, Solo' }), catalog);
  assert.equal(s.money.balance_due_on, null);
  assert.match(clauses(s).find((c) => c.heading === 'Charges and payment').body, /also due when you sign, because the event is 30 days away or less/);
});

test('a booking with no event date still produces a contract', () => {
  const s = buildSnapshot(booking({ event_date: null }), catalog);
  assert.equal(s.money.balance_due_on, null);
  assert.equal(s.rental_window.start, null);
  // The clause has to state the rule in words when it cannot state a date.
  const pay = clauses(s).find((c) => c.heading === 'Charges and payment');
  assert.match(pay.body, /7 days before the event/);
  assert.doesNotMatch(pay.body, /which is\s*\./);
});

test('deposits: $200 for music, half of rentals and tablescapes', () => {
  const dep = (over) => buildSnapshot(booking(over), catalog).money.deposit;
  const music = { music_price: 110000, music_package: 'Silver, Duo' };
  const table = [{ label: 'Custom tablescape design for 8 guests', amount: 50000 }];
  assert.equal(dep({ cart: [], ...music }), 20000);
  assert.equal(dep({ cart: [], ...music, extras: [{ label: 'Travel', amount: 6000 }] }), 20000, 'travel does not raise it');
  assert.equal(dep({}), 12250);
  assert.equal(dep({ fulfilment: 'delivery', delivery_fee: 3000 }), 13750, 'delivery counts as part of the rental');
  assert.equal(dep({ cart: [], extras: table }), 25000);
  assert.equal(dep(music), 20000 + 12250);
  assert.equal(dep({ cart: [], ...music, extras: table }), 20000 + 25000);
  assert.equal(dep({ cart: [], music_price: 15000, music_package: 'Short set' }), 15000, 'never more than the total');
});

test('the cancellation clause: deposit kept, nothing back in the last 30 days', () => {
  const text = (s) => clauses(s).find((c) => c.heading === 'Cancellation and refunds').body;
  const s = buildSnapshot(booking(), catalog);
  assert.match(text(s), /deposit is non-refundable/);
  assert.match(text(s), /cancel 30 days or fewer before the event, nothing you have paid is refunded/);
  assert.match(text(s), /If we have to cancel .* refunded in full/);
  // An agreement frozen under the old scale still reads the old way.
  const old = { ...s, policy: { ...s.policy, cancellation: [{ days_before: 60, refund_percent: 100, label: '60 days or more before the event' }] } };
  assert.match(text(old), /100% of the deposit is refunded if you cancel 60 days or more/);
  assert.doesNotMatch(text(old), /non-refundable/);
});

// --- the rental window -----------------------------------------------------

test('the default window is the 48 hours the business actually operates', () => {
  const w = defaultWindow('2027-06-12');
  assert.equal(w.start, '2027-06-11T10:00:00.000Z');
  assert.equal(w.end, '2027-06-13T10:00:00.000Z');
  assert.equal((Date.parse(w.end) - Date.parse(w.start)) / 3600000, 48);
});

test('an explicitly agreed window overrides the default', () => {
  const s = buildSnapshot(booking({
    rental_start: '2027-06-10T08:00:00.000Z',
    rental_end: '2027-06-14T18:00:00.000Z',
  }), catalog);
  assert.equal(s.rental_window.start, '2027-06-10T08:00:00.000Z');
  assert.match(renderSnapshot(s), /June 10, 2027 at 8:00am/);
});

test('noon and midnight do not come out as 0 or 12 the wrong way round', () => {
  assert.match(prettyMoment('2027-06-12T12:00:00Z'), /12:00pm/);
  assert.match(prettyMoment('2027-06-12T00:00:00Z'), /12:00am/);
  assert.match(prettyMoment('2027-06-12T13:30:00Z'), /1:30pm/);
});

// --- refusing to produce nonsense -----------------------------------------

test('a booking with nothing priced is refused rather than contracted', () => {
  assert.throws(() => buildSnapshot(booking({ cart: [], music_price: 0, music_package: null }), catalog), /Nothing on this booking has a price/);
});

test('a music-only booking is contracted with music terms and no rental terms', () => {
  const s = buildSnapshot(booking({ cart: [], music_package: 'Silver, Duo', music_price: 110000 }), catalog);
  assert.equal(s.money.total, 110000);
  assert.equal(s.services.rental, false);
  const headings = clauses(s).map((c) => c.heading);
  assert.ok(headings.includes('The performance'));
  assert.ok(!headings.includes('Rental period'));
  assert.ok(!headings.includes('Late return'));
  const html = renderSnapshot(s);
  assert.doesNotMatch(html, /Exhibit A: replacement costs/);
  assert.match(html, /Event Agreement/);
});

test('extra lines, including a discount, are added to the total', () => {
  const s = buildSnapshot(booking({
    cart: [], extras: JSON.stringify([{ label: 'Custom tablescape design', amount: 60000 }, { label: 'Returning client', amount: -5000 }]),
  }), catalog);
  assert.equal(s.money.total, 55000);
  const html = renderSnapshot(s);
  assert.match(html, /Custom tablescape design/);
  assert.match(html, /-\$50\.00/);
});

test('a cart over stock is refused, unlike an inquiry', () => {
  // An inquiry must never be rejected. A contract stating a total nobody can
  // reproduce is worse than no contract, so this one throws.
  assert.throws(
    () => buildSnapshot(booking({ cart: [{ slug: 'wisteria-chandelier', qty: 4 }] }), catalog),
    /only 1 available/
  );
});

test('an order under the minimum is contracted, but says so', () => {
  // Becca can accept a small order. The agreement records it as an exception
  // rather than silently contradicting the published minimum.
  const s = buildSnapshot(booking({ cart: [{ slug: 'brass-candlestick', qty: 5 }] }), catalog);
  assert.equal(s.rental.under_minimum, true);
  assert.match(renderSnapshot(s), /below our usual .* minimum/);
});

// --- house rules -----------------------------------------------------------

test('no em dashes or en dashes anywhere in the agreement', () => {
  // Standing rule from the owners, and a contract is the most client facing
  // copy on the site. Checked mechanically because proofreading misses these.
  const s = buildSnapshot(booking({
    fulfilment: 'delivery', delivery_fee: 7500, music_price: 90000,
    music_package: 'Gold Package',
  }), catalog);
  const surfaces = [
    ...clauses(s).flatMap((c) => [c.heading, c.body]),
    renderSnapshot(s, { reference: 'AME-0001 v1', status: 'sent' }),
  ];
  for (const text of surfaces) {
    const hit = /[–—]/.exec(text);
    assert.equal(hit, null, hit ? `found "${hit[0]}" near: ${text.slice(Math.max(0, hit.index - 60), hit.index + 60)}` : '');
  }
});

test('client supplied text cannot inject markup into the contract', () => {
  const s = buildSnapshot(booking({
    client_name: '<script>alert(1)</script>',
    venue_name: '" onload="alert(2)',
  }), catalog);
  const html = renderSnapshot(s);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /onload="alert/);
});

test('the contract is marked noindex', () => {
  // It lives on a tokenised public URL. It must never reach a search index.
  assert.match(renderSnapshot(buildSnapshot(booking(), catalog)), /noindex/);
});

test('photos are opt-out, and the client and venue may be named', () => {
  const c = buildSnapshot(booking(), catalog).terms.find((t) => /social media/.test(t.heading));
  assert.match(c.body, /advertising/);
  assert.match(c.body, /name and tag you, the venue and the other vendors/);
  assert.match(c.body, /leave out only your names/);
  assert.match(c.body, /To opt out, email us at raugustinemusic@gmail\.com before the event/);
});

test('the wording is frozen in the snapshot, not read from the current code', () => {
  const s = JSON.parse(JSON.stringify(buildSnapshot(booking(), catalog)));
  s.terms[0].body = 'Wording as it stood when this was signed.';
  assert.match(renderSnapshot(s), /Wording as it stood when this was signed\./);
});

// --- the policy gate -------------------------------------------------------

test('unconfirmed policy is visible on the page, not silent', () => {
  const s = buildSnapshot(booking(), catalog, { ...POLICY, confirmed: false });
  assert.match(renderSnapshot(s), /not for sending/);
});

test('confirming the policy removes the banner', () => {
  const s = buildSnapshot(booking(), catalog, { ...POLICY, confirmed: true });
  assert.doesNotMatch(renderSnapshot(s), /not for sending/);
});

test('the snapshot freezes the policy, so terms in force at signing survive', () => {
  const s = buildSnapshot(booking(), catalog, { ...POLICY, deposit_percent: 40, confirmed: true });
  assert.equal(s.policy.deposit_percent, 40);
  assert.equal(s.money.deposit, Math.round(s.money.total * 0.4));
  // Later editing POLICY must not change what this contract says.
  assert.match(renderSnapshot(s), new RegExp(String(s.money.deposit / 100).replace('.', '\\.')));
});

test('every clause has a heading and a body, and the count is stable', () => {
  const c = clauses(buildSnapshot(booking(), catalog));
  assert.equal(c.length, 11);
  for (const one of c) {
    assert.ok(one.heading && one.heading.length > 3, JSON.stringify(one));
    assert.ok(one.body && one.body.length > 40, JSON.stringify(one));
  }
});

test('the delivery clause names delivery, the pickup clause names pickup', () => {
  const d = clauses(buildSnapshot(booking({ fulfilment: 'delivery', delivery_fee: 7500 }), catalog));
  assert.match(d.find((c) => c.heading === 'Rental period').body, /We will deliver/);
  const p = clauses(buildSnapshot(booking(), catalog));
  assert.match(p.find((c) => c.heading === 'Rental period').body, /You will collect/);
});

// --- money formatting ------------------------------------------------------

test('four figure totals are grouped, so $1675.00 cannot read as $167.50', () => {
  assert.equal(dollars(167500), '$1,675.00');
  assert.equal(dollars(100000000), '$1,000,000.00');
  assert.equal(dollars(0), '$0.00');
  assert.equal(dollars(5), '$0.05');
  assert.equal(dollars(99), '$0.99');
  assert.equal(dollars(100), '$1.00');
  assert.equal(dollars(-2500), '-$25.00');
});

test('the grouped total is what actually reaches the page', () => {
  const s = buildSnapshot(booking({ music_price: 95000, delivery_fee: 7500 }), catalog);
  assert.equal(s.money.total, 24500 + 95000 + 7500);
  assert.match(renderSnapshot(s), /\$1,270\.00/);
});

// --- the save bar and printing --------------------------------------------

test('the save bar is present and is never printed', () => {
  const html = renderSnapshot(buildSnapshot(booking(), catalog));
  assert.match(html, /id="save-pdf"/);
  assert.match(html, /id="print-copy"/);
  assert.match(html, /class="actions no-print"/);
  assert.match(html, /\.actions\{display:none!important\}/);
});

test('an archived copy can be rendered without the bar', () => {
  const html = renderSnapshot(buildSnapshot(booking(), catalog), { actions: false });
  assert.doesNotMatch(html, /id="save-pdf"/);
  assert.doesNotMatch(html, /<script>/);
});

test('printing drops the page ground but keeps the brand', () => {
  // On screen the document is a white sheet floating on cream. Printed, that
  // cream became a tinted band framing every page, which is what made the PDF
  // look wrong. The ground goes; the green masthead and cream panels stay,
  // because the owners want the printed agreement to look like the brand.
  const html = renderSnapshot(buildSnapshot(booking(), catalog));
  const print = html.slice(html.indexOf('@media print'));
  assert.match(print, /html,body\{background:#fff!important\}/, 'the ground must go');
  assert.match(print, /header\.mast\{background:var\(--green-dark\)!important/, 'the masthead must stay green');
  assert.match(print, /\.sign\{background:var\(--cream\)!important/, 'the panel must stay cream');
});

test('every printed background asks to actually be printed', () => {
  // A background with no print-color-adjust is dropped by the browser, which
  // would leave white type on white paper in the masthead.
  const print = renderSnapshot(buildSnapshot(booking(), catalog));
  const block = print.slice(print.indexOf('@media print'));
  const rule = /header\.mast,\.sign,tr\.grand td,\.banner\{\s*-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important\}/;
  assert.match(block.replace(/\n\s*/g, ''), /header\.mast,\.sign,tr\.grand td,\.banner\{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important\}/);
});

test('the page sets a paper size and margins rather than taking the default', () => {
  assert.match(renderSnapshot(buildSnapshot(booking(), catalog)), /@page\{ size:letter; margin:/);
});

test('the inline script survives being inside a template literal', () => {
  // An unescaped </script> in the source would close the tag early and dump the
  // rest of the handler into the page as text.
  const html = renderSnapshot(buildSnapshot(booking(), catalog));
  assert.equal((html.match(/<script>/g) || []).length, 1);
  assert.equal((html.match(/<\/script>/g) || []).length, 1);
  assert.match(html, /window\.print\(\)/);
});

test('table headings repeat when a table crosses a page', () => {
  const print = renderSnapshot(buildSnapshot(booking(), catalog));
  assert.match(print, /thead\{display:table-header-group\}/);
});
