/**
 * The admin console, and the client's own document pages.
 *
 * Becca's view of the business: new inquiries (each already drafted into a
 * quote, agreement and invoices), bookings, money owed, and the inventory.
 * Server rendered HTML with ordinary form posts. No framework, no build step,
 * no client state, in keeping with the rest of this repo.
 *
 *   /admin*      behind Cloudflare Access, and verified again here (access.js)
 *   /q/<token>   a client's quote
 *   /c/<token>   a client's agreement, which they sign on the page
 *   /i/<token>   a client's invoice
 *
 * The three client pages use an unguessable token as the credential, on
 * purpose: each addresses one record, the link is already in the client's
 * inbox, and asking a couple to make an account to read their own agreement is
 * friction for no security. The console lists everyone and gets Access.
 *
 * Business rules live in src/documents.js. This file is pages and form posts.
 */

import { requireAccess } from './access.js';
import {
  renderSnapshot, renderQuote, renderInvoice, dollars, prettyDate, prettyMoment, esc,
} from './contract.js';
import { POLICY } from './policy.js';
import {
  nowIso, bookingRef, loadCatalog, generateVersion, signContract, markInvoicePaid,
  markInvoiceUnpaid, paidOnBooking, bookingHolds, conflictsFor, composeEmail,
  gmailComposeUrl, PAY_METHODS,
} from './documents.js';
import { hashIp } from './guards.js';
import { notifyOwners } from './email.js';

// Becca sends from her own Gmail. authuser picks that account when the browser
// is signed in to more than one.
const SEND_FROM = 'raugustinemusic@gmail.com';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Nothing here should ever be cached by a shared cache or indexed. All of
      // it carries personal data.
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      // same-origin, not no-referrer: under no-referrer Chrome sends the
      // Origin of a form post as "null", which the check below must refuse.
      // same-origin still sends nothing to any other site (Gmail included).
      'referrer-policy': 'same-origin',
    },
  });
}

const redirect = (to, flash) =>
  new Response(null, {
    status: 303,
    headers: { location: flash ? `${to}${to.includes('?') ? '&' : '?'}m=${encodeURIComponent(flash)}` : to },
  });

/**
 * Rejects a cross site form post.
 *
 * The Access cookie rides along on a cross origin POST, so Access alone does
 * not stop another page submitting a form at this console on Becca's behalf.
 * Checking the Origin header is the simple, dependency free answer. The client
 * signing form goes through it too.
 */
function sameOrigin(request) {
  const origin = request.headers.get('origin');
  // A browser sends Origin "null" for some same-site posts (a privacy
  // referrer policy, a page opened from a file). Fall back to Sec-Fetch-Site,
  // which the browser sets itself and a page cannot forge.
  const site = request.headers.get('sec-fetch-site');
  // "null" is also what a sandboxed frame on another site sends, so here the
  // browser has to say same-origin positively.
  if (origin === 'null') return site === 'same-origin';
  if (!origin) return !site || site === 'same-origin' || site === 'none';
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

async function form(request) {
  return new URLSearchParams(await request.text());
}

const int = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : fallback;
};

/** "12.50" in a form field becomes 1250 cents. Never a float in the database. */
const centsFromDollars = (v, { allowNegative = false } = {}) => {
  const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) return 0;
  if (n < 0 && !allowNegative) return 0;
  return Math.round(n * 100);
};

const fullName = (r) => [r.first_name, r.last_name].filter(Boolean).join(' ') || 'No name';
const shortDate = (iso) => (iso ? prettyDate(iso.slice(0, 10)) : '');

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const CSS = `
  :root{--green:#4a5e40;--green-dark:#2e3b28;--cream:#f5f2ec;--text:#2c2c2c;
        --muted:#5a5a5a;--rule:#e2ded4;--warn:#8a6d0b;--bad:#a33}
  *{box-sizing:border-box}
  body{margin:0;background:var(--cream);color:var(--text);font-size:15px;line-height:1.6;
    font-family:'Jost',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
  header{background:var(--green-dark);color:#fff;padding:14px clamp(16px,4vw,32px);
    display:flex;flex-wrap:wrap;gap:10px 22px;align-items:center}
  header .brand{font-family:'Italiana',Georgia,serif;font-size:22px;color:#fff;text-decoration:none}
  header nav{display:flex;gap:18px;flex-wrap:wrap}
  header nav a{color:#dfe6da;text-decoration:none;font-size:14px}
  header nav a:hover,header nav a[aria-current]{color:#fff;text-decoration:underline;text-underline-offset:4px}
  header .who{margin-left:auto;font-size:12px;opacity:.7}
  main{max-width:1080px;margin:0 auto;padding:clamp(16px,4vw,32px)}
  h1{font-family:'Italiana',Georgia,serif;font-weight:400;font-size:32px;
     margin:0 0 4px;font-variant-numeric:lining-nums;line-height:1.15}
  h2{font-family:'Italiana',Georgia,serif;font-weight:400;font-size:23px;margin:30px 0 10px}
  h3{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);font-weight:600;margin:18px 0 8px}
  .card{background:#fff;border:1px solid var(--rule);border-radius:6px;padding:clamp(14px,3vw,22px);margin-bottom:16px}
  .card > h2:first-child{margin-top:0}
  .scroll{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th{text-align:left;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);
     font-weight:600;border-bottom:1px solid var(--rule);padding:0 12px 8px 0;white-space:nowrap}
  td{padding:10px 12px 10px 0;border-bottom:1px solid #f2efe8;vertical-align:top}
  td.num,th.num{text-align:right;padding-right:0;font-variant-numeric:tabular-nums lining-nums;white-space:nowrap}
  td.act{text-align:right;padding-right:0;white-space:nowrap}
  tr:last-child td{border-bottom:none}
  .pill{display:inline-block;font-size:11px;letter-spacing:.06em;text-transform:uppercase;
    font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
  .pill.draft,.pill.new{color:var(--warn)}.pill.sent{color:#2a6091}.pill.viewed{color:#6b4fa3}
  .pill.signed,.pill.paid,.pill.confirmed{color:var(--green)}
  .pill.void,.pill.cancelled,.pill.overdue{color:var(--bad)}
  .btn{display:inline-block;appearance:none;border:1px solid var(--green-dark);
    background:var(--green-dark);color:#fff;font:inherit;font-size:14px;padding:8px 16px;
    border-radius:4px;cursor:pointer;text-decoration:none;line-height:1.2}
  .btn:hover{background:var(--green);border-color:var(--green)}
  .btn.ghost{background:transparent;color:var(--green-dark)}
  .btn.ghost:hover{background:#fff;color:var(--green-dark);border-color:var(--green-dark)}
  .btn.small{font-size:13px;padding:5px 11px}
  .btn[disabled]{opacity:.45;cursor:not-allowed}
  .row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  form.inline{display:inline}
  label{display:block;font-size:12px;letter-spacing:.08em;text-transform:uppercase;
    color:var(--muted);font-weight:600;margin:14px 0 4px}
  input,select,textarea{width:100%;font:inherit;font-size:15px;padding:8px 10px;
    border:1px solid #cfcabd;border-radius:4px;background:#fff;color:inherit}
  input:focus,select:focus,textarea:focus{outline:2px solid var(--green);outline-offset:1px;border-color:var(--green)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:0 20px}
  .flash{background:#eef4ea;border:1px solid #c8d9bf;border-left:4px solid var(--green);
    padding:12px 16px;margin-bottom:16px;font-size:14px;border-radius:4px}
  .warn{background:#fdf6e3;border:1px solid #e5d5a8;border-left:4px solid #c9a227;
    padding:12px 16px;margin-bottom:16px;font-size:14px;border-radius:4px}
  .warn strong{color:var(--warn)}
  .bad{background:#fbeeee;border:1px solid #e8c4c4;border-left:4px solid var(--bad);
    padding:12px 16px;margin-bottom:16px;font-size:14px;border-radius:4px}
  .sub{font-size:13px;color:var(--muted)}
  .empty{color:var(--muted);padding:18px 0;text-align:center}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:18px 0}
  .stat{background:#fff;border:1px solid var(--rule);border-radius:6px;padding:14px 16px}
  .stat b{display:block;font-size:24px;font-weight:500;font-variant-numeric:lining-nums}
  .stat span{font-size:12px;color:var(--muted);letter-spacing:.06em;text-transform:uppercase}
  .doc{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;padding:12px 0;border-bottom:1px solid #f2efe8}
  .doc:last-child{border-bottom:none}
  .doc .name{flex:1 1 200px;min-width:0}
  details.pay summary{cursor:pointer;list-style:none;display:inline-block}
  details.pay summary::-webkit-details-marker{display:none}
  details.pay[open]{flex-basis:100%}
  details.pay .payform{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin-top:10px}
  details.pay .payform > *{flex:1 1 130px}
  details.pay label{margin-top:0}
  a{color:var(--green)}
  code{background:#f2efe8;padding:1px 5px;border-radius:2px;font-size:13px;word-break:break-all}
  .qty{width:90px;text-align:right}
  @media (max-width:620px){
    header .who{width:100%;margin-left:0}
    td,th{padding-right:8px}
    .hide-sm{display:none}
  }
`;

