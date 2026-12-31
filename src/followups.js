/**
 * Inquiry tracking: who Becca is waiting on, who is waiting on her, and when
 * to remind her (owners, 2026-12-30).
 *
 * An inquiry is a booking that is not confirmed yet, whatever it came through.
 *
 *   unanswered  nobody has contacted them; flagged the morning after it arrives,
 *               and every morning until she answers or closes it
 *   waiting     she contacted them (or they replied) and the wait is still running
 *   due         the wait ran out: time to reach out
 *   quiet       reminded REMINDERS times with no reply
 *   (null)      booked, declined, or the date has passed: nothing to chase
 *
 * A client's reply is never detected. Becca taps "They replied" (Justin,
 * 2026-12-30), which clears the reminder and starts the wait again, so an
 * inquiry nobody closed still comes back rather than being forgotten.
 *
 * Nothing here contacts a client. The morning run writes only to Becca.
 */

import { nowIso, loadCatalog, bookingFromInquiry, insertBooking } from './documents.js';
import { prettyDate } from './contract.js';
import { notifyOwners } from './email.js';

// The numbers to change if the timing feels wrong.
export const TIMING = {
  unansweredDays: 1,   // a new inquiry nobody has answered
  waitDays: 14,        // since the last contact
  soonWaitDays: 5,     // the same, when the event is close
  soonWithinDays: 60,  // what "close" means
  reminders: 2,        // then it moves to Gone quiet
  hour: 7,             // Nashville time. wrangler.jsonc has to run at this hour too
};

const ALERT_TO = 'raugustinemusic@gmail.com';
const CONSOLE = 'https://augustineevents.com/admin';

export const CHANNELS = {
  website: 'Website form',
  ad: 'Facebook or Instagram ad',
  facebook: 'Facebook',
  instagram: 'Instagram',
  theknot: 'The Knot',
  weddingwire: 'WeddingWire',
  text: 'Text',
  call: 'Phone call',
  email: 'Email',
  referral: 'Friend or referral',
  other: 'Somewhere else',
};
// What she can pick by hand. The other two arrive by themselves.
export const MANUAL_CHANNELS = Object.keys(CHANNELS).filter((k) => k !== 'website' && k !== 'ad');

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

const localParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

