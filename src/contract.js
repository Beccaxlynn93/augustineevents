/**
 * Building and rendering a rental agreement.
 *
 * Two halves, and the split matters:
 *
 *   buildSnapshot()  reads the live catalog ONCE and freezes everything the
 *                    agreement says into a plain object.
 *   renderSnapshot() turns that object into HTML and reads nothing else.
 *
 * Rendering never touches the database. That is the whole design. A contract
 * signed in September must still read the September prices after Becca raises
 * them in November, and the only reliable way to guarantee that is for the
 * renderer to have no way of finding out what today's prices are.
 *
 * This file is pure: no Worker globals, no bindings, no fetch. It runs unchanged
 * in node for the tests.
 *
 * WORDING: the agreement below is a first pass, written from terms the business
 * already operates by (48 hour rental period, approval required bookings, per
 * item replacement costs from the inventory workbook). It has NOT been reviewed
 * by a Tennessee attorney and should be before it goes to a client. See
 * src/policy.js.
 *
 * House copy rule: no em dashes or en dashes anywhere in client facing text.
 */

import { resolveCart, describeQuote } from '../js/pricing.js';
import { POLICY, depositFor, balanceDaysBefore, balanceDueDate } from './policy.js';

/**
 * Money for a contract: $1,675.00, not $1,675 and not $1675.00.
 *
 * js/pricing.js exports its own `dollars`, which omits the thousands separator.
 * That is right for a line in a booking form and wrong here. A four figure total
 * printed as $1675.00 is one glance away from being read as $167.50, and this
 * number is the one a client is agreeing to pay. Deliberately a separate
 * function rather than a change to the shared helper, because changing that
 * would move every price on the public site.
 */
export function dollars(cents) {
  const neg = cents < 0;
  const n = Math.abs(cents);
  const whole = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}$${whole}.${String(n % 100).padStart(2, '0')}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];