function layout({ title, who, flash, body, active }) {
  const nav = [['/admin', 'Home'], ['/admin/bookings', 'Bookings'], ['/admin/invoices', 'Invoices'],
    ['/admin/inventory', 'Inventory']]
    .map(([href, label]) =>
      `<a href="${href}"${active === href ? ' aria-current="page"' : ''}>${label}</a>`)
    .join('');

  return html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)} | Augustine admin</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Italiana&family=Jost:wght@300;400;500;600&display=swap">
<style>${CSS}</style>
</head>
<body>
<header>
  <a class="brand" href="/admin">Augustine</a>
  <nav>${nav}</nav>
  <span class="who">${esc(who || '')}</span>
</header>
<main>
  ${flash ? `<div class="flash" role="status">${esc(flash)}</div>` : ''}
  ${POLICY.confirmed ? '' : `<div class="warn">
    <strong>Contract terms are not confirmed yet.</strong>
    The deposit, balance timing, cancellation refunds and payment details are
    placeholders. Quotes can be sent; agreements and invoices stay drafts until
    those terms are agreed.
  </div>`}
  ${body}
</main>
</body>
</html>`);
}

const pill = (status) => `<span class="pill ${esc(status)}">${esc(status)}</span>`;
const notFound = (what) => html(`<h1>No such ${esc(what)}</h1><p><a href="/admin">Back to the console</a></p>`, 404);

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

async function home(env, who, flash) {
  const db = env.augustine_inquiries;
  const today = nowIso().slice(0, 10);

  const [fresh, upcoming, money, orphans] = await Promise.all([
    db.prepare(`
      SELECT b.*, i.package_type,
             (SELECT total FROM contracts c WHERE c.booking_id = b.id ORDER BY version DESC LIMIT 1) AS total
        FROM bookings b LEFT JOIN inquiries i ON i.id = b.inquiry_id
       WHERE b.status = 'new'
       ORDER BY b.created_at DESC LIMIT 50`).all(),
    db.prepare(`
      SELECT b.*,
             (SELECT c.status FROM contracts c WHERE c.booking_id = b.id ORDER BY version DESC LIMIT 1) AS contract_status,
             (SELECT c.total FROM contracts c WHERE c.booking_id = b.id ORDER BY version DESC LIMIT 1) AS total,
             (SELECT COALESCE(SUM(amount),0) FROM invoices v WHERE v.booking_id = b.id AND v.status = 'paid') AS paid
        FROM bookings b
       WHERE b.status IN ('draft','confirmed') AND (b.event_date IS NULL OR b.event_date >= ?)
       ORDER BY COALESCE(b.event_date, '9999') ASC LIMIT 100`).bind(today).all(),
    db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status IN ('sent','viewed') THEN amount END),0) AS outstanding,
        COALESCE(SUM(CASE WHEN status IN ('sent','viewed') AND due_on IS NOT NULL AND due_on < ? THEN amount END),0) AS overdue,
        COALESCE(SUM(CASE WHEN status = 'paid' AND substr(paid_at,1,4) = ? THEN amount END),0) AS paid_year
      FROM invoices`).bind(today, today.slice(0, 4)).first(),
    db.prepare(`
      SELECT i.* FROM inquiries i LEFT JOIN bookings b ON b.inquiry_id = i.id
       WHERE b.id IS NULL ORDER BY i.received_at DESC LIMIT 20`).all(),
  ]);

  const freshRows = fresh.results.map((b) => `
    <tr>
      <td><a href="/admin/bookings/${b.id}">${esc(b.client_name)}</a>
          <div class="sub">${esc(b.client_email)}</div></td>
      <td>${esc(prettyDate(b.event_date) || 'No date')}</td>
      <td class="hide-sm">${esc(b.package_type || '')}</td>
      <td class="num">${b.total != null ? dollars(b.total) : '<span class="sub">needs a price</span>'}</td>
      <td class="act"><a class="btn small" href="/admin/bookings/${b.id}">Review</a></td>
    </tr>`).join('');

  const upRows = upcoming.results.map((b) => `
    <tr>
      <td><a href="/admin/bookings/${b.id}">${esc(b.client_name)}</a>
          <div class="sub">${bookingRef(b.id)}</div></td>
      <td>${esc(prettyDate(b.event_date) || 'No date')}</td>
      <td>${pill(b.status)} ${b.contract_status ? `<span class="sub">agreement</span> ${pill(b.contract_status)}` : ''}</td>
      <td class="num">${b.total != null ? `${dollars(b.paid)} <span class="sub">of</span> ${dollars(b.total)}` : ''}</td>
    </tr>`).join('');

  const orphanRows = orphans.results.map((r) => `
    <tr>
      <td>${esc(fullName(r))}<div class="sub">${esc(r.email || 'No email')}</div></td>
      <td>${esc(prettyDate(r.event_date) || r.event_date || 'No date')}</td>
      <td class="hide-sm">${esc(r.package_type || '')}</td>
      <td class="act">
        <form method="post" action="/admin/bookings/new" class="inline">
          <input type="hidden" name="inquiry_id" value="${r.id}">
          <button class="btn small ghost" type="submit">Make a booking</button>
        </form>
      </td>
    </tr>`).join('');

  return layout({
    title: 'Home', who, flash, active: '/admin',
    body: `
    <h1>Hello${who && /becca|raugustine/i.test(who) ? ', Becca' : ''}</h1>
    <p class="sub">New inquiries arrive here already priced, with a draft quote, agreement and invoices. Read them, adjust anything, then send.</p>

    <div class="stats">
      <div class="stat"><b>${fresh.results.length}</b><span>New to review</span></div>
      <div class="stat"><b>${upcoming.results.length}</b><span>Upcoming bookings</span></div>
      <div class="stat"><b>${dollars(money.outstanding)}</b><span>Invoiced, not paid</span></div>
      <div class="stat"><b>${dollars(money.paid_year)}</b><span>Paid this year</span></div>
    </div>
    ${money.overdue ? `<div class="bad"><strong>${dollars(money.overdue)} is overdue.</strong> <a href="/admin/invoices">See invoices</a></div>` : ''}

    <h2>New inquiries</h2>
    <div class="card">
      ${fresh.results.length ? `<div class="scroll"><table>
        <thead><tr><th>Who</th><th>Event</th><th class="hide-sm">Wants</th><th class="num">Quote</th><th></th></tr></thead>
        <tbody>${freshRows}</tbody></table></div>`
        : '<div class="empty">Nothing new. Every inquiry has been reviewed.</div>'}
    </div>

    <h2>Coming up</h2>
    <div class="card">
      ${upcoming.results.length ? `<div class="scroll"><table>
        <thead><tr><th>Client</th><th>Event</th><th>Status</th><th class="num">Paid</th></tr></thead>
        <tbody>${upRows}</tbody></table></div>`
        : '<div class="empty">No upcoming bookings yet.</div>'}
      <p style="margin:14px 0 0"><form method="post" action="/admin/bookings/new" class="inline">
        <button class="btn small ghost" type="submit">Start a booking by hand</button></form>
        <span class="sub">&nbsp;For a phone call or a referral, with no website inquiry behind it.</span></p>
    </div>

    ${orphans.results.length ? `
    <h2>Older inquiries</h2>
    <div class="card">
      <p class="sub" style="margin-top:0">Inquiries from before this console existed, or ones that could not be drafted. Make a booking from any you want to take.</p>
      <div class="scroll"><table>
        <thead><tr><th>Who</th><th>Event</th><th class="hide-sm">Wants</th><th></th></tr></thead>
        <tbody>${orphanRows}</tbody></table></div>
    </div>` : ''}`,
  });
}

