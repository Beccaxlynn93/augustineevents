/**
 * Bookings, documents and holds: the business logic behind the admin console.
 *
 * Kept apart from src/admin.js (which is only pages and form handling) so the
 * Worker's inquiry path can draft documents without importing the console, and
 * so every rule here can be tested without rendering HTML.
 *
 *   draftFromInquiry  a website inquiry becomes a 'new' booking with a draft
 *                     quote, agreement and invoices, ready for Becca to review
 *   generateVersion   freeze a booking into a new contract version + invoices
 *   signContract      a client's typed-name signature on /c/<token>
 *   markInvoicePaid   Becca records a Venmo, Zelle, cash or cheque payment
 *   bookingHolds      what every booking holds from the inventory, by date
 *   conflictsFor      the items a booking would double-book
 *
 * Nothing here sends email to a client. Becca sends every document herself,
 * from her own inbox, after reading it (owners, 2026-09-09 and 2026-12-06).
 */

import { buildCatalog } from '../js/catalog.js';
import { buildSnapshot, defaultWindow, dollars } from './contract.js';
import { POLICY } from './policy.js';

export const nowIso = () => new Date().toISOString();

/**
 * A URL safe token with 160 bits of entropy. This is the client's whole
 * credential for reading their own documents, so it comes from a CSPRNG.
 */
export function newToken() {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  // Crockford style base32, no vowels to stumble over on the phone.
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '';
  for (const b of bytes) out += alphabet[b & 31] + alphabet[(b >> 5) & 31];
  return out.slice(0, 32);
}

/** AME-0012, the reference a client sees for booking 12. */
export const bookingRef = (id) => `AME-${String(id).padStart(4, '0')}`;

export async function loadCatalog(db) {
  const [items, bundles, bundleItems] = await Promise.all([
    db.prepare('SELECT * FROM items WHERE active = 1 ORDER BY category, sort_order').all(),
    db.prepare('SELECT * FROM bundles WHERE active = 1').all(),
    db.prepare('SELECT * FROM bundle_items').all(),
  ]);
  return {
    catalog: buildCatalog(items.results, bundles.results, bundleItems.results),
    itemRows: items.results,
  };
}

/** Cents already paid on a booking, across every invoice ever issued for it. */
export async function paidOnBooking(db, bookingId) {
  const r = await db.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS paid FROM invoices WHERE booking_id = ? AND status = 'paid'")
    .bind(bookingId).first();
  return r ? Number(r.paid) : 0;
}

/**
 * Freeze a booking into a new contract version, with its invoices.
 *
 * Every earlier unsigned version is voided, so exactly one is current, and the
 * old rows stay as the record of what was offered. Unpaid invoices of earlier
 * versions are voided too. A paid invoice is never touched: its money counts
 * against the new total, so a client who paid a deposit on version 1 is asked
 * only for what is left.
 *
 * Throws (with a message for Becca) when nothing on the booking has a price.
 */
export async function generateVersion(db, bookingId) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new Error('No such booking.');

  const { catalog } = await loadCatalog(db);
  const snapshot = buildSnapshot(booking, catalog);

  // Nothing the client would see has changed: keep the current version, so a
  // quote or agreement link already sent stays the one that counts.
  const current = await db.prepare(
    "SELECT * FROM contracts WHERE booking_id = ? AND status != 'void' ORDER BY version DESC LIMIT 1").bind(bookingId).first();
  if (current) {
    const same = (x) => JSON.stringify({ ...x, generated_at: null });
    if (same(JSON.parse(current.snapshot)) === same(snapshot)) {
      return { contractId: current.id, version: current.version, snapshot, unchanged: true };
    }
  }

  const prev = await db.prepare(
    'SELECT MAX(version) AS v FROM contracts WHERE booking_id = ?').bind(bookingId).first();
  const version = (prev && prev.v ? prev.v : 0) + 1;
  const now = nowIso();

  await db.prepare(
    "UPDATE contracts SET status = 'void', voided_at = ? WHERE booking_id = ? AND status NOT IN ('signed', 'void')")
    .bind(now, bookingId).run();
  await db.prepare(
    "UPDATE invoices SET status = 'void', voided_at = ? WHERE booking_id = ? AND status NOT IN ('paid', 'void')")
    .bind(now, bookingId).run();

  const res = await db.prepare(`
    INSERT INTO contracts (booking_id, version, created_at, token, status, snapshot,
                           total, deposit, balance_due_on)
    VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`)
    .bind(bookingId, version, now, newToken(), JSON.stringify(snapshot),
          snapshot.money.total, snapshot.money.deposit, snapshot.money.balance_due_on)
    .run();
  const contractId = res.meta.last_row_id;

  // Invoices. What is owed is the new total less everything already paid.
  const paid = await paidOnBooking(db, bookingId);
  const owed = Math.max(0, snapshot.money.total - paid);
  const depositAmount = Math.min(owed, Math.max(0, snapshot.money.deposit - paid));
  const balanceAmount = owed - depositAmount;
  const ref = bookingRef(bookingId);

  const addInvoice = (kind, amount, dueOn) => db.prepare(`
    INSERT INTO invoices (booking_id, contract_id, number, kind, amount, due_on, token, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`)
    .bind(bookingId, contractId, `${ref}-${kind === 'deposit' ? 'D' : 'B'}${version}`,
          kind, amount, dueOn, newToken(), now)
    .run();

  if (depositAmount > 0) await addInvoice('deposit', depositAmount, null);
  if (balanceAmount > 0) await addInvoice('balance', balanceAmount, snapshot.money.balance_due_on);

  await db.prepare('UPDATE bookings SET updated_at = ? WHERE id = ?').bind(now, bookingId).run();

  return { contractId, version, snapshot };
}

