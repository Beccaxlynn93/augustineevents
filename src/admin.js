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
  gmailComposeUrl, PAY_METHODS, MUSIC_PACKAGES, real, tablescapeFrom, bookingFromOlderInquiry, addPastBooking,
} from './documents.js';
import { hashIp } from './guards.js';
import { notifyOwners } from './email.js';
import {
  CHANNELS, MANUAL_CHANNELS, TIMING, followupsReady, openInquiries, followupFor, recordContact,
  recordReply, recordNo, recordBooked, addInquiry, log, draftMessage, phoneAlert, standing, local,
} from './followups.js';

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
        --muted:#5a5a5a;--rule:#e2ded4;--warn:#7a5f08;--bad:#a33}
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
  .pill.draft,.pill.new,.pill.due{color:var(--warn)}.pill.waiting,.pill.quiet{color:var(--muted)}.pill.unanswered{color:var(--bad)}.pill.sent{color:#2a6091}.pill.viewed{color:#6b4fa3}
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
  .checks{display:flex;flex-wrap:wrap;gap:4px 20px;border:0;padding:0;margin:14px 0 0}
  .checks legend{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:600;padding:0}
  .checks label{display:flex;gap:8px;align-items:center;margin:4px 0;font-size:15px;letter-spacing:0;text-transform:none;color:inherit;font-weight:400;min-height:28px}
  .checks input{width:18px;height:18px}
  .log{margin:10px 0 0;padding-left:20px;font-size:14px}
  @media (max-width:620px){
    header .who{width:100%;margin-left:0}
    td,th{padding-right:8px}
    .hide-sm{display:none}
    table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    table.stack tr{display:block;padding:10px 0;border-bottom:1px solid #f2efe8}
    table.stack tr:last-child{border-bottom:none}
    table.stack td{display:block;padding:3px 0;border:0}
    table.stack td.act{text-align:left;padding-top:8px}
    table.stack td.act .row{justify-content:flex-start!important}
  }
`;

function layout({ title, who, flash, body, active }) {
  const nav = [['/admin', 'Home'], ['/admin/inquiries', 'Inquiries'], ['/admin/bookings', 'Bookings'], ['/admin/invoices', 'Invoices'],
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
    The late return fee, rental window, music timings and payment details are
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

  // With follow-ups on, unconfirmed inquiries live on the Inquiries page and
  // "Coming up" is only what is actually booked.
  const tracking = await followupsReady(db);
  const open = tracking ? await openInquiries(db) : [];
  const needs = open.filter((r) => r.at.needs);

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
       WHERE b.status IN (${tracking ? "'confirmed'" : "'draft','confirmed'"}) AND (b.event_date IS NULL OR b.event_date >= ?)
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

    ${tracking ? `
    <h2 id="follow-up">Needs follow-up</h2>
    <div class="card">
      ${needs.length ? inquiryTable(needs, '/admin') : '<div class="empty">Nobody to chase today.</div>'}
      <p class="row" style="margin:14px 0 0"><a class="btn small" href="/admin/inquiries/new">Add an inquiry</a>
        <a class="btn small ghost" href="/admin/inquiries">See all inquiries</a></p>
    </div>` : ''}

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
      <p style="margin:10px 0 0"><a class="btn small ghost" href="/admin/bookings/add">Add an existing booking</a>
        <span class="sub">&nbsp;For someone who already booked before this dashboard.</span></p>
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
// Inquiries and follow-ups
// ---------------------------------------------------------------------------

const STATE_LABEL = { unanswered: 'not answered', due: 'follow up', waiting: 'waiting', quiet: 'gone quiet' };

const contactButton = (id, action, label, back, who, primary) => `
  <form method="post" action="/admin/bookings/${id}/contact" class="inline">
    <input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${esc(back)}">
    <button class="btn small${primary ? '' : ' ghost'}" type="submit"${who ? ` aria-label="${esc(`${label}: ${who}`)}"` : ''}>${label}</button>
  </form>`;

function inquiryTable(rows, back) {
  const today = local(nowIso()).day;
  return `<div class="scroll"><table class="stack">
    <thead><tr><th>Who</th><th>Event</th><th>Where it stands</th><th></th></tr></thead>
    <tbody>${rows.map((r) => `
    <tr>
      <td><a href="/admin/bookings/${r.id}">${esc(r.client_name)}</a>
        <div class="sub">${esc(r.from)}</div></td>
      <td>${esc(prettyDate(r.event_date) || 'No date')}${r.total != null ? `<div class="sub">${dollars(r.total)}</div>` : ''}</td>
      <td><span class="pill ${r.at.state}">${STATE_LABEL[r.at.state]}</span>
        <div class="sub">${esc(standing(r, today))}${r.at.state === 'waiting' ? `. Reminder ${esc(prettyDate(r.at.dueOn))}` : ''}</div></td>
      <td class="act"><div class="row" style="justify-content:flex-end">
        <a class="btn small" href="/admin/bookings/${r.id}#follow-up" aria-label="Write to them: ${esc(r.client_name)}">Write to them</a>
        ${contactButton(r.id, 'replied', 'They replied', back, r.client_name)}
        ${contactButton(r.id, 'booked', 'They booked', back, r.client_name)}</div></td>
    </tr>`).join('')}</tbody></table></div>`;
}

const notReady = (who) => layout({
  title: 'Inquiries', who, active: '/admin/inquiries',
  body: '<h1>Inquiries</h1><div class="card"><p style="margin:0">Follow-ups are built but not switched on yet. The database needs one update first. Tell Justin or Claude.</p></div>',
});

async function inquiryList(env, who, flash) {
  const db = env.augustine_inquiries;
  if (!(await followupsReady(db))) return notReady(who);
  const rows = await openInquiries(db);
  const section = (title, note, list, none) => `
    <h2>${title}</h2>
    <div class="card">${note ? `<p class="sub" style="margin-top:0">${note}</p>` : ''}
      ${list.length ? inquiryTable(list, '/admin/inquiries') : `<div class="empty">${none}</div>`}</div>`;
  return layout({
    title: 'Inquiries', who, flash, active: '/admin/inquiries',
    body: `
    <h1>Inquiries</h1>
    <p class="sub">Everyone who has asked and not booked yet, wherever they came from. Booked, declined and past events drop off by themselves.</p>
    <p style="margin:14px 0 0"><a class="btn" href="/admin/inquiries/new">Add an inquiry</a></p>
    ${section('Needs follow-up', '', rows.filter((r) => r.at.needs), 'Nobody to chase today.')}
    ${section('Waiting', '', rows.filter((r) => !r.at.needs && r.at.state !== 'quiet'), 'Nobody waiting.')}
    ${section('Gone quiet', `Reminded ${TIMING.reminders} times with no reply. Writing to them, or tapping They replied, brings them back.`, rows.filter((r) => r.at.state === 'quiet'), 'Nobody here.')}
    <h2>How reminders work</h2>
    <div class="card">
      <p style="margin-top:0">A new inquiry is flagged the morning after it arrives. After you contact someone, you are reminded in ${TIMING.waitDays} days,
        or ${TIMING.soonWaitDays} days if their event is within ${TIMING.soonWithinDays} days. After ${TIMING.reminders} reminders with no reply they move to Gone quiet.
        The list comes by email and phone alert at ${TIMING.hour}am, only on days there is someone to contact.</p>
      <form method="post" action="/admin/inquiries/test-alert"><button class="btn small ghost" type="submit">Send a test alert to the phone</button></form>
    </div>`,
  });
}

function inquiryForm(who, { values = new URLSearchParams(), error } = {}) {
  const v = (k) => esc(values.get(k) || '');
  const f = (name, label, type = 'text', extra = '') =>
    `<div><label for="${name}">${label}</label><input id="${name}" name="${name}" type="${type}" value="${v(name)}" autocomplete="off" ${extra}></div>`;
  const wants = values.getAll('wants');
  return layout({
    title: 'Add an inquiry', who, active: '/admin/inquiries',
    body: `
    <p class="sub" style="margin:0 0 4px"><a href="/admin/inquiries">Inquiries</a></p>
    <h1>Add an inquiry</h1>
    <p class="sub">For anyone who got in touch outside the website. Only a name and where they came from are needed.</p>
    ${error ? `<div class="bad" role="alert">${esc(error)}</div>` : ''}
    <form method="post" action="/admin/inquiries/new" class="card">
      <div class="grid">
        ${f('name', 'Name', 'text', 'required')}
        <div><label for="channel">Came from</label><select id="channel" name="channel" required>
          <option value="">Select one</option>
          ${MANUAL_CHANNELS.map((k) => `<option value="${k}"${values.get('channel') === k ? ' selected' : ''}>${esc(CHANNELS[k])}</option>`).join('')}
        </select></div>
        ${f('email', 'Email', 'email')}
        ${f('phone', 'Phone', 'tel')}
        ${f('event_date', 'Event date', 'date')}
      </div>
      <fieldset class="checks"><legend>What they want</legend>
        ${WANTS.map((w) => `<label><input type="checkbox" name="wants" value="${w}"${wants.includes(w) ? ' checked' : ''}>${w}</label>`).join('')}
      </fieldset>
      <label for="message">What they said</label>
      <textarea id="message" name="message" rows="4" maxlength="4000">${v('message')}</textarea>
      <fieldset class="checks"><legend>Your answer</legend>
        <label><input type="checkbox" name="answered" value="yes"${values.get('answered') ? ' checked' : ''}>I have already answered them</label>
      </fieldset>
      <p style="margin:18px 0 0"><button class="btn" type="submit">Add inquiry</button></p>
    </form>`,
  });
}

const WANTS = ['Event Music', 'Event Rentals', 'Custom Tablescapes'];

async function saveInquiry(env, who, body) {
  const db = env.augustine_inquiries;
  if (!(await followupsReady(db))) return notReady(who);
  const get = (k, max) => (body.get(k) || '').trim().slice(0, max) || null;
  const name = get('name', 120);
  const channel = body.get('channel');
  if (!name || !MANUAL_CHANNELS.includes(channel)) {
    return inquiryForm(who, { values: body, error: 'Please add a name and choose where they came from.' });
  }
  const date = get('event_date', 10);
  const { id } = await addInquiry(db, {
    name, channel, email: get('email', 200), phone: get('phone', 40), message: get('message', 4000),
    event_date: /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : null,
    package_type: WANTS.filter((w) => body.getAll('wants').includes(w)).join(' + ') || null,
    answered: body.get('answered') === 'yes',
  });
  return redirect(`/admin/bookings/${id}`, 'Inquiry added.');
}

async function contactAction(env, id, body) {
  const db = env.augustine_inquiries;
  if (!(await followupsReady(db))) return redirect(`/admin/bookings/${id}`, 'Follow-ups are not switched on yet.');
  if (!(await db.prepare('SELECT id FROM bookings WHERE id = ?').bind(id).first())) return notFound('booking');
  // Only ever back to one of our own pages.
  const back = ['/admin', '/admin/inquiries'].includes(body.get('back')) ? body.get('back') : `/admin/bookings/${id}`;
  switch (body.get('action')) {
    case 'contacted':
      await recordContact(db, id);
      return redirect(back, 'Saved. The wait starts again from today.');
    case 'replied':
      await recordReply(db, id);
      return redirect(back, 'Saved. The reminder is off.');
    case 'booked':
      // Always to their booking: the deposit is usually the next thing to record.
      return redirect(`/admin/bookings/${id}`, await recordBooked(db, id)
        ? 'Booked! Reminders are off and any rental items are held for their date. If they paid a deposit, press Mark paid beside it.'
        : 'That booking is not an open inquiry, so nothing changed.');
    case 'no':
      return redirect(back, await recordNo(db, id)
        ? 'Closed. No more reminders. To reopen it, change the status under "Status and notes".'
        : 'That booking is not an open inquiry, so nothing changed.');
    default:
      return new Response('No such action.', { status: 404 });
  }
}

/** Opens Gmail with the message as she edited it, and counts it as contacting them. */
async function writeTo(env, id, body) {
  const db = env.augustine_inquiries;
  const b = await db.prepare('SELECT client_email FROM bookings WHERE id = ?').bind(id).first();
  if (!b) return notFound('booking');
  if (!b.client_email) return redirect(`/admin/bookings/${id}`, 'There is no email address on this booking.');
  if (await followupsReady(db)) await recordContact(db, id, 'You wrote to them by email');
  return redirect(gmailComposeUrl({
    to: b.client_email, from: SEND_FROM,
    subject: (body.get('subject') || '').slice(0, 200), body: (body.get('body') || '').slice(0, 4000),
  }));
}

async function testAlert(env) {
  const r = await phoneAlert(env, { title: 'Augustine follow-ups', text: 'This is a test. Phone alerts are working.' });
  return redirect('/admin/inquiries', r.sent ? 'Test alert sent. It should reach the phone in a few seconds.'
    : r.why === 'not set up' ? 'Phone alerts are not set up yet. Tell Justin or Claude.' : 'The alert could not be sent. Tell Justin or Claude.');
}

function followupCard(r, quoteLink) {
  if (!r) return '';
  const history = r.log.length ? `<details style="margin-top:16px"><summary class="sub" style="cursor:pointer">Contact history</summary>
      <ul class="log">${r.log.map((l) => `<li>${esc(prettyDate(local(l.at).day))}: ${esc(l.what)}</li>`).join('')}</ul></details>` : '';
  if (!r.at) return history ? `<div class="card" id="follow-up"><h2>Keeping in touch</h2>${history}</div>` : '';

  const msg = draftMessage(r, quoteLink);
  const phone = String(r.client_phone || '').replace(/[^\d+]/g, '');
  const back = `/admin/bookings/${r.id}`;
  return `<div class="card" id="follow-up">
    <h2>Keeping in touch</h2>
    <p style="margin:0 0 12px"><span class="pill ${r.at.state}">${STATE_LABEL[r.at.state]}</span>
      ${esc(standing(r, local(nowIso()).day))}. <span class="sub">Came from: ${esc(r.from)}.${r.at.state === 'waiting' ? ` Next reminder ${esc(prettyDate(r.at.dueOn))}.` : ''}</span></p>
    <div class="row">
      ${contactButton(r.id, 'replied', 'They replied', back, '', true)}
      ${contactButton(r.id, 'booked', 'They booked', back)}
      ${contactButton(r.id, 'contacted', 'I contacted them', back)}
      ${contactButton(r.id, 'no', 'They said no', back)}
    </div>
    <form method="post" action="/admin/bookings/${r.id}/write" target="_blank">
      <input type="hidden" name="subject" value="${esc(msg.subject)}">
      <label for="fu-body">A message to start from</label>
      <textarea id="fu-body" name="body" rows="10" maxlength="4000">${esc(msg.body)}</textarea>
      <p class="sub" style="margin:6px 0 10px">Edit it however you like. Nothing is sent until you press send yourself.${r.at.state === 'unanswered' && r.total != null ? ' Emailing the quote counts as answering them too.' : ''}
        ${r.client_email ? 'Opening Gmail counts as contacting them.' : ''} After a text or a direct message, tap <b>I contacted them</b>.</p>
      <div class="row">
        ${r.client_email ? '<button class="btn small" type="submit">Open in Gmail</button>' : ''}
        ${phone ? `<a class="btn small ghost" id="fu-sms" data-to="${esc(phone)}" href="sms:${esc(phone)}?&amp;body=${esc(encodeURIComponent(msg.body))}">Open as a text</a>` : ''}
        <button class="btn small ghost" type="button" id="fu-copy">Copy the message</button>
        <span class="sub" id="fu-said" role="status"></span>
      </div>
    </form>
    ${history}
    <script>
      (function () {
        var t = document.getElementById('fu-body'), sms = document.getElementById('fu-sms');
        if (sms) t.addEventListener('input', function () { sms.href = 'sms:' + sms.dataset.to + '?&body=' + encodeURIComponent(t.value); });
        document.getElementById('fu-copy').addEventListener('click', function () {
          var said = document.getElementById('fu-said');
          navigator.clipboard.writeText(t.value).then(function () { said.textContent = 'Copied.'; },
            function () { t.select(); said.textContent = 'Press copy on your keyboard.'; });
        });
      })();
    </script>
  </div>`;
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
    <div class="row" style="margin:12px 0 16px">${tabs}
      <a class="btn small ghost" style="margin-left:auto" href="/admin/bookings/add">Add an existing booking</a></div>
    <div class="card">
      ${rows.results.length ? `<div class="scroll"><table>
        <thead><tr><th>Client</th><th>Event</th><th>Status</th><th class="num">Paid</th></tr></thead>
        <tbody>${body}</tbody></table></div>` : '<div class="empty">None here.</div>'}
    </div>`,
  });
}