// ---------------------------------------------------------------------------
// Bookings list
// ---------------------------------------------------------------------------

async function bookingList(env, who, flash, show) {
  const db = env.augustine_inquiries;
  const where = show === 'all' ? '1=1'
    : show === 'past' ? "b.event_date < date('now')"
      : "b.status != 'cancelled' AND (b.event_date IS NULL OR b.event_date >= date('now'))";
  const rows = await db.prepare(`
    SELECT b.*,
           (SELECT c.total FROM contracts c WHERE c.booking_id = b.id ORDER BY version DESC LIMIT 1) AS total,
           (SELECT COALESCE(SUM(amount),0) FROM invoices v WHERE v.booking_id = b.id AND v.status = 'paid') AS paid
      FROM bookings b WHERE ${where}
     ORDER BY COALESCE(b.event_date, '9999') ${show === 'past' ? 'DESC' : 'ASC'} LIMIT 300`).all();

  const tabs = [['upcoming', 'Upcoming'], ['past', 'Past'], ['all', 'Everything']]
    .map(([k, l]) => `<a class="btn small ${show === k ? '' : 'ghost'}" href="/admin/bookings?show=${k}">${l}</a>`).join(' ');

  const body = rows.results.map((b) => `
    <tr>
      <td><a href="/admin/bookings/${b.id}">${esc(b.client_name)}</a><div class="sub">${bookingRef(b.id)}</div></td>
      <td>${esc(prettyDate(b.event_date) || 'No date')}</td>
      <td>${pill(b.status)}</td>
      <td class="num">${b.total != null ? `${dollars(b.paid)} <span class="sub">of</span> ${dollars(b.total)}` : '<span class="sub">no price</span>'}</td>
    </tr>`).join('');

  return layout({
    title: 'Bookings', who, flash, active: '/admin/bookings',
    body: `
    <h1>Bookings</h1>
    <div class="row" style="margin:12px 0 16px">${tabs}</div>
    <div class="card">
      ${rows.results.length ? `<div class="scroll"><table>
        <thead><tr><th>Client</th><th>Event</th><th>Status</th><th class="num">Paid</th></tr></thead>
        <tbody>${body}</tbody></table></div>` : '<div class="empty">None here.</div>'}
    </div>`,
  });
}

// ---------------------------------------------------------------------------
// Booking detail
// ---------------------------------------------------------------------------

function sendButton(kind, id, label, enabled, why) {
  return `<form method="post" action="/admin/send/${kind}/${id}" class="inline" target="_blank">
      <button class="btn small" type="submit"${enabled ? '' : ` disabled title="${esc(why)}"`}>${label}</button>
    </form>`;
}

