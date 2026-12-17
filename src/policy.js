/**
 * The commercial terms of the rental agreement.
 *
 * Every figure a contract states about money, timing or cancellation lives here
 * and nowhere else, because these are Becca's decisions and not the software's.
 * A number hardcoded into the agreement text is a number nobody can find later.
 *
 * CONFIRMED IS FALSE UNTIL THE OWNERS SAY OTHERWISE.
 *
 * CLAUDE.md records the deposit amount and the cancellation and refund policy as
 * open questions, and they still are. The values below are conventional for event
 * rental in this market, and they are placeholders, not advice. While `confirmed`
 * is false:
 *
 *   - a contract can be generated and read internally
 *   - every rendering carries a visible unconfirmed banner
 *   - sending one to a client is refused by src/admin.js
 *
 * That is deliberate. The alternative is a plausible looking agreement going to a
 * couple with invented cancellation terms in it, which is worse than no feature.
 *
 * To go live: agree the numbers with Becca, set them here, flip `confirmed` to
 * true, and have a Tennessee attorney read `src/contract.js`. The wording in that
 * file is a first pass written from terms the business already operates by. It has
 * not been reviewed by a lawyer and this file cannot make it so.
 */

export const POLICY = {
  confirmed: false,

  // Share of the total taken to hold the date. Charged when the contract is
  // signed, credited against the total, not an extra.
  deposit_percent: 25,

  // Minimum deposit in cents, so a small order still carries a real commitment.
  deposit_minimum: 5000,

  // The balance falls due this many days before the event.
  balance_due_days_before: 14,

  // Refund of the deposit by how far out the cancellation lands. Read top down;
  // the first threshold the cancellation meets applies.
  cancellation: [
    { days_before: 60, refund_percent: 100, label: '60 days or more before the event' },
    { days_before: 30, refund_percent: 50, label: '30 to 59 days before the event' },
    { days_before: 0, refund_percent: 0, label: 'fewer than 30 days before the event' },
  ],

  // The standard window. Stated in the contract, overridable per booking, because
  // the agreement must say what was actually agreed.
  rental_period_hours: 48,

  // Order minimum, already enforced by resolveCart. Repeated in the agreement so
  // the two can be checked against each other.
  order_minimum: 15000,

  // Late return, per day, as a share of the rental price of the outstanding items.
  late_fee_percent_per_day: 50,

  governing_state: 'Tennessee',
  business_name: 'Augustine Music & Events',
  // The address a client is told to write to, printed at the foot of every
  // contract. It has to be an inbox someone actually reads.
  // bookings@augustineevents.com does not exist (Justin, 2026-09-11), so this is
  // Becca's own address. Note this is NOT the same thing as the Worker's sending
  // identity in src/email.js: see the comment there.
  business_email: 'raugustinemusic@gmail.com',

  // How a client pays, printed on every invoice. PLACEHOLDERS until Becca gives
  // the business Venmo handle and Zelle address. A blank entry is left off the
  // invoice rather than printed empty.
  payment_methods: [
    { name: 'Venmo', detail: '' },
    { name: 'Zelle', detail: '' },
  ],

  // Live music. Same rule as everything above: Becca's terms, placeholders until
  // she confirms them.
  music: {
    // How long before the start the musicians arrive to set up.
    arrive_minutes_before: 60,
    // Song choices are due this many days before the event.
    song_choices_days_before: 30,
  },
};

/** Deposit in cents for a total in cents. */
export function depositFor(total, policy = POLICY) {
  if (total <= 0) return 0;
  const pct = Math.round((total * policy.deposit_percent) / 100);
  // Never ask for a deposit larger than the job itself.
  return Math.min(total, Math.max(pct, policy.deposit_minimum));
}

/**
 * The date the balance falls due: `balance_due_days_before` days ahead of the
 * event. Returns null when the event date is unknown or unparseable, and the
 * contract then states the rule in words instead of a date.
 */
export function balanceDueDate(eventDate, policy = POLICY) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate || '')) return null;
  const [y, m, d] = eventDate.split('-').map(Number);
  // UTC throughout: this is a calendar day, and local time would shift it.
  const due = new Date(Date.UTC(y, m - 1, d));
  due.setUTCDate(due.getUTCDate() - policy.balance_due_days_before);
  return due.toISOString().slice(0, 10);
}