/**
 * The six music packages as the booking form offers them. The form sends the
 * option's text ("Silver, Duo · $1,100"), which names the tier but not whether
 * it is ceremony only, so the coverage comes from here.
 */
export const MUSIC_PACKAGES = [
  { tier: 'Bronze', ensemble: 'Solo', coverage: 'ceremony', price: 55000 },
  { tier: 'Silver', ensemble: 'Duo', coverage: 'ceremony', price: 110000 },
  { tier: 'Gold', ensemble: 'Trio', coverage: 'ceremony', price: 200000 },
  { tier: 'Emerald', ensemble: 'Solo', coverage: 'ceremony and cocktail hour', price: 75000 },
  { tier: 'Sapphire', ensemble: 'Duo', coverage: 'ceremony and cocktail hour', price: 150000 },
  { tier: 'Diamond', ensemble: 'Trio', coverage: 'ceremony and cocktail hour', price: 250000 },
].map((p) => ({ ...p, name: `${p.tier} ${p.ensemble}, ${p.coverage}` }));

/** A form value worth keeping: drops blanks and the placeholders the form sends. */
export function real(v) {
  if (v == null) return null;
  const t = String(v).trim();
  return !t || /^(none|n\/a|not provided|not given|select one|0)$/i.test(t) ? null : t;
}

/** "Silver, Duo · $1,100" -> the package, with the form's price as a fallback. */
export function parseMusic(label, fallbackDollars) {
  const text = real(label);
  if (!text) return null;
  const tier = MUSIC_PACKAGES.find((p) => text.toLowerCase().startsWith(p.tier.toLowerCase()));
  const m = /\$([\d,]+(?:\.\d{1,2})?)/.exec(text);
  const priced = m ? Math.round(Number(m[1].replace(/,/g, '')) * 100) : 0;
  const fallback = Number(fallbackDollars) > 0 && Number(fallbackDollars) < 10000 ? Math.round(Number(fallbackDollars) * 100) : 0;
  return {
    package: tier ? tier.name : text.replace(/\s*[·|]\s*\$.*$/, ''),
    price: priced || fallback || (tier ? tier.price : 0),
  };
}

/**
 * Rental items back out of an inquiry's stored summary.
 *
 * Only the summary the website itself writes (describeQuote: "Brass Candlestick
 * Holders x50: ...", "Wisteria Chandelier x1 at $25.00 = $25.00"), and only an
 * exact catalog name, so nothing is guessed. Anything else is ignored, and the
 * full text stays on the page for Becca to read.
 */
export function cartFromSummary(text, catalog) {
  const byName = new Map();
  for (const it of catalog.items.values()) byName.set(it.name.toLowerCase(), it.slug);
  const cart = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(.+?) x(\d+)(?::| at )/.exec(line);
    if (!m) continue;
    const slug = byName.get(m[1].trim().toLowerCase());
    const qty = Number(m[2]);
    if (slug && qty > 0 && !cart.some((l) => l.slug === slug)) cart.push({ slug, qty });
  }
  return cart;
}