function docsCard(booking, contract, invoices, origin) {
  if (!contract) {
    return `<div class="card">
      <h2>Quote, agreement and invoices</h2>
      <p class="sub">None yet. Nothing on this booking has a price. Add rental items, a music price
        or a line such as the tablescape design fee below, save, then make the documents.</p>
      <form method="post" action="/admin/bookings/${booking.id}/generate">
        <button class="btn" type="submit">Make the documents</button>
      </form>
    </div>`;
  }

  const confirmed = POLICY.confirmed;
  const blocked = 'Waiting on the deposit and cancellation terms';
  const qStatus = contract.status === 'void' ? 'void' : contract.quote_viewed_at ? 'viewed' : contract.quote_sent_at ? 'sent' : 'draft';

  const invRows = invoices.map((v) => `
    <div class="doc">
      <div class="name"><b>${v.kind === 'deposit' ? 'Deposit invoice' : 'Balance invoice'}</b> ${pill(v.status)}
        <div class="sub">${esc(v.number)} &middot; ${dollars(v.amount)} &middot; ${v.status === 'paid'
          ? `paid ${esc(shortDate(v.paid_at))}${v.paid_method ? ' by ' + esc(v.paid_method) : ''}`
          : v.due_on ? 'due ' + esc(prettyDate(v.due_on)) : 'due on signing'}</div></div>
      <a class="btn small ghost" href="/admin/preview/invoice/${v.id}" target="_blank">Open</a>
      ${v.status !== 'paid' && v.status !== 'void' ? `
      ${sendButton('invoice', v.id, v.sent_at ? 'Email again' : 'Email to client', confirmed, blocked)}
      <details class="pay">
        <summary class="btn small ghost">Mark paid</summary>
        <form method="post" action="/admin/invoices/${v.id}/paid" class="payform">
          <div><label for="pm${v.id}">How</label><select id="pm${v.id}" name="method">${PAY_METHODS.map((m) => `<option>${m}</option>`).join('')}</select></div>
          <div><label for="pd${v.id}">Date</label><input id="pd${v.id}" name="paid_on" type="date" value="${nowIso().slice(0, 10)}"></div>
          <div><label for="pn${v.id}">Note</label><input id="pn${v.id}" name="note" placeholder="optional"></div>
          <div><button class="btn small" type="submit">Save payment</button></div>
        </form>
      </details>` : v.status === 'paid' ? `
      <form method="post" action="/admin/invoices/${v.id}/unpaid" class="inline">
        <button class="btn small ghost" type="submit">Undo payment</button></form>` : ''}
    </div>`).join('');

  const quoteLink = `${origin}/q/${contract.token}`;
  const contractLink = `${origin}/c/${contract.token}`;

  return `<div class="card">
    <h2>Quote, agreement and invoices</h2>
    <p class="sub" style="margin-top:0">Version ${contract.version}, made ${esc(shortDate(contract.created_at))}.
      Total <b>${dollars(contract.total)}</b>. Prices are frozen in these documents; if you change
      the booking below, make a new version.</p>

    <div class="doc">
      <div class="name"><b>Quote</b> ${pill(qStatus)}
        <div class="sub">What it comes to, without the terms.</div></div>
      <a class="btn small ghost" href="/admin/preview/quote/${contract.id}" target="_blank">Open</a>
      ${contract.status !== 'void' ? sendButton('quote', contract.id, contract.quote_sent_at ? 'Email again' : 'Email to client', true, '') : ''}
    </div>

    <div class="doc">
      <div class="name"><b>Agreement</b> ${pill(contract.status)}
        <div class="sub">${contract.status === 'signed'
          ? `Signed ${esc(prettyMoment(contract.signed_at))}`
          : 'The client reads and signs it on the page.'}</div></div>
      <a class="btn small ghost" href="/admin/preview/contract/${contract.id}" target="_blank">Open</a>
      ${contract.status !== 'void' && contract.status !== 'signed'
        ? sendButton('contract', contract.id, contract.sent_at ? 'Email again' : 'Email to client', confirmed, blocked) : ''}
    </div>

    ${invRows || '<div class="doc"><div class="name sub">No invoices: everything is already paid.</div></div>'}

    <div class="row" style="margin-top:16px">
      <form method="post" action="/admin/bookings/${booking.id}/generate" class="inline">
        <button class="btn ghost" type="submit">Make a new version from the booking</button>
      </form>
    </div>
    <p class="sub" style="margin-bottom:0">Client links, if you want to paste one somewhere yourself:
      quote <code>${esc(quoteLink)}</code>, agreement <code>${esc(contractLink)}</code>.</p>
  </div>`;
}