/** The Nashville calendar day and hour of a moment. */
export function local(when) {
  const p = Object.fromEntries(localParts.formatToParts(new Date(when)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const latest = (...isos) => isos.filter(Boolean).sort().pop() || null;

/**
 * Where one inquiry stands today. Whole calendar days, so something that came
 * in yesterday afternoon is already on this morning's list.
 */
export function assess(r, today) {
  if (r.status !== 'new' && r.status !== 'draft') return null;
  if (r.event_date && r.event_date < today) return null;
  if (r.quiet_at) return { state: 'quiet', since: local(r.quiet_at).day };

  const spoke = latest(r.last_contact_at, r.replied_at);
  if (!spoke) {
    const since = local(r.started_at).day;
    const dueOn = addDays(since, TIMING.unansweredDays);
    return { state: 'unanswered', since, dueOn, needs: dueOn <= today };
  }

  const soon = !!r.event_date && daysBetween(today, r.event_date) <= TIMING.soonWithinDays;
  const wait = soon ? TIMING.soonWaitDays : TIMING.waitDays;
  // A reminder she has not acted on yet stays on the list while the next wait runs.
  const outstanding = !!r.reminded_at && r.reminded_at > spoke;
  const dueOn = addDays(local(latest(spoke, r.reminded_at)).day, wait);
  const due = dueOn <= today;
  return {
    state: due || outstanding ? 'due' : 'waiting',
    since: local(spoke).day,
    theirs: !!r.replied_at && r.replied_at === spoke,
    dueOn, due, soon, needs: due || outstanding,
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** False until migration 0012 is applied, so the console never breaks without it. */
export async function followupsReady(db) {
  try {
    await db.prepare('SELECT booking_id FROM followups LIMIT 1').first();
    return true;
  } catch {
    return false;
  }
}

// Documents sent before tracking existed count as contact too.
const SELECT = `
  SELECT b.id, b.status, b.source, b.client_name, b.client_email, b.client_phone, b.event_date,
         f.channel, f.replied_at, f.reminded_at, f.quiet_at, COALESCE(f.reminders, 0) AS reminders,
         f.last_contact_at AS logged_at,
         COALESCE(f.received_at, i.received_at, b.created_at) AS started_at,
         i.package_type,
         (SELECT MAX(MAX(COALESCE(c.quote_sent_at, ''), COALESCE(c.sent_at, ''))) FROM contracts c WHERE c.booking_id = b.id) AS docs_at,
         (SELECT MAX(v.sent_at) FROM invoices v WHERE v.booking_id = b.id) AS invoiced_at,
         (SELECT c.total FROM contracts c WHERE c.booking_id = b.id ORDER BY version DESC LIMIT 1) AS total
    FROM bookings b
    LEFT JOIN followups f ON f.booking_id = b.id
    LEFT JOIN inquiries i ON i.id = b.inquiry_id`;

function shape(r, today) {
  const row = { ...r, last_contact_at: latest(r.logged_at, r.docs_at, r.invoiced_at) };
  row.from = CHANNELS[r.channel] || (r.source === 'website' ? CHANNELS.website : 'Added by hand');
  row.at = assess(row, today);
  return row;
}

/** Every open inquiry with where it stands, the most pressing first. */
export async function openInquiries(db, now = nowIso()) {
  const today = local(now).day;
  const { results } = await db.prepare(`${SELECT}
    WHERE b.status IN ('new', 'draft') AND (b.event_date IS NULL OR b.event_date >= ?)`).bind(today).all();
  const rank = { unanswered: 0, due: 1, waiting: 2, quiet: 3 };
  return results.map((r) => shape(r, today)).filter((r) => r.at)
    .sort((a, b) => rank[a.at.state] - rank[b.at.state]
      || String(a.at.dueOn || a.at.since).localeCompare(String(b.at.dueOn || b.at.since)) || a.id - b.id);
}

export async function followupFor(db, bookingId, now = nowIso()) {
  const r = await db.prepare(`${SELECT} WHERE b.id = ?`).bind(bookingId).first();
  if (!r) return null;
  const log = await db.prepare('SELECT at, what FROM contact_log WHERE booking_id = ? ORDER BY id DESC LIMIT 30').bind(bookingId).all();
  return { ...shape(r, local(now).day), log: log.results };
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

export const log = (db, id, what, at) =>
  db.prepare('INSERT INTO contact_log (booking_id, at, what) VALUES (?, ?, ?)').bind(id, at, what).run();
const ensure = (db, id) => db.prepare('INSERT OR IGNORE INTO followups (booking_id) VALUES (?)').bind(id).run();

/** Becca reached out. The wait starts again; the count of reminders stands until they reply. */
export async function recordContact(db, id, what = 'You contacted them', at = nowIso()) {
  await ensure(db, id);
  // Writing to someone who had gone quiet is a fresh start.
  await db.prepare(`UPDATE followups SET last_contact_at = ?,
      reminders = CASE WHEN quiet_at IS NULL THEN reminders ELSE 0 END, quiet_at = NULL WHERE booking_id = ?`).bind(at, id).run();
  await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(id).run();
  await log(db, id, what, at);
}

export async function recordReply(db, id, at = nowIso()) {
  await ensure(db, id);
  await db.prepare('UPDATE followups SET replied_at = ?, reminders = 0, quiet_at = NULL WHERE booking_id = ?').bind(at, id).run();
  await db.prepare("UPDATE bookings SET status = 'draft' WHERE id = ? AND status = 'new'").bind(id).run();
  await log(db, id, 'They replied', at);
}

/** They booked, however they said so. Signing the agreement does the same by itself. */
export async function recordBooked(db, id, at = nowIso()) {
  const r = await db.prepare("UPDATE bookings SET status = 'confirmed', updated_at = ? WHERE id = ? AND status IN ('new', 'draft')").bind(at, id).run();
  if (!r.meta.changes) return false;
  await log(db, id, 'They booked', at);
  return true;
}

/** They said no. Only an open inquiry can be closed this way, never a confirmed booking. */
export async function recordNo(db, id, at = nowIso()) {
  const r = await db.prepare("UPDATE bookings SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('new', 'draft')").bind(at, id).run();
  if (!r.meta.changes) return false;
  await log(db, id, 'They said no', at);
  return true;
}

/**
 * Store an inquiry that did not come through the website form: one Becca adds
 * by hand, or an ad lead. Returns { id, existing }.
 */
export async function addInquiry(db, d, now = nowIso()) {
  if (d.external_id) {
    const seen = await db.prepare('SELECT booking_id FROM followups WHERE external_id = ?').bind(d.external_id).first();
    if (seen) return { id: seen.booking_id, existing: true };
  }
  const received = d.received_at || now;
  const [first, ...rest] = String(d.name || '').trim().split(/\s+/);
  const row = {
    first_name: first || null, last_name: rest.join(' ') || null, email: d.email || null,
    event_date: d.event_date || null, package_type: d.package_type || null, message: d.message || null,
  };
  // The inquiry row keeps their words, so the booking page shows them as it does for the form.
  const inq = await db.prepare(`INSERT INTO inquiries (received_at, first_name, last_name, email, event_date,
      package_type, message, heard_from, email_sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`)
    .bind(received, row.first_name, row.last_name, row.email, row.event_date, row.package_type, row.message, CHANNELS[d.channel])
    .run();
  const { catalog } = await loadCatalog(db);
  const b = bookingFromInquiry(row, null, catalog);
  const id = await insertBooking(db, inq.meta.last_row_id, b, {
    status: 'new', source: d.channel === 'ad' ? 'ad' : 'manual', notes: b.notes.join('\n'),
  });
  if (d.phone) await db.prepare('UPDATE bookings SET client_phone = ? WHERE id = ?').bind(d.phone, id).run();
  await db.prepare('INSERT INTO followups (booking_id, channel, external_id, received_at) VALUES (?, ?, ?, ?)')
    .bind(id, d.channel, d.external_id || null, received).run();
  await log(db, id, `Inquiry received: ${CHANNELS[d.channel]}`, received);
  if (d.answered) await recordContact(db, id, 'You contacted them', now);
  return { id, existing: false };
}

// ---------------------------------------------------------------------------
// The message to start from
// ---------------------------------------------------------------------------

export function draftMessage(r, quoteLink) {
  const name = String(r.client_name || '').split(' ')[0];
  const hi = `Hi ${name && !/^(unnamed|new)$/i.test(name) ? name : 'there'},`;
  const date = r.event_date ? prettyDate(r.event_date) : '';
  const sign = 'Becca\nAugustine Music & Events';
  if (r.at && r.at.state === 'unanswered') {
    return {
      subject: date ? `Your event on ${date}` : 'Your event',
      body: r.total != null
        ? `${hi}\n\nThank you for reaching out${date ? ` about ${date}` : ''}! I have everything you sent and will get your quote over to you shortly. Is there anything you would like to add or change in the meantime?\n\n${sign}`
        : `${hi}\n\nThank you for reaching out${date ? ` about ${date}` : ''}! I would love to hear more about what you are planning. ${date ? 'Where will it be' : 'Do you have a date and a venue yet'}, and is there anything you already have in mind?\n\nOnce I know a little more I can put a quote together for you.\n\n${sign}`,
    };
  }
  const about = quoteLink ? `the quote I sent you${date ? ` for ${date}` : ''}` : date ? `your event on ${date}` : 'your event';
  const link = quoteLink ? `\n\nHere it is again:\n${quoteLink}` : '';
  const last = r.reminders >= TIMING.reminders;
  return {
    subject: date ? `Checking in about ${date}` : 'Checking in about your event',
    body: last
      ? `${hi}\n\nI wanted to check in one last time about ${about}. If you have gone another way, that is completely fine, just let me know. If you are still deciding, I am happy to answer anything.${link}\n\n${sign}`
      : `${hi}\n\nI wanted to check in about ${about}. Do you have any questions, or is there anything you would like to change?${link}\n\n${sign}`,
  };
}

// ---------------------------------------------------------------------------
// The morning run
// ---------------------------------------------------------------------------

/**
 * A phone alert through ntfy. NTFY_URL is a Worker secret holding the whole
 * address, topic included: anyone who knows the topic can read it, and this
 * repo is public. For the same reason the text never says who a client is.
 */
export async function phoneAlert(env, { title, text }) {
  if (!env.NTFY_URL) return { sent: false, why: 'not set up' };
  try {
    const res = await fetch(env.NTFY_URL, {
      method: 'POST',
      headers: { Title: title, Click: CONSOLE, ...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}) },
      body: text,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
    return { sent: true };
  } catch (err) {
    console.error('phone alert failed:', err && err.message);
    return { sent: false, why: 'failed' };
  }
}

const ago = (day, today) => {
  const n = daysBetween(day, today);
  return n <= 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`;
};

/** "Sent a quote 14 days ago" in words, for the lists and the email. */
export function standing(r, today) {
  const a = r.at;
  if (a.state === 'unanswered') return `Came in ${ago(a.since, today)}, not answered yet`;
  if (a.state === 'quiet') return `Gone quiet since ${prettyDate(a.since)}`;
  return `${a.theirs ? 'They last replied' : 'You last contacted them'} ${ago(a.since, today)}`;
}

const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

export function morningEmail({ unanswered, due, quiet }, today) {
  const line = (r) => `- ${r.client_name}${r.event_date ? `, ${prettyDate(r.event_date)}` : ''} (${r.from})\n  ${standing(r, today)}\n  ${CONSOLE}/bookings/${r.id}#follow-up`;
  const n = unanswered.length + due.length;
  const part = (title, rows) => (rows.length ? `${title}\n\n${rows.map(line).join('\n\n')}` : null);
  return {
    subject: n ? `${people(n)} to contact today` : `${people(quiet.length)} moved to Gone quiet`,
    text: [
      'Good morning Becca,',
      part('NOT ANSWERED YET', unanswered),
      part('TIME TO CHECK IN', due),
      part(`MOVED TO GONE QUIET (reminded ${TIMING.reminders} times, no reply)`, quiet),
      `Each link has a message ready to edit and send. If someone already wrote back, tap "They replied" and the reminder stops.`,
    ].filter(Boolean).join('\n\n'),
  };
}

/**
 * Once a morning: tell Becca who to contact. Sends first and records after, so
 * if nothing could be delivered the reminder is not used up and tries again
 * tomorrow. A morning with nobody to contact sends nothing.
 */
export async function runMorning(env, now = nowIso()) {
  const db = env.augustine_inquiries;
  const { day: today, hour } = local(now);
  // Two triggers cover summer and winter time; only the one at the right hour acts.
  if (hour !== TIMING.hour) return { skipped: 'not the hour' };
  if (!(await followupsReady(db))) return { skipped: 'migration 0012 is not applied' };
  const claim = await db.prepare('INSERT OR IGNORE INTO followup_runs (day, ran_at) VALUES (?, ?)').bind(today, now).run();
  if (!claim.meta.changes) return { skipped: 'already ran today' };

  const rows = await openInquiries(db, now);
  const unanswered = rows.filter((r) => r.at.state === 'unanswered' && r.at.needs);
  const ripe = rows.filter((r) => r.at.state === 'due' && r.at.due);
  const due = ripe.filter((r) => r.reminders < TIMING.reminders);
  const quiet = ripe.filter((r) => r.reminders >= TIMING.reminders);
  const n = unanswered.length + due.length;
  if (!n && !quiet.length) return { contact: 0, quiet: 0 };

  const [mail, phone] = await Promise.all([
    notifyOwners(env, { ...morningEmail({ unanswered, due, quiet }, today), to: [ALERT_TO] }),
    n ? phoneAlert(env, { title: 'Augustine follow-ups', text: `You have ${people(n)} to contact today. Tap to see the list.` }) : { sent: false },
  ]);
  if (!mail.sent && !phone.sent) {
    await db.prepare('DELETE FROM followup_runs WHERE day = ?').bind(today).run();
    console.error('follow-up reminders: nothing could be delivered,', n, 'to contact');
    return { failed: true };
  }

  for (const r of due) {
    await ensure(db, r.id);
    await db.prepare('UPDATE followups SET reminders = reminders + 1, reminded_at = ? WHERE booking_id = ?').bind(now, r.id).run();
    await log(db, r.id, `Reminder ${r.reminders + 1} of ${TIMING.reminders} sent to you`, now);
  }
  for (const r of quiet) {
    await db.prepare('UPDATE followups SET quiet_at = ? WHERE booking_id = ?').bind(now, r.id).run();
    await log(db, r.id, 'Moved to Gone quiet', now);
  }
  return { contact: n, quiet: quiet.length, mail: mail.sent, phone: phone.sent };
}

// ---------------------------------------------------------------------------
// Ad leads, posted by JB Home
// ---------------------------------------------------------------------------

const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

async function sameSecret(a, b) {
  const h = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * POST /api/leads, Authorization: Bearer <LEADS_TOKEN>.
 * { external_id, name, email, phone, event_date, message, received_at }
 * Sending the same external_id twice is safe. Without the secret the path does not exist.
 */
export async function receiveLead(request, env) {
  const reply = (body, status) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  if (!env.LEADS_TOKEN) return new Response(null, { status: 404 });
  const given = /^Bearer (.+)$/.exec(request.headers.get('authorization') || '');
  if (!given || !(await sameSecret(given[1], env.LEADS_TOKEN))) return reply({ ok: false, error: 'Not allowed.' }, 401);
  if (request.method !== 'POST') return reply({ ok: false, error: 'Use POST.' }, 405);

  const raw = await request.text();
  if (raw.length > 16 * 1024) return reply({ ok: false, error: 'Too large.' }, 413);
  let p;
  try { p = JSON.parse(raw); } catch { p = null; }
  if (!p || typeof p !== 'object') return reply({ ok: false, error: 'Could not read that.' }, 400);

  const external = text(String(p.external_id == null ? '' : p.external_id), 100);
  const lead = { channel: 'ad', external_id: external, name: text(p.name, 120), email: text(p.email, 200), phone: text(p.phone, 40) };
  if (!external || !(lead.email || lead.phone)) return reply({ ok: false, error: 'Needs external_id and an email or phone.' }, 422);

  const date = text(p.event_date, 100);
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(date || '');
  const received = Date.parse(p.received_at);
  if (!(await followupsReady(env.augustine_inquiries))) return reply({ ok: false, error: 'Not ready yet.' }, 503);
  const out = await addInquiry(env.augustine_inquiries, {
    ...lead,
    event_date: iso ? date : null,
    message: [text(p.message, 4000), date && !iso ? `Event date, as they wrote it: ${date}` : null].filter(Boolean).join('\n\n') || null,
    received_at: received > 0 && received <= Date.now() ? new Date(received).toISOString() : null,
  });
  return reply({ ok: true, booking_id: out.id, existing: out.existing }, out.existing ? 200 : 201);
}