/** The tablescape answers, from the structured fields or the stored message. */
export function tablescapeFrom(payload, message) {
  const pick = (key, label) => {
    const v = payload && typeof payload[key] === 'string' ? real(payload[key]) : null;
    if (v) return v.slice(0, 300);
    const m = new RegExp(`^${label}:\\s*(.+)$`, 'mi').exec(message || '');
    return m ? m[1].trim().slice(0, 300) : null;
  };
  return { guests: pick('ts_guests', 'Guests'), setting: pick('ts_setting', 'Setting'), theme: pick('theme_inspiration', 'Theme inspiration') };
}

/**
 * Everything a booking can take from an inquiry. Shared by the automatic
 * draft and by "Make a booking" on an older inquiry, so both fill the same way.
 *
 * @param row      the inquiry row (as stored)
 * @param payload  the original posted JSON when there is one (structured cart)
 */
export function bookingFromInquiry(row, payload, catalog) {
  const services = String(row.package_type || '').toLowerCase();
  const wants = {
    music: services.includes('music') || !!real(row.music_package),
    rentals: services.includes('rental') || !!real(row.rental_items),
    tablescape: services.includes('tablescape'),
  };

  // The structured cart when the form sent one; otherwise read the summary.
  let cart = [];
  if (payload && Array.isArray(payload.cart)) {
    for (const line of payload.cart.slice(0, 50)) {
      const qty = Number(line && line.qty);
      if (line && catalog.items.has(line.slug) && Number.isInteger(qty) && qty > 0) cart.push({ slug: line.slug, qty });
    }
  }
  if (!cart.length && wants.rentals) cart = cartFromSummary(row.rental_items, catalog);

  const music = wants.music ? parseMusic(row.music_package, payload && payload.music_price) : null;
  const delivery = row.rental_delivery === 'Delivery';
  const ts = wants.tablescape ? tablescapeFrom(payload, row.message) : null;
  const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(row.event_date || '') ? row.event_date : null;

  const notes = [];
  if (wants.tablescape) notes.push('Custom tablescape requested: set the design price.');
  if (delivery && cart.length) notes.push('Delivery requested: set the delivery fee.');
  if (wants.rentals && !cart.length) notes.push('Rentals requested, but the items could not be read: add them from the inquiry text.');

  return {
    client_name: [real(row.first_name), real(row.last_name)].filter(Boolean).join(' ') || 'Unnamed client',
    client_email: real(row.email) || '',
    event_date: eventDate,
    venue_address: real(row.venue_address),
    fulfilment: delivery ? 'delivery' : 'pickup',
    delivery_address: delivery ? (real(row.delivery_address) || real(row.venue_address)) : null,
    music_package: music ? music.package : null,
    music_price: music ? music.price : 0,
    cart,
    window: cart.length ? defaultWindow(eventDate) : { start: null, end: null },
    tablescape: ts,
    notes,
  };
}

export async function insertBooking(db, inquiryId, b, { status, source, notes }) {
  const now = nowIso();
  const res = await db.prepare(`
    INSERT INTO bookings (created_at, updated_at, inquiry_id, client_name, client_email,
                          event_date, venue_address, rental_start, rental_end, fulfilment,
                          delivery_address, music_package, music_price, cart, extras,
                          status, source, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`)
    .bind(now, now, inquiryId, b.client_name, b.client_email, b.event_date, b.venue_address,
          b.window.start, b.window.end, b.fulfilment, b.delivery_address, b.music_package,
          b.music_price, JSON.stringify(b.cart), status, source, notes || null)
    .run();
  return res.meta.last_row_id;
}

/**
 * A website inquiry becomes a booking with draft documents.
 *
 * Called by the inquiry endpoint AFTER the inquiry is stored and the
 * notification sent, in waitUntil: nothing in here may ever cost a lead.
 *
 * The booking lands as status 'new' and every document as a draft. Nothing is
 * sent to the client; Becca reviews it in the console first.
 *
 * @param payload  the parsed JSON the booking form posted
 * @param row      the cleaned inquiry row as stored
 */
export async function draftFromInquiry(db, inquiryId, payload, row) {
  const { catalog } = await loadCatalog(db);
  const b = bookingFromInquiry(row, payload, catalog);
  const bookingId = await insertBooking(db, inquiryId, b, {
    status: 'new', source: 'website',
    notes: [`Drafted automatically from website inquiry ${inquiryId}.`, ...b.notes].join('\n'),
  });

  // Draft the documents when something has a price. A tablescape-only inquiry
  // has none yet, and simply waits for Becca to price it.
  let version = null;
  try {
    version = await generateVersion(db, bookingId);
  } catch (err) {
    console.log('booking', bookingId, 'drafted without documents:', err && err.message);
  }
  return { bookingId, drafted: !!version };
}

