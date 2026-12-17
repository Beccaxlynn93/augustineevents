-- The admin console, second pass (2026-12-06): quotes, invoices, client signing,
-- and bookings drafted automatically from a website inquiry.
--
-- Builds on 0010_contracts.sql (bookings, contracts, signatures). Additive only:
-- nothing here touches inquiries, items prices or bundles, so applying it ahead
-- of the code changes nothing on the live site.
--
-- One statement per row, per the D1 compound-statement ceiling in CLAUDE.md.

-- ---------------------------------------------------------------------------
-- bookings
-- ---------------------------------------------------------------------------
-- extras: lines that are not catalog items, as JSON [{label, amount}] in cents.
-- A tablescape design fee, a travel charge, a discount (negative amount). This
-- is how a music-only or tablescape-only booking gets a price at all, since
-- neither is in the catalog.
ALTER TABLE bookings ADD COLUMN extras TEXT NOT NULL DEFAULT '[]';

-- website | manual. A website booking was drafted by the Worker the moment the
-- inquiry arrived; manual means Becca started it herself (a phone call).
ALTER TABLE bookings ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';

-- Booking status gains 'new': drafted automatically and not yet looked at.
-- The column is free text already, so no change is needed to allow it:
--   new -> draft -> confirmed, or cancelled from any of them.

-- ---------------------------------------------------------------------------
-- contracts: the quote is the same frozen snapshot, shown without the terms
-- ---------------------------------------------------------------------------
-- A quote and a contract for one version always state the same prices, because
-- they are two renderings of one snapshot. The quote only needs its own
-- sent/viewed timestamps.
ALTER TABLE contracts ADD COLUMN quote_sent_at TEXT;
ALTER TABLE contracts ADD COLUMN quote_viewed_at TEXT;

-- ---------------------------------------------------------------------------
-- invoices
-- ---------------------------------------------------------------------------
-- Generated with each contract version: a deposit invoice and a balance
-- invoice. Generating a new version voids the unpaid invoices of the old one;
-- a paid invoice is never voided, and the new balance is reduced by it.
--
-- Payment stays payment-agnostic (owners, 2026-09-09). Becca records Venmo,
-- Zelle, cash or a cheque by hand with "Mark paid". Nothing here takes money.
--
-- token is the client's credential for /i/<token>, as for contracts.
CREATE TABLE IF NOT EXISTS invoices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id   INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  contract_id  INTEGER REFERENCES contracts(id),
  number       TEXT    NOT NULL UNIQUE,         -- AME-0012-D1, AME-0012-B1
  kind         TEXT    NOT NULL,                -- deposit | balance
  amount       INTEGER NOT NULL,                -- cents
  due_on       TEXT,                            -- YYYY-MM-DD, null = on signing
  token        TEXT    NOT NULL UNIQUE,
  status       TEXT    NOT NULL DEFAULT 'draft',-- draft | sent | viewed | paid | void
  created_at   TEXT    NOT NULL,
  sent_at      TEXT,
  viewed_at    TEXT,
  paid_at      TEXT,
  paid_method  TEXT,                            -- Venmo | Zelle | Cash | Check | Other
  paid_note    TEXT,
  voided_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_invoices_booking ON invoices(booking_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_status  ON invoices(status, due_on);

-- Inventory holds read bookings by rental window.
CREATE INDEX IF NOT EXISTS idx_bookings_window ON bookings(status, rental_start);
