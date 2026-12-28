/**
 * The commercial terms of the rental agreement.
 *
 * Every figure a contract states about money, timing or cancellation lives here
 * and nowhere else, because these are Becca's decisions and not the software's.
 * A number hardcoded into the agreement text is a number nobody can find later.
 *
 * Justin agreed every figure below on 2026-12-28, so `confirmed` is true and
 * agreements and invoices can be sent. If a term is ever in doubt again, set it
 * back to false. While it is false:
 *
 *   - a contract can be generated and read internally
 *   - every rendering carries a visible unconfirmed banner
 *   - sending or signing one is refused
 *
 * A version drafted while it was false keeps that banner and stays unsendable.
 * Generate a new version of the booking to pick up the agreed terms.
 *
 * The wording in `src/contract.js` was written from terms the business already
 * operates by. It has not been reviewed by a lawyer; a Tennessee attorney should
 * read it.
 */

export const POLICY = {
  confirmed: true,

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

  // How a client pays, printed on every invoice. The same details as on the
  // contracts already in use. A blank entry is left off the invoice rather than
  // printed empty.
  payment_methods: [
    { name: 'Venmo', detail: '@RebeccaAugustine' },
    { name: 'Zelle', detail: '906-395-6530' },
  ],

  // Live music.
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