async function bookingDetail(env, id, who, flash, origin) {
  const db = env.augustine_inquiries;
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
  if (!booking) return notFound('booking');

  const [{ itemRows }, contract, inquiry] = await Promise.all([
    loadCatalog(db),
    db.prepare('SELECT * FROM contracts WHERE booking_id = ? ORDER BY version DESC LIMIT 1').bind(id).first(),
    booking.inquiry_id
      ? db.prepare('SELECT * FROM inquiries WHERE id = ?').bind(booking.inquiry_id).first()
      : Promise.resolve(null),
  ]);
  const invoices = contract
    ? (await db.prepare(`SELECT * FROM invoices WHERE booking_id = ? AND (contract_id = ? OR status = 'paid')
        ORDER BY CASE kind WHEN 'deposit' THEN 0 ELSE 1 END, id`).bind(id, contract.id).all()).results
    : [];
  const conflicts = await conflictsFor(db, booking, itemRows);

  const cart = new Map();
  for (const line of JSON.parse(booking.cart || '[]')) cart.set(line.slug, line.qty);
  const extras = JSON.parse(booking.extras || '[]');

  // One row per catalog item with a quantity box. Unlisted items are included
  // and marked, because a bundle can contain one.
  let lastCategory = null;
  const itemFields = itemRows.map((it) => {
    const heading = it.category !== lastCategory
      ? `<tr><td colspan="3"><h3 style="margin:10px 0 0">${esc(it.category)}</h3></td></tr>` : '';
    lastCategory = it.category;
    return `${heading}
    <tr>
      <td>${esc(it.name)}${it.listed ? '' : ' <span class="sub">(package only)</span>'}
        <div class="sub">${dollars(it.unit_price)} each${it.min_qty > 1 ? `, minimum ${it.min_qty}` : ''}${it.delivery_only ? ', delivery only' : ''}</div></td>
      <td class="num sub hide-sm">${it.total_qty} owned</td>
      <td class="num"><input class="qty" type="number" name="qty_${esc(it.slug)}" min="0" max="${it.total_qty}"
             value="${cart.get(it.slug) || 0}" aria-label="${esc(it.name)} quantity"></td>
    </tr>`;
  }).join('');

  // Extra lines: what is there plus three blank rows to add more.
  const extraRows = [...extras, {}, {}, {}].map((e, i) => `
    <div class="grid" style="grid-template-columns:2fr 1fr">
      <div><label for="xl${i}">${i === 0 ? 'Description' : '&nbsp;'}</label>
        <input id="xl${i}" name="extra_label" value="${esc(e.label || '')}" placeholder="${i === 0 ? 'Custom tablescape design' : ''}"></div>
      <div><label for="xa${i}">${i === 0 ? 'Amount' : '&nbsp;'}</label>
        <input id="xa${i}" name="extra_amount" inputmode="decimal" value="${e.amount != null ? (e.amount / 100).toFixed(2) : ''}" placeholder="${i === 0 ? '500.00' : ''}"></div>
    </div>`).join('');

  const f = (name, label, value, type = 'text', extra = '') =>
    `<div><label for="${name}">${label}</label>
     <input id="${name}" name="${name}" type="${type}" value="${esc(value == null ? '' : value)}" ${extra}></div>`;

  const conflictBox = conflicts.length ? `<div class="${conflicts.some((c) => c.short) ? 'bad' : 'warn'}">
      <strong>Inventory overlap on these dates.</strong>
      <ul style="margin:6px 0 0;padding-left:20px">${conflicts.map((c) => `<li>${esc(c.name)}: this booking wants ${c.wanted}, you own ${c.owned}.
        ${c.held ? `${c.held} already held by confirmed bookings.` : ''}
        ${c.pending ? `${c.pending} in bookings not yet confirmed.` : ''}
        <span class="sub">(${esc(c.others.join(', '))})</span></li>`).join('')}</ul>
    </div>` : '';

  return layout({
    title: booking.client_name, who, flash, active: '/admin/bookings',
    body: `
    <p class="sub" style="margin:0 0 4px"><a href="/admin">Home</a> / ${bookingRef(booking.id)}</p>
    <h1>${esc(booking.client_name)}</h1>
    <p class="sub">${esc(booking.client_email || 'no email')} &middot; ${esc(prettyDate(booking.event_date) || 'no date set')} &middot; ${pill(booking.status)}
      ${booking.source === 'website' ? ' &middot; from the website' : ''}</p>

    ${booking.status === 'new' ? `<div class="warn"><strong>Drafted automatically.</strong>
      Check the prices and details, change anything that needs it, then send the quote.
      Sending or saving marks it reviewed.</div>` : ''}
    ${conflictBox}

    ${docsCard(booking, contract, invoices, origin)}

    ${inquiry ? `<details class="card"><summary style="cursor:pointer"><b>What they wrote</b> <span class="sub">(website inquiry, ${esc(shortDate(inquiry.received_at))})</span></summary>
      <table style="margin-top:12px">
        ${[['Wants', inquiry.package_type], ['Music', inquiry.music_package], ['Rentals', inquiry.rental_items],
           ['Delivery', inquiry.rental_delivery], ['Delivery address', inquiry.delivery_address],
           ['Venue', inquiry.venue_address], ['Estimated', inquiry.estimated_total],
           ['Heard about us', inquiry.heard_from], ['Message', inquiry.message]]
          .filter(([, v]) => v).map(([k, v]) => `<tr><td class="sub" style="width:1%;white-space:nowrap">${k}</td><td style="white-space:pre-wrap">${esc(v)}</td></tr>`).join('')}
      </table></details>` : ''}

    <form method="post" action="/admin/bookings/${booking.id}">
      <div class="card">
        <h2>The booking</h2>
        <div class="grid">
          ${f('client_name', 'Client name', booking.client_name)}
          ${f('client_email', 'Client email', booking.client_email, 'email')}
          ${f('client_phone', 'Phone', booking.client_phone, 'tel')}
          ${f('event_date', 'Event date', booking.event_date, 'date')}
          ${f('venue_name', 'Venue name', booking.venue_name)}
          ${f('venue_address', 'Venue address', booking.venue_address)}
        </div>

        <h3 style="margin-top:24px">Music</h3>
        <div class="grid">
          ${f('music_package', 'Music package', booking.music_package)}
          ${f('music_price', 'Music price', (booking.music_price / 100).toFixed(2), 'text', 'inputmode="decimal"')}
        </div>

        <h3 style="margin-top:24px">Other lines</h3>
        <p class="sub" style="margin:0">Anything that is not a rental item or the music package: a tablescape
          design fee, a travel charge, a discount (use a minus sign). Leave a row blank to remove it.</p>
        ${extraRows}

        <h3 style="margin-top:24px">Rentals</h3>
        <div class="grid">
          <div>
            <label for="fulfilment">Delivery or pickup</label>
            <select id="fulfilment" name="fulfilment">
              <option value="pickup"${booking.fulfilment === 'pickup' ? ' selected' : ''}>Client collects and returns</option>
              <option value="delivery"${booking.fulfilment === 'delivery' ? ' selected' : ''}>We deliver and collect</option>
            </select>
          </div>
          ${f('delivery_address', 'Delivery address', booking.delivery_address)}
          ${f('delivery_fee', 'Delivery fee', (booking.delivery_fee / 100).toFixed(2), 'text', 'inputmode="decimal"')}
        </div>
        <p class="sub" style="margin-top:12px">The rental window defaults to the day before the event at 10am
          until the day after at 10am. Change it only when a venue needs something else (Nashville time).</p>
        <div class="grid">
          ${f('rental_start', 'Rental starts', (booking.rental_start || '').slice(0, 16), 'datetime-local')}
          ${f('rental_end', 'Rental ends', (booking.rental_end || '').slice(0, 16), 'datetime-local')}
        </div>
        <div class="scroll" style="margin-top:10px"><table><tbody>${itemFields}</tbody></table></div>
        <p class="sub">Packages and volume discounts are worked out automatically, always at the cheapest combination.</p>

        <h3 style="margin-top:24px">Status and notes</h3>
        <div class="grid">
          <div>
            <label for="status">Booking status</label>
            <select id="status" name="status">
              ${[['new', 'New (not reviewed)'], ['draft', 'In progress'], ['confirmed', 'Confirmed'], ['cancelled', 'Cancelled']]
                .map(([s, l]) => `<option value="${s}"${booking.status === s ? ' selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
        </div>
        <label for="notes">Internal notes</label>
        <textarea id="notes" name="notes" rows="4">${esc(booking.notes || '')}</textarea>
        <p class="sub">Never shown to the client.</p>
      </div>

      <div class="row" style="margin-bottom:26px">
        <button class="btn" type="submit" name="then" value="save">Save</button>
        <button class="btn ghost" type="submit" name="then" value="generate">Save and make a new version</button>
      </div>
    </form>`,
  });
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

async function invoiceList(env, who, flash) {
  const db = env.augustine_inquiries;
  const today = nowIso().slice(0, 10);
  const rows = await db.prepare(`
    SELECT v.*, b.client_name, b.event_date FROM invoices v JOIN bookings b ON b.id = v.booking_id
     WHERE v.status != 'void' AND b.status != 'cancelled'
     ORDER BY CASE v.status WHEN 'paid' THEN 1 ELSE 0 END, COALESCE(v.due_on, b.event_date, '9999'), v.id
     LIMIT 300`).all();

  const body = rows.results.map((v) => {
    const overdue = v.status !== 'paid' && v.status !== 'draft' && v.due_on && v.due_on < today;
    return `<tr>
      <td><a href="/admin/bookings/${v.booking_id}">${esc(v.client_name)}</a><div class="sub">${esc(v.number)}</div></td>
      <td>${v.kind === 'deposit' ? 'Deposit' : 'Balance'}<div class="sub">event ${esc(prettyDate(v.event_date) || 'no date')}</div></td>
      <td>${overdue ? pill('overdue') : pill(v.status)}</td>
      <td class="hide-sm">${v.status === 'paid' ? esc(shortDate(v.paid_at)) + (v.paid_method ? ' ' + esc(v.paid_method) : '') : v.due_on ? esc(prettyDate(v.due_on)) : 'on signing'}</td>
      <td class="num">${dollars(v.amount)}</td>
    </tr>`;
  }).join('');

  return layout({
    title: 'Invoices', who, flash, active: '/admin/invoices',
    body: `
    <h1>Invoices</h1>
    <p class="sub">Unpaid first, by due date. Drafts have not been sent yet. Mark payments from the booking page.</p>
    <div class="card">
      ${rows.results.length ? `<div class="scroll"><table>
        <thead><tr><th>Client</th><th>For</th><th>Status</th><th class="hide-sm">Due or paid</th><th class="num">Amount</th></tr></thead>
        <tbody>${body}</tbody></table></div>` : '<div class="empty">No invoices yet.</div>'}
    </div>`,
  });
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

async function inventory(env, who, flash) {
  const db = env.augustine_inquiries;
  const [{ itemRows }, holds] = await Promise.all([
    loadCatalog(db),
    bookingHolds(db, { fromIso: nowIso() }),
  ]);

  const short = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  let lastCategory = null;
  const rows = itemRows.map((it) => {
    const heading = it.category !== lastCategory
      ? `<tr><td colspan="5"><h3 style="margin:10px 0 0">${esc(it.category)}</h3></td></tr>` : '';
    lastCategory = it.category;
    const uses = holds
      .map((b) => ({ b, q: (b.cart.find((l) => l.slug === it.slug) || {}).qty || 0 }))
      .filter((u) => u.q)
      .slice(0, 6)
      .map(({ b, q }) => `<div class="sub"><a href="/admin/bookings/${b.id}">${esc(short(b.window.start))}</a>: ${q}${b.holds ? '' : ' <i>(not confirmed)</i>'}</div>`)
      .join('');
    return `${heading}
    <tr>
      <td>${esc(it.name)}${it.listed ? '' : ' <span class="sub">(package only)</span>'}
        <div class="sub">${dollars(it.unit_price)} each &middot; ${it.buffer_after_days} day turnaround</div></td>
      <td class="num"><input class="qty" type="number" min="0" max="10000" name="owned_${it.id}" value="${it.total_qty}" aria-label="${esc(it.name)} owned"></td>
      <td class="num"><input class="qty" inputmode="decimal" name="repl_${it.id}" value="${it.replacement_cost != null ? (it.replacement_cost / 100).toFixed(2) : ''}" aria-label="${esc(it.name)} replacement cost"></td>
      <td>${uses || '<span class="sub">free</span>'}</td>
    </tr>`;
  }).join('');

  return layout({
    title: 'Inventory', who, flash, active: '/admin/inventory',
    body: `
    <h1>Inventory</h1>
    <p class="sub">How many of each piece you own, what each costs to replace (printed on agreements),
      and which upcoming bookings use it. Prices and packages are changed separately, so the website and
      the booking form stay in step: tell Justin or Claude.</p>
    <form method="post" action="/admin/inventory">
      <div class="card"><div class="scroll"><table>
        <thead><tr><th>Item</th><th class="num">Owned</th><th class="num">Replace at</th><th>Upcoming</th></tr></thead>
        <tbody>${rows}</tbody></table></div></div>
      <button class="btn" type="submit">Save counts</button>
    </form>`,
  });
}

async function saveInventory(env, body) {
  const db = env.augustine_inquiries;
  const { itemRows } = await loadCatalog(db);
  let changed = 0;
  for (const it of itemRows) {
    const owned = body.get(`owned_${it.id}`);
    const repl = body.get(`repl_${it.id}`);
    if (owned == null) continue;
    const n = Math.max(0, Math.min(10000, int(owned, it.total_qty)));
    const r = repl == null || String(repl).trim() === '' ? it.replacement_cost : centsFromDollars(repl);
    if (n !== it.total_qty || r !== it.replacement_cost) {
      await db.prepare('UPDATE items SET total_qty = ?, replacement_cost = ? WHERE id = ?').bind(n, r, it.id).run();
      console.log('inventory: item', it.slug, 'owned', it.total_qty, '->', n, 'replace', it.replacement_cost, '->', r);
      changed++;
    }
  }
  return redirect('/admin/inventory', changed ? `Saved ${changed} change${changed > 1 ? 's' : ''}.` : 'Nothing changed.');
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Start a booking, from an older inquiry or from nothing (a phone call). */
async function createBooking(env, body) {
  const db = env.augustine_inquiries;
  const inquiryId = int(body.get('inquiry_id'), 0);
  const i = inquiryId ? await db.prepare('SELECT * FROM inquiries WHERE id = ?').bind(inquiryId).first() : null;

  // An older inquiry's rental_items is prose for a human. Nothing is parsed back
  // out of it; it is copied into the notes and Becca sets the quantities.
  const now = nowIso();
  const res = await db.prepare(`
    INSERT INTO bookings (created_at, updated_at, inquiry_id, client_name, client_email,
                          event_date, venue_address, fulfilment, music_package, cart, extras,
                          status, source, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', 'draft', ?, ?)`)
    .bind(
      now, now, i ? i.id : null, i ? fullName(i) : 'New client', i ? (i.email || '') : '',
      i && /^\d{4}-\d{2}-\d{2}$/.test(i.event_date || '') ? i.event_date : null,
      i ? i.venue_address : null,
      i && /deliver/i.test(i.rental_delivery || '') ? 'delivery' : 'pickup',
      i ? i.music_package : null,
      i ? 'website' : 'manual',
      i ? `Made from inquiry ${i.id}.\nThey asked for:\n${i.rental_items || 'nothing listed'}` : null,
    )
    .run();

  return redirect(`/admin/bookings/${res.meta.last_row_id}`,
    'Booking started. Fill in what they want, then save and make the documents.');
}

async function updateBooking(env, id, body) {
  const db = env.augustine_inquiries;

  // The cart is rebuilt from whatever quantity boxes came back above zero.
  // Every slug is checked against the catalog where it enters, so a stale form
  // cannot store an item that generation would later refuse.
  const { catalog } = await loadCatalog(db);
  const cart = [];
  for (const [key, value] of body) {
    if (!key.startsWith('qty_')) continue;
    const slug = key.slice(4);
    const qty = int(value, 0);
    if (qty > 0 && catalog.items.has(slug)) cart.push({ slug, qty });
  }

  const labels = body.getAll('extra_label');
  const amounts = body.getAll('extra_amount');
  const extras = [];
  labels.forEach((l, i) => {
    const label = String(l || '').trim().slice(0, 120);
    if (!label) return;
    extras.push({ label, amount: centsFromDollars(amounts[i], { allowNegative: true }) });
  });

  // datetime-local is wall clock time with no zone. Stored with a Z and printed
  // back the same way, so what Becca types is what the agreement says.
  const localToIso = (v) => (v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? `${v}:00.000Z` : null);
  const statusIn = body.get('status');
  // Saving is reviewing: a 'new' booking left as 'new' moves on to 'draft'.
  const status = ['draft', 'confirmed', 'cancelled'].includes(statusIn) ? statusIn : 'draft';

  await db.prepare(`
    UPDATE bookings SET updated_at = ?, client_name = ?, client_email = ?, client_phone = ?,
           event_date = ?, venue_name = ?, venue_address = ?, fulfilment = ?,
           delivery_address = ?, delivery_fee = ?, music_package = ?, music_price = ?,
           rental_start = ?, rental_end = ?, cart = ?, extras = ?, status = ?, notes = ?
     WHERE id = ?`)
    .bind(
      nowIso(),
      (body.get('client_name') || '').trim() || 'Unnamed client',
      (body.get('client_email') || '').trim(),
      (body.get('client_phone') || '').trim() || null,
      /^\d{4}-\d{2}-\d{2}$/.test(body.get('event_date') || '') ? body.get('event_date') : null,
      (body.get('venue_name') || '').trim() || null,
      (body.get('venue_address') || '').trim() || null,
      body.get('fulfilment') === 'delivery' ? 'delivery' : 'pickup',
      (body.get('delivery_address') || '').trim() || null,
      centsFromDollars(body.get('delivery_fee')),
      (body.get('music_package') || '').trim() || null,
      centsFromDollars(body.get('music_price')),
      localToIso(body.get('rental_start')),
      localToIso(body.get('rental_end')),
      JSON.stringify(cart),
      JSON.stringify(extras),
      status,
      (body.get('notes') || '').trim() || null,
      id,
    )
    .run();

  if (body.get('then') === 'generate') return generate(env, id);
  return redirect(`/admin/bookings/${id}`, 'Saved. If prices changed, make a new version so the documents match.');
}

async function generate(env, bookingId) {
  try {
    const { version, snapshot } = await generateVersion(env.augustine_inquiries, bookingId);
    await env.augustine_inquiries.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'")
      .bind(bookingId).run();
    return redirect(`/admin/bookings/${bookingId}`,
      `Version ${version} made at ${dollars(snapshot.money.total)}. Earlier unsent documents are marked void.`);
  } catch (err) {
    return redirect(`/admin/bookings/${bookingId}`, (err && err.message) || 'Could not make the documents.');
  }
}

/**
 * Record that a document is being sent, then open Becca's Gmail with the email
 * written. She reads it and presses send herself; nothing leaves from here.
 * The form posts with target=_blank, so the console stays open behind it.
 */
async function send(env, kind, id, origin) {
  const db = env.augustine_inquiries;
  const now = nowIso();

  if ((kind === 'contract' || kind === 'invoice') && !POLICY.confirmed) {
    return html(`<p>Not sent. The deposit and cancellation terms are still placeholders.</p>
      <p><a href="/admin">Back</a></p>`, 409);
  }

  if (kind === 'invoice') {
    const v = await db.prepare(`SELECT v.*, b.client_name, b.client_email, c.snapshot
      FROM invoices v JOIN bookings b ON b.id = v.booking_id LEFT JOIN contracts c ON c.id = v.contract_id
      WHERE v.id = ?`).bind(id).first();
    if (!v || v.status === 'void') return notFound('invoice');
    await db.prepare("UPDATE invoices SET sent_at = COALESCE(sent_at, ?), status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END WHERE id = ?")
      .bind(now, id).run();
    await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(v.booking_id).run();
    const mail = composeEmail('invoice', { name: v.client_name, link: `${origin}/i/${v.token}`, snapshot: JSON.parse(v.snapshot), invoice: v });
    return redirect(gmailComposeUrl({ to: v.client_email, from: SEND_FROM, ...mail }));
  }

  const c = await db.prepare(`SELECT c.*, b.client_name, b.client_email FROM contracts c
    JOIN bookings b ON b.id = c.booking_id WHERE c.id = ?`).bind(id).first();
  if (!c || c.status === 'void') return notFound('document');
  await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(c.booking_id).run();

  if (kind === 'quote') {
    await db.prepare('UPDATE contracts SET quote_sent_at = COALESCE(quote_sent_at, ?) WHERE id = ?').bind(now, id).run();
    const mail = composeEmail('quote', { name: c.client_name, link: `${origin}/q/${c.token}`, snapshot: JSON.parse(c.snapshot) });
    return redirect(gmailComposeUrl({ to: c.client_email, from: SEND_FROM, ...mail }));
  }

  if (kind === 'contract') {
    if (c.status === 'signed') return redirect(`/admin/bookings/${c.booking_id}`, 'Already signed.');
    await db.prepare("UPDATE contracts SET sent_at = COALESCE(sent_at, ?), status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END WHERE id = ?")
      .bind(now, id).run();
    const mail = composeEmail('contract', { name: c.client_name, link: `${origin}/c/${c.token}`, snapshot: JSON.parse(c.snapshot) });
    return redirect(gmailComposeUrl({ to: c.client_email, from: SEND_FROM, ...mail }));
  }

  return notFound('document');
}

/** Becca's own view of a document. Never marks anything viewed. */
async function preview(env, kind, id) {
  const db = env.augustine_inquiries;
  if (kind === 'invoice') {
    const v = await db.prepare('SELECT v.*, c.snapshot FROM invoices v LEFT JOIN contracts c ON c.id = v.contract_id WHERE v.id = ?').bind(id).first();
    if (!v) return notFound('invoice');
    const paid = await paidOnBooking(db, v.booking_id) - (v.status === 'paid' ? v.amount : 0);
    return html(renderInvoice(v, JSON.parse(v.snapshot), { paidSoFar: paid, reference: bookingRef(v.booking_id) }));
  }
  const c = await db.prepare('SELECT * FROM contracts WHERE id = ?').bind(id).first();
  if (!c) return notFound('document');
  const s = JSON.parse(c.snapshot);
  const reference = `${bookingRef(c.booking_id)} v${c.version}`;
  if (kind === 'quote') return html(renderQuote(s, { reference, status: c.status }));
  const sig = await db.prepare("SELECT typed_name, signed_at FROM signatures WHERE contract_id = ? AND party = 'client' ORDER BY id DESC LIMIT 1").bind(id).first();
  return html(renderSnapshot(s, { status: c.status, reference, signature: sig || null }));
}

// ---------------------------------------------------------------------------
// The client's pages
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[0-9A-Z]{16,40}$/;

/**
 * GET /q/<token>, GET or POST /c/<token>, GET /i/<token>. No Access, by
 * design: the token is the credential. A wrong token and a voided document
 * look the same from outside, so there is nothing to learn from probing.
 */
export async function serveClient(request, env) {
  const db = env.augustine_inquiries;
  const url = new URL(request.url);
  const m = /^\/([qci])\/([0-9A-Z]+)(\/sign)?\/?$/.exec(url.pathname);
  if (!m || !TOKEN_RE.test(m[2])) return new Response(null, { status: 404 });
  const [, kind, token, signPath] = m;
  const now = nowIso();

  if (kind === 'i') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    const v = await db.prepare('SELECT v.*, c.snapshot FROM invoices v LEFT JOIN contracts c ON c.id = v.contract_id WHERE v.token = ?').bind(token).first();
    if (!v || v.status === 'draft') return new Response(null, { status: 404 });
    if (v.status === 'sent') {
      await db.prepare("UPDATE invoices SET status = 'viewed', viewed_at = ? WHERE id = ? AND status = 'sent'").bind(now, v.id).run();
    }
    const paid = await paidOnBooking(db, v.booking_id) - (v.status === 'paid' ? v.amount : 0);
    return html(renderInvoice(v, JSON.parse(v.snapshot), { paidSoFar: paid, reference: bookingRef(v.booking_id) }));
  }

  const c = await db.prepare('SELECT * FROM contracts WHERE token = ?').bind(token).first();
  if (!c) return new Response(null, { status: 404 });
  const s = JSON.parse(c.snapshot);
  const reference = `${bookingRef(c.booking_id)} v${c.version}`;

  if (kind === 'q') {
    if (!c.quote_sent_at) return new Response(null, { status: 404 });
    if (!c.quote_viewed_at) {
      await db.prepare('UPDATE contracts SET quote_viewed_at = ? WHERE id = ? AND quote_viewed_at IS NULL').bind(now, c.id).run();
    }
    return html(renderQuote(s, { reference, status: c.status }));
  }

  // The agreement. A draft has not been sent, so it does not exist yet.
  if (c.status === 'draft') return new Response(null, { status: 404 });
  const action = `/c/${token}/sign`;

  if (request.method === 'POST' && signPath) {
    if (!sameOrigin(request)) return new Response('Cross origin form post refused.', { status: 403 });
    const body = await form(request);
    const result = await signContract(db, token, {
      typedName: body.get('typed_name'),
      agree: body.get('agree') === 'yes',
      ipHash: await hashIp(request.headers.get('cf-connecting-ip') || '', env.IP_SALT),
      userAgent: request.headers.get('user-agent'),
    });
    if (!result.ok) {
      return html(renderSnapshot(s, { status: c.status, reference, signAction: action, signError: result.error }), 400);
    }
    try {
      await notifyOwners(env, {
        subject: `Signed: ${s.client.name}, ${prettyDate(s.event.date) || 'no date'}`,
        text: `${result.name} signed the agreement for ${reference} (${dollars(s.money.total)}).\n\n${url.origin}/admin/bookings/${c.booking_id}`,
      });
    } catch (err) {
      console.error('signed, but the owners were not notified:', err && err.message);
    }
    return redirect(`/c/${token}`);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });

  if (c.status === 'sent') {
    await db.prepare("UPDATE contracts SET status = 'viewed', first_viewed_at = ? WHERE id = ? AND status = 'sent'").bind(now, c.id).run();
  }
  const sig = c.status === 'signed'
    ? await db.prepare("SELECT typed_name, signed_at FROM signatures WHERE contract_id = ? AND party = 'client' ORDER BY id DESC LIMIT 1").bind(c.id).first()
    : null;
  const signable = (c.status === 'sent' || c.status === 'viewed') && s.policy && s.policy.confirmed === true;
  return html(renderSnapshot(s, {
    status: c.status === 'viewed' || c.status === 'sent' ? '' : c.status,
    reference,
    signature: sig,
    signAction: signable ? action : undefined,
  }));
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleAdmin(request, env) {
  const denied = await requireAccess(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/admin';
  const flash = url.searchParams.get('m');
  const who = request.headers.get('Cf-Access-Authenticated-User-Email') || '';
  let m;

  if (request.method === 'POST') {
    if (!sameOrigin(request)) {
      console.warn('admin: cross origin post refused');
      return new Response('Cross origin form post refused.', { status: 403 });
    }
    const body = await form(request);

    if (path === '/admin/bookings/new') return createBooking(env, body);
    if (path === '/admin/inventory') return saveInventory(env, body);
    if ((m = /^\/admin\/bookings\/(\d+)$/.exec(path))) return updateBooking(env, int(m[1]), body);
    if ((m = /^\/admin\/bookings\/(\d+)\/generate$/.exec(path))) return generate(env, int(m[1]));
    if ((m = /^\/admin\/send\/(quote|contract|invoice)\/(\d+)$/.exec(path))) return send(env, m[1], int(m[2]), url.origin);
    if ((m = /^\/admin\/invoices\/(\d+)\/paid$/.exec(path))) {
      const v = await env.augustine_inquiries.prepare('SELECT booking_id FROM invoices WHERE id = ?').bind(int(m[1])).first();
      if (!v) return notFound('invoice');
      const ok = await markInvoicePaid(env.augustine_inquiries, int(m[1]), {
        method: body.get('method'), note: body.get('note'), paidOn: body.get('paid_on'),
      });
      return redirect(`/admin/bookings/${v.booking_id}`, ok ? 'Payment saved.' : 'That invoice is void.');
    }
    if ((m = /^\/admin\/invoices\/(\d+)\/unpaid$/.exec(path))) {
      const v = await env.augustine_inquiries.prepare('SELECT booking_id FROM invoices WHERE id = ?').bind(int(m[1])).first();
      if (!v) return notFound('invoice');
      await markInvoiceUnpaid(env.augustine_inquiries, int(m[1]));
      return redirect(`/admin/bookings/${v.booking_id}`, 'Payment removed.');
    }
    return new Response('No such action.', { status: 404 });
  }

  if (path === '/admin') return home(env, who, flash);
  if (path === '/admin/bookings') return bookingList(env, who, flash, url.searchParams.get('show') || 'upcoming');
  if (path === '/admin/invoices') return invoiceList(env, who, flash);
  if (path === '/admin/inventory') return inventory(env, who, flash);
  if ((m = /^\/admin\/bookings\/(\d+)$/.exec(path))) return bookingDetail(env, int(m[1]), who, flash, url.origin);
  if ((m = /^\/admin\/preview\/(quote|contract|invoice)\/(\d+)$/.exec(path))) return preview(env, m[1], int(m[2]));

  return notFound('page');
}