// ---------------------------------------------------------------------------
// Bookings from before the console
// ---------------------------------------------------------------------------

async function pastBookingForm(env, who, { values = new URLSearchParams(), error, existing, flash } = {}) {
  const { itemRows } = await loadCatalog(env.augustine_inquiries);
  const v = (k) => esc(values.get(k) || '');
  const f = (name, label, type = 'text', extra = '') =>
    `<div><label for="${name}">${label}</label><input id="${name}" name="${name}" type="${type}" value="${v(name)}" autocomplete="off" ${extra}></div>`;
  const money = 'inputmode="decimal" placeholder="0.00"';
  const picked = itemRows.some((it) => int(values.get(`qty_${it.slug}`)) > 0);
  let last = null;
  const items = itemRows.map((it) => {
    const h = it.category !== last ? `<tr><td colspan="2"><h3 style="margin:10px 0 0">${esc(it.category)}</h3></td></tr>` : '';
    last = it.category;
    return `${h}<tr><td>${esc(it.name)}<div class="sub">${it.total_qty} owned</div></td>
      <td class="num"><input class="qty" type="number" name="qty_${esc(it.slug)}" min="0" max="${it.total_qty}" value="${v(`qty_${it.slug}`) || 0}" aria-label="${esc(it.name)} quantity"></td></tr>`;
  }).join('');

  return layout({
    title: 'Add an existing booking', who, flash, active: '/admin/bookings',
    body: `
    <p class="sub" style="margin:0 0 4px"><a href="/admin/bookings">Bookings</a></p>
    <h1>Add an existing booking</h1>
    <p class="sub">For anyone who booked before this dashboard. It is saved as confirmed and nothing is sent to them. Only a name, a date and the agreed total are needed.</p>
    ${error ? `<div class="bad" role="alert">${esc(error)}${existing ? ` <a href="/admin/bookings/${existing}">Open it</a>` : ''}</div>` : ''}
    <form method="post" action="/admin/bookings/add">
      <div class="card"><h2>Client and event</h2><div class="grid">
        ${f('name', 'Name', 'text', 'required')}
        ${f('event_date', 'Event date', 'date', 'required')}
        ${f('email', 'Email', 'email')}
        ${f('phone', 'Phone', 'tel')}
        ${f('venue', 'Venue')}
      </div></div>

      <div class="card"><h2>Price and payments</h2><div class="grid">
        ${f('total', 'Agreed total', 'text', money)}
        ${f('paid', 'Paid so far', 'text', money)}
        <div><label for="paid_method">Paid by</label><select id="paid_method" name="paid_method">${PAY_METHODS.map((m) => `<option${values.get('paid_method') === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div>
        ${f('paid_on', 'Paid on', 'date')}
      </div>
      <p class="sub" style="margin-bottom:0">The agreed total is what counts, even if prices have changed since. Leave it blank to use today's prices for what you fill in below.</p></div>

      <div class="card"><h2>What they booked</h2>
        <div class="grid">
          <div><label for="music_package">Music package</label><select id="music_package" name="music_package">
            <option value="">No music</option>
            ${MUSIC_PACKAGES.map((p) => `<option value="${esc(p.name)}"${values.get('music_package') === p.name ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select></div>
          ${f('tablescape', 'Custom tablescape price', 'text', money)}
          <div><label for="fulfilment">Rental delivery or pickup</label><select id="fulfilment" name="fulfilment">
            <option value="pickup">They collect and return</option>
            <option value="delivery"${values.get('fulfilment') === 'delivery' ? ' selected' : ''}>We deliver and collect</option></select></div>
          ${f('delivery_fee', 'Delivery fee', 'text', money)}
        </div>
        <details style="margin-top:16px"${picked ? ' open' : ''}><summary class="btn small ghost">Rental items</summary>
          <p class="sub">Add these so the pieces are held for their date and nobody else can book them.</p>
          <div class="scroll"><table><tbody>${items}</tbody></table></div></details>
        <label for="notes">Notes</label>
        <textarea id="notes" name="notes" rows="3" maxlength="4000">${v('notes')}</textarea>
        <p class="sub" style="margin-bottom:0">Never shown to the client.</p>
      </div>

      <div class="row" style="margin-bottom:26px">
        <button class="btn" type="submit" name="then" value="open">Add booking</button>
        <button class="btn ghost" type="submit" name="then" value="another">Add it and start another</button>
      </div>
    </form>`,
  });
}

async function savePastBooking(env, who, body) {
  const db = env.augustine_inquiries;
  const get = (k, max) => (body.get(k) || '').trim().slice(0, max) || null;
  const day = (k) => (/^\d{4}-\d{2}-\d{2}$/.test(body.get(k) || '') ? body.get(k) : null);
  const again = (error, existing) => pastBookingForm(env, who, { values: body, error, existing });

  const name = get('name', 120);
  if (!name || !day('event_date')) return again('Please add a name and the event date.');
  // A mistyped amount must be caught here, not quietly saved as zero.
  for (const [k, label] of [['total', 'agreed total'], ['paid', 'amount paid'], ['tablescape', 'tablescape price'], ['delivery_fee', 'delivery fee']]) {
    if (get(k, 40) && !/^\$?\s*[\d,]+(\.\d{1,2})?$/.test(get(k, 40))) return again(`Please check the ${label}. It should be a number, like 550.00.`);
  }

  const { catalog } = await loadCatalog(db);
  const cart = [];
  for (const [key, value] of body) {
    if (key.startsWith('qty_') && int(value) > 0 && catalog.items.has(key.slice(4))) cart.push({ slug: key.slice(4), qty: int(value) });
  }
  const music = MUSIC_PACKAGES.find((p) => p.name === body.get('music_package'));
  const out = await addPastBooking(db, {
    name, email: get('email', 200), phone: get('phone', 40), venue: get('venue', 200), event_date: day('event_date'),
    total: centsFromDollars(get('total', 40)), paid: centsFromDollars(get('paid', 40)),
    paid_on: day('paid_on'), paid_method: body.get('paid_method'),
    music_package: music ? music.name : null, music_price: music ? music.price : 0,
    tablescape: centsFromDollars(get('tablescape', 40)), cart,
    fulfilment: body.get('fulfilment') === 'delivery' ? 'delivery' : 'pickup',
    delivery_fee: centsFromDollars(get('delivery_fee', 40)), notes: get('notes', 4000),
  });
  if (out.error) return again(out.error, out.existing);
  if (await followupsReady(db)) await log(db, out.id, 'Added as an existing booking', nowIso());
  return body.get('then') === 'another'
    ? redirect('/admin/bookings/add', `${name} is added. Ready for the next one.`)
    : redirect(`/admin/bookings/${out.id}`, 'Booking added and confirmed. Nothing was sent to the client.');
}

// ---------------------------------------------------------------------------
// Booking detail
// ---------------------------------------------------------------------------

/**
 * Whether a drafted version carries agreed terms. Each version froze the terms in
 * force when it was made, so a draft from before they were agreed stays unsendable
 * until the booking is updated, which makes a new version.
 */
function termsAgreed(snapshot) {
  return POLICY.confirmed && !!(snapshot && snapshot.policy && snapshot.policy.confirmed === true);
}

function oldTerms(bookingId) {
  return html(`<p>Not sent. This version was drafted before the contract terms were agreed.
      Open the booking and press <b>Save and update the quote</b>, then send the new version.</p>
    <p><a href="/admin/bookings/${bookingId}">Back to the booking</a></p>`, 409);
}

function sendButton(kind, id, label, enabled, why) {
  return `<form method="post" action="/admin/send/${kind}/${id}" class="inline" target="_blank">
      <button class="btn small" type="submit"${enabled ? '' : ` disabled title="${esc(why)}"`}>${label}</button>
    </form>`;
}

function docsCard(booking, contract, invoices, origin) {
  if (!contract) {
    return `<div class="card">
      <h2>Quote, agreement and invoices</h2>
      <p class="sub" style="margin-bottom:0">None yet, because nothing on this booking has a price.
        Fill in the price below (or add something from "Add to this quote"), then press
        <b>Save and update the quote</b>.</p>
    </div>`;
  }

  const confirmed = termsAgreed(JSON.parse(contract.snapshot));
  const outdated = POLICY.confirmed && !confirmed && contract.status !== 'void';
  const blocked = outdated ? 'Drafted before the terms were agreed. Save and update the quote first.' : 'Waiting on the last contract terms';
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
      Total <b>${dollars(contract.total)}</b>. To change anything, edit the booking below and press
      <b>Save and update the quote</b>.</p>
    ${outdated ? `<div class="warn"><strong>This version has the old draft terms.</strong>
      Press <b>Save and update the quote</b> below to make one with the agreed terms. The agreement and invoices can be sent after that.</div>` : ''}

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

    <p class="sub" style="margin:16px 0 0">Client links, if you want to paste one somewhere yourself:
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
  const follow = (await followupsReady(db)) ? await followupFor(db, id) : null;
  const quoteLink = contract && contract.quote_sent_at && contract.status !== 'void' ? `${origin}/q/${contract.token}` : null;

  const cart = new Map();
  for (const line of JSON.parse(booking.cart || '[]')) cart.set(line.slug, line.qty);
  const extras = JSON.parse(booking.extras || '[]');
  const isTs = (e) => /tablescape/i.test(e.label || '');
  const tsLine = extras.find(isTs);
  const otherExtras = extras.filter((e) => !isTs(e));
  const ts = inquiry ? tablescapeFrom(null, inquiry.message) : { guests: null, setting: null, theme: null };

  // What this booking is: only these sections are shown open.
  const has = {
    music: !!booking.music_package || booking.music_price > 0,
    rentals: cart.size > 0,
    tablescape: !!tsLine || /tablescape/i.test((inquiry && inquiry.package_type) || ''),
    extras: otherExtras.length > 0,
  };

  const f = (name, label, value, type = 'text', extra = '') =>
    `<div><label for="${name}">${label}</label>
     <input id="${name}" name="${name}" type="${type}" value="${esc(value == null ? '' : value)}" ${extra}></div>`;
  const money = (c) => (c ? (c / 100).toFixed(2) : '');

  const itemRow = (it) => `
    <tr>
      <td>${esc(it.name)}${it.listed ? '' : ' <span class="sub">(package only)</span>'}
        <div class="sub">${dollars(it.unit_price)} each${it.min_qty > 1 ? `, minimum ${it.min_qty}` : ''}${it.delivery_only ? ', delivery only' : ''} &middot; ${it.total_qty} owned</div></td>
      <td class="num"><input class="qty" type="number" name="qty_${esc(it.slug)}" min="0" max="${it.total_qty}"
             value="${cart.get(it.slug) || 0}" aria-label="${esc(it.name)} quantity"></td>
    </tr>`;
  const chosenItems = itemRows.filter((it) => cart.has(it.slug));
  const otherItems = itemRows.filter((it) => !cart.has(it.slug));
  const catalogTable = (rows) => {
    let last = null;
    return `<div class="scroll"><table><tbody>${rows.map((it) => {
      const h = it.category !== last ? `<tr><td colspan="2"><h3 style="margin:10px 0 0">${esc(it.category)}</h3></td></tr>` : '';
      last = it.category;
      return h + itemRow(it);
    }).join('')}</tbody></table></div>`;
  };

  const musicFields = `
    <div class="grid">
      <div><label for="music_package">Package</label>
        <input id="music_package" name="music_package" list="music-packages" value="${esc(booking.music_package || '')}">
        <datalist id="music-packages">${MUSIC_PACKAGES.map((p) => `<option value="${esc(p.name)}" data-price="${p.price}">`).join('')}</datalist></div>
      ${f('music_price', 'Price', money(booking.music_price), 'text', 'inputmode="decimal"')}
    </div>`;

  const deliveryFields = `
    <div class="grid">
      <div>
        <label for="fulfilment">Delivery or pickup</label>
        <select id="fulfilment" name="fulfilment">
          <option value="pickup"${booking.fulfilment === 'pickup' ? ' selected' : ''}>They collect and return</option>
          <option value="delivery"${booking.fulfilment === 'delivery' ? ' selected' : ''}>We deliver and collect</option>
        </select>
      </div>
      <div data-when-delivery>${f('delivery_address', 'Delivery address', booking.delivery_address).replace(/^<div>|<\/div>$/g, '')}</div>
      <div data-when-delivery>${f('delivery_fee', 'Delivery fee', money(booking.delivery_fee), 'text', 'inputmode="decimal"').replace(/^<div>|<\/div>$/g, '')}</div>
    </div>
    <details style="margin-top:12px"><summary class="sub" style="cursor:pointer">Rental times: ${esc(booking.rental_start ? `${prettyMoment(booking.rental_start)} to ${prettyMoment(booking.rental_end)}` : 'the day before at 10am to the day after at 10am')}</summary>
      <div class="grid">
        ${f('rental_start', 'Starts', (booking.rental_start || '').slice(0, 16), 'datetime-local')}
        ${f('rental_end', 'Ends', (booking.rental_end || '').slice(0, 16), 'datetime-local')}
      </div>
      <p class="sub">Change only when a venue needs something else. Nashville time.</p>
    </details>`;

  const tsFields = `
    ${ts.guests || ts.setting || ts.theme ? `<p class="sub" style="margin:0">${[ts.guests && `${esc(ts.guests)} guests`, ts.setting && esc(ts.setting),
      ts.theme && (/^https?:\/\//.test(ts.theme) ? `<a href="${esc(ts.theme)}" target="_blank" rel="noopener noreferrer">inspiration</a>` : esc(ts.theme))]
      .filter(Boolean).join(' &middot; ')}</p>` : ''}
    <div class="grid" style="grid-template-columns:2fr 1fr">
      <div><label for="ts_label">Line on the quote</label>
        <input id="ts_label" name="extra_label" value="${esc(tsLine ? tsLine.label : `Custom tablescape design${ts.guests ? ` for ${ts.guests} guests` : ''}`)}"></div>
      <div><label for="ts_amount">Design price</label>
        <input id="ts_amount" name="extra_amount" inputmode="decimal" value="${tsLine ? money(tsLine.amount) : ''}" placeholder="from 500.00"></div>
    </div>`;

  const extraRow = (e, i) => `
    <div class="grid" style="grid-template-columns:2fr 1fr">
      <div><label for="xl${i}">Description</label><input id="xl${i}" name="extra_label" value="${esc(e.label || '')}"></div>
      <div><label for="xa${i}">Amount</label><input id="xa${i}" name="extra_amount" inputmode="decimal" value="${e.amount != null ? money(e.amount) || '0.00' : ''}"></div>
    </div>`;

  // Everything this booking does not have yet, behind one fold.
  const addable = [
    !has.music && `<h3>Music</h3>${musicFields}`,
    !has.rentals && `<h3>Rental items</h3>${catalogTable(itemRows)}${deliveryFields}`,
    !has.tablescape && `<h3>Custom tablescape</h3>${tsFields}`,
    `<h3>Another line</h3><p class="sub" style="margin:0">A travel charge, a discount (use a minus sign), anything else.</p>${extraRow({}, 99)}`,
  ].filter(Boolean).join('');

  const conflictBox = conflicts.length ? `<div class="${conflicts.some((c) => c.short) ? 'bad' : 'warn'}">
      <strong>Inventory overlap on these dates.</strong>
      <ul style="margin:6px 0 0;padding-left:20px">${conflicts.map((c) => `<li>${esc(c.name)}: this booking wants ${c.wanted}, you own ${c.owned}.
        ${c.held ? `${c.held} already held by confirmed bookings.` : ''}
        ${c.pending ? `${c.pending} in bookings not yet confirmed.` : ''}
        <span class="sub">(${esc(c.others.join(', '))})</span></li>`).join('')}</ul>
    </div>` : '';

  const wants = [has.music && 'Music', has.rentals && 'Rentals', has.tablescape && 'Tablescape'].filter(Boolean);

  return layout({
    title: booking.client_name, who, flash, active: '/admin/bookings',
    body: `
    <p class="sub" style="margin:0 0 4px"><a href="/admin">Home</a> / ${bookingRef(booking.id)}</p>
    <h1>${esc(booking.client_name)}</h1>
    <p class="sub">${esc(prettyDate(booking.event_date) || 'No date set')} &middot; ${pill(booking.status)}
      ${wants.length ? ' &middot; ' + wants.join(' + ') : ''}</p>

    ${booking.status === 'new' && (contract || booking.source === 'website') ? `<div class="warn"><strong>Drafted automatically from their inquiry.</strong>
      Check it over, then send the quote.</div>` : ''}
    ${conflictBox}

    ${docsCard(booking, contract, invoices, origin)}

    ${followupCard(follow, quoteLink)}

    ${inquiry ? `<details class="card"><summary style="cursor:pointer"><b>What they wrote</b> <span class="sub">(${esc(shortDate(inquiry.received_at))})</span></summary>
      <table style="margin-top:12px">
        ${[['Wants', inquiry.package_type], ['Music', real(inquiry.music_package)], ['Rentals', real(inquiry.rental_items)],
           ['Delivery', real(inquiry.rental_delivery)], ['Delivery address', real(inquiry.delivery_address)],
           ['Venue', real(inquiry.venue_address)], ['Estimated', inquiry.estimated_total],
           ['Heard about us', inquiry.heard_from], ['Message', inquiry.message]]
          .filter(([, v]) => v).map(([k, v]) => `<tr><td class="sub" style="width:1%;white-space:nowrap">${k}</td><td style="white-space:pre-wrap">${esc(v)}</td></tr>`).join('')}
      </table></details>` : ''}

    <form method="post" action="/admin/bookings/${booking.id}">
      <div class="card">
        <h2>Client and event</h2>
        <div class="grid">
          ${f('client_name', 'Name', booking.client_name)}
          ${f('client_email', 'Email', booking.client_email, 'email')}
          ${f('client_phone', 'Phone', booking.client_phone, 'tel')}
          ${f('event_date', 'Event date', booking.event_date, 'date')}
          ${f('venue_name', 'Venue name', booking.venue_name)}
          ${f('venue_address', 'Venue address', booking.venue_address)}
        </div>
      </div>

      ${has.music ? `<div class="card"><h2>Music</h2>${musicFields}</div>` : ''}

      ${has.rentals ? `<div class="card"><h2>Rentals</h2>
        ${catalogTable(chosenItems)}
        <p class="sub">Packages and volume discounts are applied automatically, at the cheapest combination. Set a quantity to 0 to remove an item.</p>
        ${deliveryFields}
        <details style="margin-top:14px"><summary class="btn small ghost">Add more rental items</summary>
          ${catalogTable(otherItems)}
        </details>
      </div>` : ''}

      ${has.tablescape ? `<div class="card"><h2>Custom tablescape</h2>${tsFields}</div>` : ''}

      ${has.extras ? `<div class="card"><h2>Other lines</h2>
        <p class="sub" style="margin:0">Clear a description to remove its line.</p>
        ${otherExtras.map(extraRow).join('')}</div>` : ''}

      <details class="card"><summary style="cursor:pointer"><b>Add to this quote</b>
        <span class="sub">${[!has.music && 'music', !has.rentals && 'rentals', !has.tablescape && 'a tablescape', 'another line'].filter(Boolean).join(', ')}</span></summary>
        ${addable}
      </details>

      <details class="card"${booking.notes && booking.status !== 'new' ? '' : ''}><summary style="cursor:pointer"><b>Status and notes</b>
        <span class="sub">${esc({ new: 'new, not reviewed', draft: 'in progress', confirmed: 'confirmed', cancelled: 'cancelled' }[booking.status] || booking.status)}</span></summary>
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
      </details>

      <div class="row" style="margin-bottom:26px">
        <button class="btn" type="submit" name="then" value="generate">Save and update the quote</button>
        <button class="btn ghost" type="submit" name="then" value="save">Save only</button>
      </div>
    </form>
    <script>
      // Show the delivery fields only for a delivery, and fill a music price
      // when a known package is picked. The page works without this.
      (function () {
        document.querySelectorAll('#fulfilment').forEach(function (sel) {
          function sync() {
            document.querySelectorAll('[data-when-delivery]').forEach(function (el) { el.hidden = sel.value !== 'delivery'; });
          }
          sel.addEventListener('change', sync); sync();
        });
        var pkg = document.getElementById('music_package'), price = document.getElementById('music_price');
        if (pkg && price) pkg.addEventListener('change', function () {
          var o = document.querySelector('#music-packages option[value="' + pkg.value.replace(/"/g, '') + '"]');
          if (o) price.value = (Number(o.dataset.price) / 100).toFixed(2);
        });
      })();
    </script>`,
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
  if (inquiryId) {
    // Filled from the inquiry the same way a new one is drafted, documents included.
    const id = await bookingFromOlderInquiry(db, inquiryId);
    if (!id) return notFound('inquiry');
    return redirect(`/admin/bookings/${id}`, 'Booking made from their inquiry. Check it over, then send the quote.');
  }
  const now = nowIso();
  const res = await db.prepare(`
    INSERT INTO bookings (created_at, updated_at, client_name, client_email, cart, extras, status, source)
    VALUES (?, ?, 'New client', '', '[]', '[]', 'draft', 'manual')`).bind(now, now).run();
  return redirect(`/admin/bookings/${res.meta.last_row_id}`,
    'Booking started. Fill in the client, then add what they want from "Add to this quote".');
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
    // A line needs both a description and an amount. A tablescape row whose
    // price is not set yet stays off the quote rather than showing $0.
    if (!label || String(amounts[i] == null ? '' : amounts[i]).trim() === '') return;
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
    const { version, snapshot, unchanged } = await generateVersion(env.augustine_inquiries, bookingId);
    await env.augustine_inquiries.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'")
      .bind(bookingId).run();
    return redirect(`/admin/bookings/${bookingId}`, unchanged
      ? `Saved. Nothing on the quote changed, so the documents and links stay as they are (${dollars(snapshot.money.total)}).`
      : `Saved. The quote is updated to ${dollars(snapshot.money.total)}${version > 1 ? '; the previous version and any unsent links are replaced' : ''}.`);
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
    return html(`<p>Not sent. Some contract terms are still placeholders.</p>
      <p><a href="/admin">Back</a></p>`, 409);
  }

  // Emailing a document is contacting them. Tracking must never stop a send.
  const contacted = async (bookingId, what) => {
    try {
      if (await followupsReady(db)) await recordContact(db, bookingId, `You emailed the ${what}`, now);
    } catch (err) {
      console.error('contact not recorded:', err && err.message);
    }
  };

  if (kind === 'invoice') {
    const v = await db.prepare(`SELECT v.*, b.client_name, b.client_email, c.snapshot
      FROM invoices v JOIN bookings b ON b.id = v.booking_id LEFT JOIN contracts c ON c.id = v.contract_id
      WHERE v.id = ?`).bind(id).first();
    if (!v || v.status === 'void') return notFound('invoice');
    if (!termsAgreed(JSON.parse(v.snapshot))) return oldTerms(v.booking_id);
    await db.prepare("UPDATE invoices SET sent_at = COALESCE(sent_at, ?), status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END WHERE id = ?")
      .bind(now, id).run();
    await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(v.booking_id).run();
    await contacted(v.booking_id, 'invoice');
    const mail = composeEmail('invoice', { name: v.client_name, link: `${origin}/i/${v.token}`, snapshot: JSON.parse(v.snapshot), invoice: v });
    return redirect(gmailComposeUrl({ to: v.client_email, from: SEND_FROM, ...mail }));
  }

  const c = await db.prepare(`SELECT c.*, b.client_name, b.client_email FROM contracts c
    JOIN bookings b ON b.id = c.booking_id WHERE c.id = ?`).bind(id).first();
  if (!c || c.status === 'void') return notFound('document');
  await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(c.booking_id).run();

  if (kind === 'quote') {
    await db.prepare('UPDATE contracts SET quote_sent_at = COALESCE(quote_sent_at, ?) WHERE id = ?').bind(now, id).run();
    await contacted(c.booking_id, 'quote');
    const mail = composeEmail('quote', { name: c.client_name, link: `${origin}/q/${c.token}`, snapshot: JSON.parse(c.snapshot) });
    return redirect(gmailComposeUrl({ to: c.client_email, from: SEND_FROM, ...mail }));
  }

  if (kind === 'contract') {
    if (c.status === 'signed') return redirect(`/admin/bookings/${c.booking_id}`, 'Already signed.');
    if (!termsAgreed(JSON.parse(c.snapshot))) return oldTerms(c.booking_id);
    await db.prepare("UPDATE contracts SET sent_at = COALESCE(sent_at, ?), status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END WHERE id = ?")
      .bind(now, id).run();
    await contacted(c.booking_id, 'agreement');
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
    if (path === '/admin/bookings/add') return savePastBooking(env, who, body);
    if (path === '/admin/inventory') return saveInventory(env, body);
    if (path === '/admin/inquiries/new') return saveInquiry(env, who, body);
    if (path === '/admin/inquiries/test-alert') return testAlert(env);
    if ((m = /^\/admin\/bookings\/(\d+)\/contact$/.exec(path))) return contactAction(env, int(m[1]), body);
    if ((m = /^\/admin\/bookings\/(\d+)\/write$/.exec(path))) return writeTo(env, int(m[1]), body);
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
  if (path === '/admin/inquiries') return inquiryList(env, who, flash);
  if (path === '/admin/inquiries/new') return (await followupsReady(env.augustine_inquiries)) ? inquiryForm(who) : notReady(who);
  if (path === '/admin/bookings/add') return pastBookingForm(env, who, { flash });
  if (path === '/admin/bookings') return bookingList(env, who, flash, url.searchParams.get('show') || 'upcoming');
  if (path === '/admin/invoices') return invoiceList(env, who, flash);
  if (path === '/admin/inventory') return inventory(env, who, flash);
  if ((m = /^\/admin\/bookings\/(\d+)$/.exec(path))) return bookingDetail(env, int(m[1]), who, flash, url.origin);
  if ((m = /^\/admin\/preview\/(quote|contract|invoice)\/(\d+)$/.exec(path))) return preview(env, m[1], int(m[2]));

  return notFound('page');
}
