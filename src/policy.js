/**
 * The commercial terms of the rental agreement.
 *
 * Every figure a contract states about money, timing or cancellation lives here
 * and nowhere else, because these are Becca's decisions and not the software's.
 * A number hardcoded into the agreement text is a number nobody can find later.
 *
 * CONFIRMED IS FALSE UNTIL THE OWNERS SAY OTHERWISE.
 *
 * Agreed by Justin on 2026-12-28: the deposits, that deposits are non-refundable,
 * the balance dates, and no refund of any payment in the last 30 days. Everything marked PLACEHOLDER
 * below is still conventional for this market rather than agreed. While
 * `confirmed` is false:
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

  // Taken to hold the date (Justin, 2026-12-28). Charged when the contract is
  // signed, credited against the total, not an extra.
  // Live music: a flat amount in cents, whatever the package.
  music_deposit: 20000,
  // Rentals (delivery included) and custom tablescapes: a share of their total.
  deposit_percent: 50,

  // The balance falls due this many days before the event (Justin, 2026-12-28).
  // Rentals on their own: 7. Music and custom tablescapes: 30, because the date is
  // held or things are ordered well ahead. A booking that includes either uses 30
  // for the whole balance, so there is one due date and one balance invoice.
  balance_due_days_before: 7,
  early_balance_due_days_before: 30,

  // Deposits are never refunded when the client cancels. From
  // `no_refund_days_before` days before the event onwards, nothing paid is
  // refunded (Justin, 2026-12-28).
  deposit_refundable: false,
  no_refund_days_before: 30,

  // PLACEHOLDER. The standard window. Stated in the contract, overridable per booking, because
  // the agreement must say what was actually agreed.
  rental_period_hours: 48,

  // Order minimum, already enforced by resolveCart. Repeated in the agreement so
  // the two can be checked against each other.
  order_minimum: 15000,

  // PLACEHOLDER. Late return, per day, as a share of the rental price of the outstanding items.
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

/**
 * Deposit in cents for a booking, all amounts in cents.
 *
 * Music holds its date with the flat amount; everything else on the booking is
 * charged at the percentage. When music is the only service, its flat deposit
 * covers the whole booking, so a travel charge does not raise it.
 *
 * @param total       everything on the booking
 * @param music       the music price included in that total
 * @param otherService true when rentals or a tablescape are also booked
 */
export function depositFor({ total, music = 0, otherService = true }, policy = POLICY) {
  if (total <= 0) return 0;
  const flat = music > 0 ? policy.music_deposit : 0;
  const rest = otherService || music <= 0 ? Math.max(0, total - music) : 0;
  // Never ask for a deposit larger than the job itself.
  return Math.min(total, flat + Math.round((rest * policy.deposit_percent) / 100));
}

/** How many days before the event the balance is due, given what is booked. */
export function balanceDaysBefore({ music, tablescape }, policy = POLICY) {
  return music || tablescape ? policy.early_balance_due_days_before : policy.balance_due_days_before;
}

/**
 * The date the balance falls due: `days` days ahead of the event. Returns null when the event date is unknown or unparseable, and the
 * contract then states the rule in words instead of a date.
 */
export function balanceDueDate(eventDate, days = POLICY.balance_due_days_before) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate || '')) return null;
  const [y, m, d] = eventDate.split('-').map(Number);
  // UTC throughout: this is a calendar day, and local time would shift it.
  const due = new Date(Date.UTC(y, m - 1, d));
  due.setUTCDate(due.getUTCDate() - days);
  return due.toISOString().slice(0, 10);
}