/** "Make a booking" on an older inquiry, filled the same way, with documents. */
export async function bookingFromOlderInquiry(db, inquiryId) {
  const row = await db.prepare('SELECT * FROM inquiries WHERE id = ?').bind(inquiryId).first();
  if (!row) return null;
  const { catalog } = await loadCatalog(db);
  const b = bookingFromInquiry(row, null, catalog);
  const bookingId = await insertBooking(db, inquiryId, b, {
    status: 'draft', source: 'website',
    notes: [`Made from website inquiry ${inquiryId}.`, ...b.notes].join('\n'),
  });
  try { await generateVersion(db, bookingId); } catch { /* waits for a price */ }
  return bookingId;
}

/**
 * A booking agreed before the console existed (Justin, 2026-12-31): entered
 * once, already confirmed, with what was agreed and what has been paid.
 *
 * `total` is what the client agreed to, in cents, and wins over today's prices:
 * the difference becomes a line of its own, so an old price is kept without
 * touching the catalog. Money already received is recorded as a paid invoice
 * before the documents are made, so the balance asks only for the rest.
 *
 * Returns { id } or { error, existing } with a message fit to show.
 */
export async function addPastBooking(db, d) {
  const { catalog } = await loadCatalog(db);
  const extras = d.tablescape > 0 ? [{ label: 'Custom tablescape', amount: d.tablescape }] : [];
  const priced = { ...d, event_date: d.event_date, extras };

  let worked = 0;
  if (d.cart.length || d.music_price || extras.length || d.delivery_fee) {
    try {
      worked = buildSnapshot({ ...priced, client_name: d.name }, catalog).money.total;
    } catch (err) {
      return { error: err.message };
    }
  }
  const total = d.total || worked;
  if (!total) return { error: 'Please add the agreed total, or what they booked.' };
  if (d.paid > total) return { error: 'The amount paid is more than the total. Please check both.' };
  if (total !== worked) extras.push({ label: worked ? 'Adjustment to the agreed price' : 'Booking as agreed', amount: total - worked });

  const same = await db.prepare(`SELECT id FROM bookings WHERE status != 'cancelled' AND event_date = ?
      AND (lower(client_name) = lower(?) OR (? != '' AND lower(client_email) = lower(?))) LIMIT 1`)
    .bind(d.event_date, d.name, d.email || '', d.email || '').first();
  if (same) return { error: `${d.name} already has a booking on this date.`, existing: same.id };

  // If they first wrote through the website, keep the two together.
  const inquiry = d.email ? await db.prepare(`SELECT i.id FROM inquiries i LEFT JOIN bookings b ON b.inquiry_id = i.id
      WHERE b.id IS NULL AND lower(i.email) = lower(?) ORDER BY i.id DESC LIMIT 1`).bind(d.email).first() : null;

  const now = nowIso();
  const window = d.cart.length ? defaultWindow(d.event_date) : { start: null, end: null };
  const res = await db.prepare(`
    INSERT INTO bookings (created_at, updated_at, inquiry_id, client_name, client_email, client_phone,
                          event_date, venue_name, rental_start, rental_end, fulfilment, delivery_address,
                          delivery_fee, music_package, music_price, cart, extras, status, source, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'manual', ?)`)
    .bind(now, now, inquiry ? inquiry.id : null, d.name, d.email || '', d.phone || null, d.event_date, d.venue || null,
          window.start, window.end, d.fulfilment, d.fulfilment === 'delivery' ? d.venue || null : null, d.delivery_fee,
          d.music_package || null, d.music_price, JSON.stringify(d.cart), JSON.stringify(extras),
          ['Booked before the dashboard, added by hand.', d.notes].filter(Boolean).join('\n'))
    .run();
  const id = res.meta.last_row_id;

  if (d.paid > 0) {
    await db.prepare(`INSERT INTO invoices (booking_id, number, kind, amount, token, status, created_at, paid_at, paid_method)
        VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?)`)
      .bind(id, `${bookingRef(id)}-P1`, d.paid < total ? 'deposit' : 'balance', d.paid, newToken(), now,
            d.paid_on ? `${d.paid_on}T12:00:00.000Z` : now, PAY_METHODS.includes(d.paid_method) ? d.paid_method : 'Other')
      .run();
  }
  const { contractId } = await generateVersion(db, id);
  // Its page is drawn from the version, which did not exist a moment ago.
  await db.prepare('UPDATE invoices SET contract_id = ? WHERE booking_id = ? AND contract_id IS NULL').bind(contractId, id).run();
  return { id };
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Record a client's signature against the exact snapshot they were shown.
 *
 * What ESIGN and Tennessee's UETA care about is intent, attribution and an
 * unalterable record of what was signed: the typed name, the ticked intent box,
 * and the SHA-256 of the frozen snapshot stored beside them.
 *
 * Returns { ok: true } or { ok: false, error } with a message fit to show the
 * client. Refuses a draft, a void or an already signed version, and any
 * agreement whose terms were still placeholders when it was generated.
 */
export async function signContract(db, token, { typedName, agree, ipHash, userAgent }) {
  const c = await db.prepare('SELECT * FROM contracts WHERE token = ?').bind(token).first();
  if (!c) return { ok: false, error: 'This agreement could not be found.' };
  if (c.status === 'signed') return { ok: false, error: 'This agreement is already signed.' };
  if (c.status === 'void') return { ok: false, error: 'This version has been replaced. Please use the newest link we sent you.' };
  if (c.status === 'draft') return { ok: false, error: 'This agreement has not been sent for signing yet.' };

  const snapshot = JSON.parse(c.snapshot);
  if (!snapshot.policy || snapshot.policy.confirmed !== true) {
    return { ok: false, error: 'This agreement is not ready to sign yet. Please get in touch with us.' };
  }

  const name = String(typedName || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (name.length < 2) return { ok: false, error: 'Please type your full name to sign.' };
  if (!agree) return { ok: false, error: 'Please tick the box to confirm you agree and that your typed name is your signature.' };

  const now = nowIso();
  // The status guard in the WHERE makes a double submit sign once.
  const upd = await db.prepare(
    "UPDATE contracts SET status = 'signed', signed_at = ? WHERE id = ? AND status IN ('sent', 'viewed')")
    .bind(now, c.id).run();
  if (!upd.meta || !upd.meta.changes) return { ok: false, error: 'This agreement is already signed.' };

  await db.prepare(`
    INSERT INTO signatures (contract_id, signed_at, party, typed_name, email, intent_affirmed,
                            snapshot_sha256, ip_hash, user_agent)
    VALUES (?, ?, 'client', ?, ?, 1, ?, ?, ?)`)
    .bind(c.id, now, name, snapshot.client.email || null, await sha256Hex(c.snapshot),
          ipHash || null, userAgent ? String(userAgent).slice(0, 300) : null)
    .run();

  // A signed agreement confirms the booking. Payment stays separate.
  await db.prepare(
    "UPDATE bookings SET status = 'confirmed', updated_at = ? WHERE id = ? AND status != 'cancelled'")
    .bind(now, c.booking_id).run();

  return { ok: true, contract: c, snapshot, name, signedAt: now };
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export const PAY_METHODS = ['Venmo', 'Zelle', 'Cash', 'Check', 'Other'];

export async function markInvoicePaid(db, invoiceId, { method, note, paidOn }) {
  const m = PAY_METHODS.includes(method) ? method : 'Other';
  const when = /^\d{4}-\d{2}-\d{2}$/.test(paidOn || '') ? `${paidOn}T12:00:00.000Z` : nowIso();
  const r = await db.prepare(`
    UPDATE invoices SET status = 'paid', paid_at = ?, paid_method = ?, paid_note = ?
     WHERE id = ? AND status != 'void'`)
    .bind(when, m, note ? String(note).slice(0, 300) : null, invoiceId).run();
  return !!(r.meta && r.meta.changes);
}

export async function markInvoiceUnpaid(db, invoiceId) {
  await db.prepare(`
    UPDATE invoices SET status = CASE WHEN sent_at IS NULL THEN 'draft' ELSE 'sent' END,
           paid_at = NULL, paid_method = NULL, paid_note = NULL
     WHERE id = ? AND status = 'paid'`).bind(invoiceId).run();
}

// ---------------------------------------------------------------------------
// Inventory holds
// ---------------------------------------------------------------------------
// A booking holds its cart for its rental window, widened by each item's own
// turnaround (buffer_before_days / buffer_after_days). Two bookings collide on
// an item when their widened windows overlap and their quantities together
// exceed what Becca owns.
//
// Confirmed bookings HOLD. New and draft bookings are shown as PENDING: they
// are offers, not commitments, and counting them as holds would make a stale
// inquiry block a real booking.

const DAY = 86400000;

function windowOf(b) {
  if (b.rental_start && b.rental_end) return { start: Date.parse(b.rental_start), end: Date.parse(b.rental_end) };
  const w = defaultWindow(b.event_date);
  return w.start ? { start: Date.parse(w.start), end: Date.parse(w.end) } : null;
}

/** Every live booking's cart with its window, newest event last. */
export async function bookingHolds(db, { fromIso } = {}) {
  const rows = await db.prepare(`
    SELECT id, client_name, event_date, rental_start, rental_end, status, cart
      FROM bookings
     WHERE status IN ('new', 'draft', 'confirmed') AND cart != '[]'
     ORDER BY COALESCE(event_date, '9999')`).all();
  const from = fromIso ? Date.parse(fromIso) : null;
  const out = [];
  for (const b of rows.results) {
    const w = windowOf(b);
    if (!w) continue;
    if (from != null && w.end < from) continue;
    let cart;
    try { cart = JSON.parse(b.cart); } catch { continue; }
    out.push({ ...b, cart, window: w, holds: b.status === 'confirmed' });
  }
  return out;
}

/**
 * The items this booking would double-book against confirmed bookings, and
 * the pending ones it overlaps with. [{slug, name, owned, wanted, held, pending, others}]
 */
export async function conflictsFor(db, booking, itemRows) {
  const w = windowOf(booking);
  let cart;
  try { cart = typeof booking.cart === 'string' ? JSON.parse(booking.cart) : booking.cart; } catch { cart = []; }
  if (!w || !cart.length) return [];

  const items = new Map(itemRows.map((i) => [i.slug, i]));
  const others = (await bookingHolds(db)).filter((b) => b.id !== booking.id);
  const out = [];

  for (const line of cart) {
    const item = items.get(line.slug);
    if (!item) continue;
    const before = (item.buffer_before_days || 0) * DAY;
    const after = (item.buffer_after_days || 0) * DAY;
    let held = 0;
    let pending = 0;
    const names = [];
    for (const o of others) {
      const q = (o.cart.find((l) => l.slug === line.slug) || {}).qty || 0;
      if (!q) continue;
      // Each booking's hold is its window widened by the item's turnaround.
      const overlap = w.start - before < o.window.end + after && o.window.start - before < w.end + after;
      if (!overlap) continue;
      if (o.holds) held += q; else pending += q;
      names.push(`${o.client_name} (${o.status})`);
    }
    if (held + line.qty > item.total_qty || pending > 0) {
      out.push({
        slug: line.slug, name: item.name, owned: item.total_qty, wanted: line.qty,
        held, pending, short: held + line.qty > item.total_qty, others: names,
      });
    }
  }
  return out;
}

/** The amount and wording Becca sees in a compose window, kept short. */
export function composeEmail(kind, { name, link, snapshot, invoice, reference }) {
  const first = String(name || '').split(' ')[0] || 'there';
  const when = snapshot && snapshot.event && snapshot.event.date
    ? new Date(snapshot.event.date + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : 'your event';
  if (kind === 'quote') {
    return {
      subject: `Your quote for ${when}`,
      body: `Hi ${first},\n\nThank you for reaching out! Here is your quote for ${when}:\n\n${link}\n\nIt comes to ${dollars(snapshot.money.total)}. If it looks right, just reply and I will send the agreement over. If anything needs changing, tell me and I will update it.\n\nBecca\nAugustine Music & Events`,
    };
  }
  if (kind === 'contract') {
    return {
      subject: `Your agreement for ${when}`,
      body: `Hi ${first},\n\nHere is the agreement for ${when}. You can read and sign it here:\n\n${link}\n\nThe total is ${dollars(snapshot.money.total)}, with a ${dollars(snapshot.money.deposit)} deposit to hold the date. Let me know if anything looks off.\n\nBecca\nAugustine Music & Events`,
    };
  }
  return {
    subject: `Invoice ${invoice.number} for ${when}`,
    body: `Hi ${first},\n\nHere is your ${invoice.kind === 'deposit' ? 'deposit' : 'balance'} invoice for ${when} (${dollars(invoice.amount)}):\n\n${link}\n\nPayment details are on the invoice. Thank you!\n\nBecca\nAugustine Music & Events`,
  };
}

/** Opens Becca's own Gmail with the email written and addressed. */
export function gmailComposeUrl({ to, subject, body, from }) {
  const q = new URLSearchParams({ view: 'cm', fs: '1', to: to || '', su: subject, body });
  if (from) q.set('authuser', from);
  return `https://mail.google.com/mail/?${q.toString()}`;
}

export { POLICY };