/** 2027-06-12 becomes "June 12, 2027". Anything unexpected passes through. */
export function prettyDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso || '';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${d}, ${y}` : iso;
}

/** "2027-06-11T10:00:00Z" becomes "June 11, 2027 at 10:00am". */
export function prettyMoment(iso) {
  if (!iso) return '';
  const day = prettyDate(iso);
  const t = /T(\d{2}):(\d{2})/.exec(iso);
  if (!t) return day;
  let h = Number(t[1]);
  const suffix = h < 12 ? 'am' : 'pm';
  if (h === 0) h = 12; else if (h > 12) h -= 12;
  return `${day} at ${h}:${t[2]}${suffix}`;
}

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The default 48 hour window around an event: the day before at 10am to the day
 * after at 10am. Becca overrides it per booking when a venue needs something
 * else, which is why the booking carries explicit timestamps.
 */
export function defaultWindow(eventDate, hours = POLICY.rental_period_hours) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate || '')) return { start: null, end: null };
  const [y, m, d] = eventDate.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, d, 10, 0, 0));
  start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(start.getTime() + hours * 3600 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * Freeze a booking into a contract snapshot.
 *
 * Throws when the cart cannot be priced. That is the one place in this codebase
 * where a pricing failure is allowed to stop the work: an inquiry is a lead and
 * must never be rejected, but a contract is a legal document and an agreement
 * stating a total nobody can reproduce is worse than no agreement. The console
 * shows the error and Becca fixes the cart.
 *
 * @param booking  a row from the bookings table (cart already parsed to an array)
 * @param catalog  buildCatalog output, read live, exactly once, here
 * @param policy   src/policy.js POLICY, overridable in tests
 */
export function buildSnapshot(booking, catalog, policy = POLICY) {
  const cart = Array.isArray(booking.cart) ? booking.cart : JSON.parse(booking.cart || '[]');
  const extras = (Array.isArray(booking.extras) ? booking.extras : JSON.parse(booking.extras || '[]'))
    .filter((e) => e && e.label && Number.isInteger(e.amount));

  // An empty cart is fine when something else carries a price: a music-only or
  // tablescape-only booking has no rental lines at all. A cart that has lines
  // but cannot be priced is not fine, and stops here.
  const quote = cart.length
    ? resolveCart(cart, catalog)
    : { lines: [], bundles: [], subtotal: 0, ok: true, errors: [], delivery_required: false };
  if (cart.length && !quote.lines.length) {
    throw new Error('Cannot price these rental items: ' + (quote.errors.join(' ') || 'check the quantities.'));
  }

  const deliveryFee = Number(booking.delivery_fee) || 0;
  const musicPrice = Number(booking.music_price) || 0;
  const extrasTotal = extras.reduce((sum, e) => sum + e.amount, 0);
  const total = quote.subtotal + deliveryFee + musicPrice + extrasTotal;
  if (total <= 0) {
    throw new Error('Nothing on this booking has a price yet. Add rental items, a music price or a line such as the tablescape design fee.');
  }

  const hasRental = quote.lines.length > 0;
  const hasMusic = musicPrice > 0 || !!booking.music_package;

  // Exhibit A. One row per distinct item actually going out of the door,
  // regardless of whether it was billed individually or absorbed into a bundle,
  // because what breaks is the physical object and not the line item.
  const exhibit = quote.lines.map((l) => {
    const item = catalog.items.get(l.slug);
    const each = item && item.replacement_cost != null ? item.replacement_cost : null;
    return {
      slug: l.slug,
      name: l.name,
      qty: l.qty,
      replacement_each: each,
      replacement_total: each == null ? null : each * l.qty,
      // True when the workbook figure is a stand in rather than a price anyone
      // can pay today. Printed with a footnote instead of as a firm number.
      estimated: !!(item && item.replacement_estimated),
    };
  });

  const replacementTotal = exhibit.reduce((sum, r) => sum + (r.replacement_total || 0), 0);
  const anyEstimated = exhibit.some((r) => r.estimated);

  const window = booking.rental_start && booking.rental_end
    ? { start: booking.rental_start, end: booking.rental_end }
    : defaultWindow(booking.event_date, policy.rental_period_hours);

  const hasTablescape = extras.some((e) => /tablescape/i.test(e.label));

  // One due date per booking. When it has already gone by (a late booking), the
  // date is left empty and the balance is due on signing instead.
  const balanceDays = balanceDaysBefore({ music: hasMusic, tablescape: hasTablescape }, policy);
  const dueDate = balanceDueDate(booking.event_date, balanceDays);
  const balanceDueOn = dueDate && dueDate > new Date().toISOString().slice(0, 10) ? dueDate : null;

  const deposit = depositFor({ total, music: musicPrice, otherService: hasRental || hasTablescape }, policy);

  const snapshot = {
    // Version of the snapshot format itself. Format 2 (2026-12-06) adds extras,
    // music-only bookings, payment methods and music terms. A format 1 snapshot
    // still renders: every new field is read with a fallback.
    format: 2,
    generated_at: new Date().toISOString(),

    business: {
      name: policy.business_name,
      email: policy.business_email,
    },
    client: {
      name: booking.client_name,
      email: booking.client_email,
      phone: booking.client_phone || null,
    },
    event: {
      date: booking.event_date || null,
      venue_name: booking.venue_name || null,
      venue_address: booking.venue_address || null,
    },
    services: { rental: hasRental, music: hasMusic },
    rental_window: hasRental
      ? { start: window.start, end: window.end, hours: policy.rental_period_hours }
      : { start: null, end: null, hours: policy.rental_period_hours },
    fulfilment: {
      method: booking.fulfilment === 'delivery' ? 'delivery' : 'pickup',
      address: booking.fulfilment === 'delivery' ? (booking.delivery_address || booking.venue_address) : null,
      fee: deliveryFee,
    },
    music: hasMusic
      ? { package: booking.music_package || 'Live music', price: musicPrice }
      : null,
    extras,

    // The priced cart, frozen. Rendering reads this and never the catalog.
    rental: {
      lines: quote.lines,
      bundles: quote.bundles,
      subtotal: quote.subtotal,
      breakdown: hasRental ? describeQuote(quote, catalog) : [],
      delivery_required: !!quote.delivery_required,
      under_minimum: hasRental && !quote.ok,
    },

    exhibit_a: {
      rows: exhibit,
      total: replacementTotal,
      has_estimates: anyEstimated,
    },

    money: {
      rental_subtotal: quote.subtotal,
      delivery_fee: deliveryFee,
      music_price: musicPrice,
      extras_total: extrasTotal,
      total,
      deposit,
      balance: total - deposit,
      balance_due_on: balanceDueOn,
    },

    // Frozen so the agreement keeps the terms in force on the day it was sent,
    // even after the policy file changes.
    policy: {
      confirmed: policy.confirmed,
      deposit_percent: policy.deposit_percent,
      balance_due_days_before: balanceDays,
      deposit_refundable: policy.deposit_refundable,
      no_refund_days_before: policy.no_refund_days_before,
      late_fee_percent_per_day: policy.late_fee_percent_per_day,
      governing_state: policy.governing_state,
      order_minimum: policy.order_minimum,
      payment_methods: (policy.payment_methods || []).filter((m) => m.detail),
      music: policy.music || null,
    },
  };

  // The wording itself is frozen too, so editing a clause below never changes an
  // agreement someone has already been sent or signed.
  snapshot.terms = clauses(snapshot);
  return snapshot;
}

// ---------------------------------------------------------------------------
// The agreement text
// ---------------------------------------------------------------------------
// Written as data so the clauses can be tested, counted and reordered without
// touching markup, and so the em dash check can run over them mechanically.
// Rental clauses appear only when items are going out; music clauses only when
// there is a performance. A booking with both gets both.

export function clauses(s) {
  const p = s.policy;
  const svc = s.services || { rental: true, music: !!s.music };
  const what = [svc.music && 'live music', svc.rental && 'the rental of the items listed in Exhibit A',
    (s.extras || []).length && 'the other services listed above'].filter(Boolean);
  const whatText = what.length > 1 ? what.slice(0, -1).join(', ') + ' and ' + what[what.length - 1] : what[0];

  const out = [
    {
      heading: 'The parties and the event',
      body: `This agreement is between ${s.business.name} ("we", "us") and ${s.client.name} ("you"), for the event on ${prettyDate(s.event.date) || 'the date stated above'}${s.event.venue_name ? ` at ${s.event.venue_name}` : ''}. It covers ${whatText || 'the services listed above'}.`,
    },
  ];

  if (svc.music) {
    const m = p.music || { arrive_minutes_before: 60, song_choices_days_before: 30 };
    out.push(
      {
        heading: 'The performance',
        body: `We will perform the ${s.music.package} package as described above. We arrive at least ${m.arrive_minutes_before} minutes before the start to set up. Please send us your song choices and the order of the day at least ${m.song_choices_days_before} days before the event, so there is time to learn anything new.`,
      },
      {
        heading: 'What we need at the venue',
        body: 'A flat, safe space to play, close to a standard power outlet. For an outdoor performance we need shade or cover, because instruments cannot be played in direct sun or rain. If the weather makes it unsafe for the instruments, we will move to the covered space the venue provides.',
      },
    );
  }

  if (svc.rental) {
    const windowText = s.rental_window.start && s.rental_window.end
      ? `from ${prettyMoment(s.rental_window.start)} to ${prettyMoment(s.rental_window.end)}`
      : `a period of ${s.rental_window.hours} hours agreed in writing between us`;
    const collect = s.fulfilment.method === 'delivery'
      ? `We will deliver the items to ${s.fulfilment.address || 'the venue'} and collect them from the same place at the end of the rental period.${s.fulfilment.fee ? ` A delivery fee of ${dollars(s.fulfilment.fee)} is included in the total.` : ''}`
      : 'You will collect the items from us at the start of the rental period and return them to us at the end of it. Collection and return times are arranged with us in advance.';
    out.push({
      heading: 'Rental period',
      body: `The rental period runs ${windowText}. The items remain our property throughout. ${collect}`,
    });
  }

  // Snapshots frozen before 2026-12-28 carry a sliding refund scale instead, and
  // must keep saying what they said.
  const refunds = p.cancellation
    ? `${p.cancellation.map((c) => `${c.refund_percent}% of the deposit is refunded if you cancel ${c.label}.`).join(' ')} Amounts already paid towards the balance are refunded in full on any cancellation.`
    : `The deposit is non-refundable. If you cancel more than ${p.no_refund_days_before} days before the event, anything you have already paid towards the balance is refunded in full. If you cancel ${p.no_refund_days_before} days or fewer before the event, nothing you have paid is refunded.`;

  // An event date with no due date means the due date had passed when this was
  // drawn up.
  const balanceWhen = s.money.balance_due_on
    ? `is due ${p.balance_due_days_before} days before the event, which is ${prettyDate(s.money.balance_due_on)}`
    : s.event.date
      ? `is also due when you sign, because the event is ${p.balance_due_days_before} days away or less`
      : `is due ${p.balance_due_days_before} days before the event`;

  out.push(
    {
      heading: 'Charges and payment',
      body: `The total for this booking is ${dollars(s.money.total)}. A deposit of ${dollars(s.money.deposit)} is due when you sign this agreement, and it holds the date for you. The balance of ${dollars(s.money.balance)} ${balanceWhen}. The deposit is credited against the total and is not an additional charge.`,
    },
    {
      heading: 'Cancellation and refunds',
      body: `${refunds} If we have to cancel for any reason within our control, everything you have paid is refunded in full.`,
    },
  );

  if (svc.rental) {
    out.push(
      {
        heading: 'Care of the items',
        body: 'Please use the items for their ordinary purpose and keep them dry and indoors unless they are made for outdoor use. Do not write on, cut, glue, pin, paint or otherwise alter anything. Candles must sit in the holders provided and must not be left burning unattended. Please do not wash the tableware; we handle that ourselves, and the wrong detergent is how a finish is lost.',
      },
      {
        heading: 'Damage, loss and replacement',
        body: 'Exhibit A lists the replacement cost of every item in this booking. You are responsible for the items from the moment they leave our hands until they are back in them. If something is lost, broken beyond use, or damaged past ordinary wear, the replacement cost for that item is charged. Ordinary wear is expected and is never charged. We will always show you the item and tell you what we are charging before we charge anything.',
      },
      {
        heading: 'Late return',
        body: `If items come back after the end of the rental period, a late fee of ${p.late_fee_percent_per_day}% of the rental price of the outstanding items applies for each day they are late. If a late return costs another client their booking, the replacement cost of the outstanding items applies instead.`,
      },
    );
  }

  out.push(
    {
      heading: 'Our liability',
      body: `We are responsible for providing what this agreement describes, in good order and on time.${svc.rental ? ' We are not responsible for the way rented items are used at your event, or for injury or damage arising from their use once they are in your care.' : ''} We are not responsible for any loss beyond the amount you have paid us under this agreement. Nothing here limits any liability that cannot be limited by law.`,
    },
    {
      heading: 'Things outside anyone’s control',
      body: 'If weather, illness, venue closure, accident or another event genuinely outside our control stops us performing, we will tell you as soon as we know, and we will either reschedule with you or refund everything you have paid for the part we cannot deliver. We will not owe anything beyond that refund.',
    },
    {
      // Opt-out, and clients may be named (Justin, 2026-12-28).
      heading: 'Photos, video and social media',
      body: `We may photograph and film our work and moments from your event, and use those photos and videos on our website, on social media and in our advertising. You agree to this, including where you appear in them, unless you opt out. We may name and tag you, the venue and the other vendors. We will ask any guest before we feature them up close. To opt out, email us at ${s.business.email} before the event and we will not share anything from your day. You can also ask us to leave out only your names. If you change your mind after the event, tell us and we will not use your names, photos or videos in anything new.`,
    },
    {
      heading: 'The whole agreement',
      body: `This document${svc.rental ? ' and Exhibit A are' : ' is'} the whole agreement between us, and ${svc.rental ? 'they replace' : 'it replaces'} anything said or written beforehand. Any change has to be in writing and agreed by both of us. This agreement is governed by the law of ${p.governing_state}.`,
    },
  );

  return out;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
// Reads the snapshot and nothing else. No database, no catalog, no POLICY: a
// sent contract must render the same way forever, and the surest way to make
// that true is to give the renderer nothing else to read.
//
// The CSS is inlined rather than loaded from css/site.css on purpose, for the
// same reason. An archived agreement that depends on a stylesheet still under
// active redesign is an agreement whose appearance changes after it is signed.
// It is also what makes the stored HTML a self contained record.
//
// The two brand webfonts are the one exception, and they are a safe one: a font
// that fails to load changes how the page looks, never what it says, and the
// fallback stack is Georgia and the system sans. Nothing in the agreement
// depends on them arriving.

const STYLE = `
  :root {
    --green:#4a5e40; --green-dark:#2e3b28; --cream:#f5f2ec;
    --text:#2c2c2c; --muted:#5a5a5a; --rule:#ddd8cd; --panel:#f5f2ec;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--cream);color:var(--text);
    font-family:'Jost',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;
    font-size:15px;line-height:1.7;-webkit-text-size-adjust:100%}
  .sheet{max-width:780px;margin:0 auto;background:#fff;padding:0 0 56px}
  .pad{padding-inline:clamp(20px,5vw,60px)}

  header.mast{background:var(--green-dark);color:#fff;padding:34px clamp(20px,5vw,60px)}
  .eyebrow{font-size:11px;letter-spacing:.18em;text-transform:uppercase;opacity:.85;font-weight:600}
  h1{font-family:'Italiana',Georgia,serif;font-weight:400;
    font-size:clamp(28px,5vw,40px);margin:10px 0 0;line-height:1.12;
    font-variant-numeric:lining-nums}
  h2{font-family:'Italiana',Georgia,serif;font-weight:400;
    font-size:22px;margin:36px 0 8px;color:var(--green-dark);font-variant-numeric:lining-nums}
  h3{font-family:'Italiana',Georgia,serif;font-weight:400;font-size:17px;
    margin:22px 0 4px;color:var(--green-dark)}
  p{margin:0 0 12px}

  .facts{width:100%;border-collapse:collapse;margin:30px 0 8px}
  .facts th{text-align:left;font-weight:400;color:var(--muted);font-size:13px;
    padding:7px 20px 7px 0;white-space:nowrap;vertical-align:top;width:1%}
  .facts td{padding:7px 0;vertical-align:top}

  .scroll{overflow-x:auto}
  table.lines{width:100%;border-collapse:collapse;margin:14px 0 0;font-size:14px}
  table.lines th{text-align:left;font-size:11px;letter-spacing:.12em;text-transform:uppercase;
    color:var(--muted);font-weight:600;border-bottom:1px solid var(--rule);padding:0 8px 8px 0}
  table.lines td{padding:9px 8px 9px 0;border-bottom:1px solid #f0ece3;vertical-align:top}
  table.lines th.num,table.lines td.num{text-align:right;padding-right:0;
    font-variant-numeric:tabular-nums lining-nums;white-space:nowrap}
  tr.sum td{border-bottom:none;padding-top:14px;font-weight:500}
  tr.grand td{border-top:2px solid var(--green);font-size:17px;font-weight:600;color:var(--green-dark)}

  .muted{color:var(--muted)}
  .sub{font-size:13px;color:var(--muted)}
  .banner{background:#fdf6e3;border:1px solid #e5d5a8;border-left:4px solid #c9a227;
    padding:14px 18px;margin:24px 0;font-size:14px;border-radius:2px}
  .banner strong{color:#7a5f08}
  .stamp{display:inline-block;font-size:11px;letter-spacing:.14em;text-transform:uppercase;
    font-weight:600;padding:4px 10px;border:1px solid currentColor;border-radius:2px}

  .sign{margin-top:40px;padding:26px;background:var(--panel);border:1px solid var(--rule)}
  .sign-row{display:flex;flex-wrap:wrap;gap:30px;margin-top:24px}
  .sign-row > div{flex:1 1 220px;min-width:0}
  .rule{border-bottom:1px solid #8d8d8d;height:36px}
  form.sign label{display:block;font-size:12px;letter-spacing:.08em;text-transform:uppercase;
    color:var(--muted);font-weight:600;margin:16px 0 6px}
  form.sign input[type=text],form.sign input:not([type]){width:100%;font:inherit;font-size:17px;
    padding:10px 12px;border:1px solid #bdb7aa;border-radius:2px;background:#fff}
  form.sign label.check{display:flex;gap:10px;align-items:flex-start;text-transform:none;
    letter-spacing:0;font-size:14px;color:var(--text);font-weight:400;margin:16px 0 18px}
  form.sign label.check input{margin-top:5px;width:18px;height:18px;flex:none}
  .err{color:#a33;font-weight:500}
  a.btn{display:inline-block;text-decoration:none}
  footer.foot{margin-top:44px;padding-top:18px;border-top:1px solid var(--rule);
    font-size:12px;color:var(--muted)}
  a{color:var(--green)}

  /* ---- the save bar -------------------------------------------------- */
  /* Fixed to the bottom of the window so it is reachable at any scroll
     position, rather than only after reading to the end. position:sticky was
     the first attempt and did not pin, so this is the unambiguous version.
     body carries matching bottom padding so the bar can never sit over the
     signature block, which is the one part that must not be obscured.
     Never printed. */
  body{padding-bottom:84px}
  .actions{position:fixed;left:0;right:0;bottom:0;z-index:20;
    padding:15px clamp(20px,5vw,60px);
    background:#fff;
    border-top:1px solid var(--rule);
    box-shadow:0 -8px 28px rgba(46,59,40,.09);
    display:flex;flex-wrap:wrap;gap:14px;align-items:center;
    justify-content:center}
  .actions-inner{width:100%;max-width:780px;display:flex;flex-wrap:wrap;
    gap:14px;align-items:center}
  .btn{appearance:none;border:1px solid var(--green-dark);background:var(--green-dark);
    color:#fff;font:inherit;font-size:14px;font-weight:500;letter-spacing:.02em;
    padding:11px 22px;border-radius:2px;cursor:pointer;line-height:1.2;
    transition:background .15s ease,border-color .15s ease}
  .btn:hover{background:var(--green);border-color:var(--green)}
  .btn:focus-visible{outline:2px solid var(--green);outline-offset:3px}
  .btn.ghost{background:transparent;color:var(--green-dark)}
  .btn.ghost:hover{background:var(--panel);color:var(--green-dark);border-color:var(--green-dark)}
  .actions .hint{font-size:12.5px;color:var(--muted);flex:1 1 200px;min-width:0}

  @media (max-width:560px){
    body{padding-bottom:116px}
    .actions{padding-block:12px}
    .actions-inner{gap:10px}
    .btn{flex:1 1 auto;text-align:center}
    .actions .hint{flex-basis:100%;order:3}
  }

  /* ---- print --------------------------------------------------------- */
  /* The printed agreement keeps the brand: the green masthead, the cream
     signature panel, the green rules. Backgrounds only print when the page
     asks for them, hence print-color-adjust on every element that carries one.
     Chrome also needs "Background graphics" left on in the print dialog.

     What is removed is the CREAM PAGE GROUND. On screen the document is a white
     sheet floating on cream; printed, that cream became a tinted band framing
     every page, which is the highlight that made the PDF look wrong. The paper
     is the sheet, so the ground goes and the panels stay. */
  @page{ size:letter; margin:12mm 10mm; }

  @media print{
    /* The ground, and only the ground. */
    html,body{background:#fff!important}
    body{font-size:10.5pt;line-height:1.58;padding-bottom:0}
    .sheet{max-width:none;margin:0;padding:0;background:#fff;box-shadow:none}
    /* The masthead is a filled block, so its type is inset from its own edge.
       The body is given the same inset so every line on the page starts on one
       vertical, and the green block reads as bleeding wider than the text
       rather than as misaligned. The @page margin is reduced by the same
       amount, so the text still sits about 16mm from the paper edge. */
    .pad{padding-inline:18pt}

    /* Anything with a background has to say so, twice, to print it. */
    header.mast,.sign,tr.grand td,.banner{
      -webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}

    /* The masthead stays the dark green block it is on screen. Padded inward so
       the type is not tight against the page margin. */
    header.mast{background:var(--green-dark)!important;color:#fff!important;
      padding:16pt 18pt;margin-bottom:4pt}
    header.mast .eyebrow{opacity:.85;color:#fff}
    h1{font-size:25pt;margin-top:5pt}
    h2{font-size:14pt;margin:17pt 0 5pt;color:var(--green-dark)}
    h3{font-size:11.5pt;color:var(--green-dark)}

    .no-print{display:none!important}
    .actions{display:none!important}

    .sign{background:var(--cream)!important;border:1px solid var(--rule);padding:15pt}
    .rule{border-bottom-color:#7a7a7a}
    tr.grand td{color:var(--green-dark);border-top-color:var(--green)}

    /* Nothing scrolls on paper, and a clipped table would lose a column. */
    .scroll{overflow:visible}
    table.lines{font-size:9.5pt}
    table.lines thead{display:table-header-group}
    table.lines tr{break-inside:avoid}

    /* A heading stranded at the foot of a page, or a clause split across two,
       both read as sloppy on a contract. */
    h1,h2,h3{break-after:avoid;break-inside:avoid}
    .sign,.facts{break-inside:avoid}
    p{orphans:3;widows:3}

    /* A printed link cannot be clicked, so it should not look like one. */
    a{color:var(--green-dark);text-decoration:none}

    footer.foot{margin-top:18pt;border-top:1px solid var(--rule)}
  }
`;

function factRow(label, value) {
  if (!value) return '';
  return `<tr><th>${esc(label)}</th><td>${esc(value)}</td></tr>`;
}

function moneyTable(s, { showPayment = true } = {}) {
  const m = s.money;
  const rows = [];

  for (const l of s.rental.lines) {
    // A line fully absorbed into a bundle is shown at zero with its bundle named,
    // rather than hidden. The client has to be able to see that everything they
    // asked for is actually on the agreement.
    const desc = l.qty_in_bundle && !l.qty_billed
      ? `${esc(l.name)} <span class="sub">(included in a package below)</span>`
      : l.qty_in_bundle
        ? `${esc(l.name)} <span class="sub">(${l.qty_in_bundle} in a package, ${l.qty_billed} at ${dollars(l.unit_price)})</span>`
        : `${esc(l.name)} <span class="sub">at ${dollars(l.unit_price)} each</span>`;
    rows.push(`<tr><td>${desc}</td><td class="num">${l.qty}</td><td class="num">${dollars(l.amount)}</td></tr>`);
  }
  for (const b of s.rental.bundles) {
    rows.push(`<tr><td>${esc(b.name)} <span class="sub">(package price)</span></td><td class="num"></td><td class="num">${dollars(b.price)}</td></tr>`);
  }

  const others = [];
  if (m.music_price > 0 || s.music) others.push([s.music ? s.music.package : 'Live music', m.music_price]);
  for (const e of s.extras || []) others.push([e.label, e.amount]);
  if (m.delivery_fee > 0) others.push(['Delivery and collection', m.delivery_fee]);

  return `
  <div class="scroll">
  <table class="lines">
    <thead><tr><th>${rows.length ? 'Item' : 'Service'}</th><th class="num">${rows.length ? 'Qty' : ''}</th><th class="num">Amount</th></tr></thead>
    <tbody>
      ${rows.join('\n      ')}
      ${rows.length ? `<tr class="sum"><td colspan="2">Rental subtotal</td><td class="num">${dollars(m.rental_subtotal)}</td></tr>` : ''}
      ${others.map(([l, v]) => `<tr><td colspan="2">${esc(l)}</td><td class="num">${dollars(v)}</td></tr>`).join('\n      ')}
      <tr class="grand"><td colspan="2">Total</td><td class="num">${dollars(m.total)}</td></tr>
      ${showPayment ? `<tr class="sum"><td colspan="2">Deposit to hold the date</td><td class="num">${dollars(m.deposit)}</td></tr>
      <tr><td colspan="2">Balance${m.balance_due_on ? ', due ' + esc(prettyDate(m.balance_due_on)) : ''}</td><td class="num">${dollars(m.balance)}</td></tr>` : ''}
    </tbody>
  </table>
  </div>`;
}

function exhibitTable(s) {
  const e = s.exhibit_a;
  const rows = e.rows.map((r) => `
      <tr>
        <td>${esc(r.name)}${r.estimated ? ' <span class="sub">*</span>' : ''}</td>
        <td class="num">${r.qty}</td>
        <td class="num">${r.replacement_each == null ? '<span class="muted">on request</span>' : dollars(r.replacement_each)}</td>
        <td class="num">${r.replacement_total == null ? '' : dollars(r.replacement_total)}</td>
      </tr>`).join('');

  return `
  <div class="scroll">
  <table class="lines">
    <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Each</th><th class="num">Total</th></tr></thead>
    <tbody>${rows}
      <tr class="grand"><td colspan="3">Total replacement value</td><td class="num">${dollars(e.total)}</td></tr>
    </tbody>
  </table>
  </div>
  ${e.has_estimates ? `<p class="sub" style="margin-top:10px">* This figure is our current estimate. The item is no longer sold at its original price, or was made by hand, so we would agree the exact amount with you before charging anything.</p>` : ''}`;
}

/** The page shell every client document shares: masthead, sheet, save bar. */
function page({ s, docTitle, ref, status, body, actions }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(docTitle)}${ref ? ' ' + esc(ref) : ''} | ${esc(s.business.name)}</title>
<meta name="robots" content="noindex,nofollow">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Italiana&family=Jost:wght@300;400;500;600&display=swap">
<style>${STYLE}</style>
</head>
<body>
<div class="sheet">

  <header class="mast">
    <div class="eyebrow">${esc(s.business.name)}</div>
    <h1>${esc(docTitle)}</h1>
    ${ref ? `<div class="eyebrow" style="margin-top:10px;opacity:.7">${esc(ref)}${status && status !== 'draft' ? ' &middot; ' + esc(status) : ''}</div>` : ''}
  </header>

  <div class="pad">
    ${body}
    <footer class="foot">
      <p>Questions about anything here: <a href="mailto:${esc(s.business.email)}">${esc(s.business.email)}</a></p>
      <p>Prepared ${esc(prettyDate(s.generated_at.slice(0, 10)))}${ref ? ', reference ' + esc(ref) : ''}.</p>
    </footer>
  </div>

  ${actions === false ? '' : `
  <div class="actions no-print">
    <div class="actions-inner">
      <button type="button" class="btn" id="save-pdf">Save as PDF</button>
      <button type="button" class="btn ghost" id="print-copy">Print a copy</button>
      <span class="hint" id="save-hint">Keeps a copy exactly as it stands today.</span>
    </div>
  </div>
  <script>
    (function () {
      var hint = document.getElementById('save-hint');
      // Both buttons open the same dialog, because a browser will not let a
      // page write a file to disk without one. They differ in what they tell
      // the person to pick, which is the part that actually goes wrong.
      function go(destination) {
        if (hint) hint.textContent = destination;
        setTimeout(function () { window.print(); }, 30);
      }
      var save = document.getElementById('save-pdf');
      var print = document.getElementById('print-copy');
      if (save) save.addEventListener('click', function () {
        go('In the dialog, set Destination to "Save as PDF", then Save.');
      });
      if (print) print.addEventListener('click', function () {
        go('In the dialog, choose your printer, then Print.');
      });
    })();
  <\/script>`}
</div>
</body>
</html>`;
}

function factsTable(s, ref) {
  const svc = s.services || { rental: true, music: !!s.music };
  return `<table class="facts">
      ${[
    factRow('Prepared for', s.client.name),
    factRow('Email', s.client.email),
    factRow('Phone', s.client.phone),
    factRow('Event date', prettyDate(s.event.date)),
    factRow('Venue', [s.event.venue_name, s.event.venue_address].filter(Boolean).join(', ')),
    svc.rental ? factRow('Rental period', s.rental_window.start
      ? `${prettyMoment(s.rental_window.start)} to ${prettyMoment(s.rental_window.end)}`
      : '') : '',
    svc.rental ? factRow('Delivery', s.fulfilment.method === 'delivery'
      ? `We deliver and collect at ${s.fulfilment.address || 'the venue'}`
      : 'You collect and return') : '',
    factRow('Reference', ref),
  ].filter(Boolean).join('\n      ')}
    </table>`;
}

function stamps(status) {
  if (status === 'draft') return '<p class="no-print"><span class="stamp" style="color:#7a5f08">Draft</span></p>';
  if (status === 'void') return '<p><span class="stamp" style="color:#a33">Void, superseded</span></p>';
  if (status === 'signed') return '<p><span class="stamp" style="color:#4a5e40">Signed</span></p>';
  if (status === 'paid') return '<p><span class="stamp" style="color:#4a5e40">Paid</span></p>';
  return '';
}

/**
 * The agreement the client reads and signs, at /c/<token>.
 *
 * @param snapshot  a contract snapshot from buildSnapshot
 * @param opts.status     the contracts.status value, for the stamp
 * @param opts.reference  human readable reference, e.g. "AME-0007 v1"
 * @param opts.actions    false to omit the save bar, for an archived copy
 * @param opts.signAction the form action for signing; omitted = no form
 * @param opts.signature  { typed_name, signed_at } once signed
 * @param opts.signError  message to show above the form after a failed attempt
 */
export function renderSnapshot(snapshot, opts = {}) {
  const s = snapshot;
  const status = opts.status == null ? 'draft' : opts.status;
  const ref = opts.reference || '';
  const svc = s.services || { rental: true, music: !!s.music };
  const unconfirmed = s.policy && s.policy.confirmed === false;
  const sig = opts.signature;

  let signBlock;
  if (sig) {
    signBlock = `
    <div class="sign">
      <div class="eyebrow" style="color:var(--muted);opacity:1">Signed</div>
      <p style="margin-top:10px">Signed electronically by <strong>${esc(sig.typed_name)}</strong> on ${esc(prettyMoment(sig.signed_at))} (UTC).</p>
      <p class="sub">The terms above are exactly the ones that were signed. They are kept on file and cannot change.</p>
    </div>`;
  } else if (opts.signAction) {
    signBlock = `
    <form class="sign" method="post" action="${esc(opts.signAction)}" id="sign">
      <div class="eyebrow" style="color:var(--muted);opacity:1">Sign this agreement</div>
      ${opts.signError ? `<p class="err">${esc(opts.signError)}</p>` : ''}
      <label for="typed_name">Type your full name</label>
      <input id="typed_name" name="typed_name" autocomplete="name" required maxlength="120" value="">
      <label class="check"><input type="checkbox" name="agree" value="yes" required>
        <span>I have read this agreement${svc.rental ? ', including Exhibit A,' : ''} and I agree to it. I intend my typed name to be my signature.</span></label>
      <button class="btn" type="submit">Sign the agreement</button>
    </form>`;
  } else {
    signBlock = `
    <div class="sign">
      <div class="eyebrow" style="color:var(--muted);opacity:1">Signatures</div>
      <p style="margin-top:10px">By signing below you agree to the terms above${svc.rental ? ', including Exhibit A' : ''}.</p>
      <div class="sign-row">
        <div><div class="rule"></div><div class="sub" style="margin-top:6px">${esc(s.client.name)}</div></div>
        <div><div class="rule"></div><div class="sub" style="margin-top:6px">Date</div></div>
      </div>
    </div>`;
  }

  const title = svc.rental && !svc.music ? 'Event Rental Agreement' : 'Event Agreement';

  return page({
    s, docTitle: title, ref, status, actions: opts.actions,
    body: `
    ${unconfirmed ? `<div class="banner no-print">
      <strong>Draft terms, not for sending.</strong> Some terms below, such as the
      late return fee, are placeholders. They have not been agreed by the owners,
      and this agreement cannot be sent or signed until they are.
    </div>` : ''}
    ${stamps(status)}
    ${factsTable(s, ref)}

    <h2>${svc.rental ? 'What you are booking' : 'Your booking'}</h2>
    ${moneyTable(s)}
    ${s.rental.delivery_required ? '<p class="sub" style="margin-top:12px">This order includes items we deliver and collect ourselves rather than releasing for customer pickup.</p>' : ''}
    ${s.rental.under_minimum ? `<p class="sub" style="margin-top:12px">This order is below our usual ${dollars(s.policy.order_minimum)} minimum and has been accepted as an exception.</p>` : ''}

    <div class="terms">
      <h2 style="margin-top:38px">Terms</h2>
      ${(s.terms || clauses(s)).map((c, i) => `
      <h3>${i + 1}. ${esc(c.heading)}</h3>
      <p>${esc(c.body)}</p>`).join('')}
    </div>

    ${svc.rental ? `<h2 style="margin-top:38px">Exhibit A: replacement costs</h2>
    <p class="sub">What each item would cost us to replace, referred to in the terms above. Listed so there is never a surprise.</p>
    ${exhibitTable(s)}` : ''}

    ${signBlock}`,
  });
}

/**
 * The quote, at /q/<token>. The same frozen snapshot as the agreement, so the
 * two can never disagree about a price, shown without the terms.
 */
export function renderQuote(snapshot, opts = {}) {
  const s = snapshot;
  const ref = opts.reference || '';
  const status = opts.status === 'void' ? 'void' : '';
  const first = String(s.client.name || '').split(' ')[0];
  const subject = encodeURIComponent(`Quote ${ref}`);

  return page({
    s, docTitle: 'Your Quote', ref, status, actions: opts.actions,
    body: `
    ${stamps(status)}
    <p style="margin-top:28px">${first ? `Hi ${esc(first)}, here` : 'Here'} is what your booking comes to, priced from our current rates.</p>
    ${factsTable(s, ref)}

    <h2>What it comes to</h2>
    ${moneyTable(s, { showPayment: !!(s.policy && s.policy.confirmed) })}

    <h2 style="margin-top:34px">What happens next</h2>
    <p>If this looks right, reply and tell us. We will send the agreement to sign, and the deposit holds your date once it is signed. If anything needs changing, tell us that too, and we will send a new quote.</p>
    <p><a class="btn" href="mailto:${esc(s.business.email)}?subject=${subject}">Reply to us</a></p>`,
  });
}

/**
 * An invoice, at /i/<token>. Reads the invoice row's own frozen fields plus the
 * snapshot of the contract version it belongs to.
 *
 * @param inv   { number, kind, amount, due_on, status, created_at, paid_at, paid_method }
 * @param opts.paidSoFar   cents already paid on the booking, excluding this invoice
 */
export function renderInvoice(inv, snapshot, opts = {}) {
  const s = snapshot;
  const label = inv.kind === 'deposit' ? 'Deposit to hold the date' : 'Balance';
  const due = !inv.due_on && (inv.kind === 'deposit' || s.event.date) ? 'On signing the agreement' : prettyDate(inv.due_on) || 'Before the event';
  const methods = (s.policy && s.policy.payment_methods) || [];
  const paid = inv.status === 'paid';

  return page({
    s, docTitle: 'Invoice', ref: inv.number, status: paid ? 'paid' : inv.status === 'void' ? 'void' : '', actions: opts.actions,
    body: `
    ${stamps(paid ? 'paid' : inv.status === 'void' ? 'void' : '')}
    <table class="facts">
      ${[
    factRow('Invoice', inv.number),
    factRow('Issued', prettyDate(inv.created_at.slice(0, 10))),
    factRow('Billed to', s.client.name),
    factRow('Email', s.client.email),
    factRow('Event date', prettyDate(s.event.date)),
    factRow('Venue', [s.event.venue_name, s.event.venue_address].filter(Boolean).join(', ')),
    factRow(paid ? 'Paid' : 'Due', paid ? `${prettyDate((inv.paid_at || '').slice(0, 10))}${inv.paid_method ? ' by ' + inv.paid_method : ''}` : due),
  ].filter(Boolean).join('\n      ')}
    </table>

    <div class="scroll">
    <table class="lines">
      <thead><tr><th>Description</th><th class="num">Amount</th></tr></thead>
      <tbody>
        <tr><td>${esc(label)}${opts.reference ? ` <span class="sub">for booking ${esc(opts.reference)}</span>` : ''}</td><td class="num">${dollars(inv.amount)}</td></tr>
        <tr class="grand"><td>${paid ? 'Paid' : 'Amount due'}</td><td class="num">${dollars(inv.amount)}</td></tr>
      </tbody>
    </table>
    </div>

    <h2 style="margin-top:34px">Your booking</h2>
    <div class="scroll">
    <table class="lines">
      <tbody>
        <tr><td>Booking total</td><td class="num">${dollars(s.money.total)}</td></tr>
        <tr><td>Paid before this invoice</td><td class="num">${dollars(opts.paidSoFar || 0)}</td></tr>
        <tr><td>This invoice</td><td class="num">${dollars(inv.amount)}</td></tr>
        <tr class="sum"><td>Left to pay after this invoice</td><td class="num">${dollars(Math.max(0, s.money.total - (opts.paidSoFar || 0) - inv.amount))}</td></tr>
      </tbody>
    </table>
    </div>

    ${paid ? '<p style="margin-top:24px">Thank you. This invoice is paid.</p>' : `
    <h2 style="margin-top:34px">How to pay</h2>
    ${methods.length
    ? `<table class="facts" style="margin-top:8px">${methods.map((m) => factRow(m.name, m.detail)).join('')}</table>
    <p class="sub">Please put ${esc(inv.number)} in the payment note so we can match it to your booking.</p>`
    : `<p>Reply to this email and we will send payment details. Please mention ${esc(inv.number)}.</p>`}`}`,
  });
}
