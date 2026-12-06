-- Phase 04: contracts.
--
-- Three tables and one column, in dependency order: bookings (an inquiry Becca
-- has decided to take), contracts (what was sent, frozen), signatures (the seam,
-- unused until e-sign is switched on).
--
-- THE CENTRAL RULE OF THIS FILE: a contract is a SNAPSHOT, never a live join.
-- Its line items, prices and replacement costs are copied into contracts.snapshot
-- as JSON at the moment it is generated. If Becca raises the candlestick
-- collection to $160 in November, the agreement a couple signed in September must
-- still read $140. Rendering a sent contract by joining items and bundles would
-- silently rewrite signed agreements, which is the one failure this layer cannot
-- have. Nothing that renders a contract may read the catalog tables.
--
-- Money is integer cents throughout, as everywhere else in this schema. Dates are
-- ISO: YYYY-MM-DD for calendar days, full ISO 8601 UTC for timestamps.
--
-- One statement per row, per the D1 compound-statement ceiling in CLAUDE.md.

-- ---------------------------------------------------------------------------
-- Replacement cost, for Exhibit A.
-- ---------------------------------------------------------------------------
-- A rental agreement has to say what a broken item costs. The figures come from
-- the Replacement Cost Each column of augustine-inventory-master.numbers (v2,
-- Sept 2026), read 2026-09-11.
--
-- CLAUDE.md recorded three of these as unchargeable text ("Out of Stock"). That
-- is no longer true of the workbook: every one of the 17 items carries a real
-- number. What survives is a weaker caveat, which is why replacement_estimated
-- exists. Three rows are the workbook's own estimate rather than a price anyone
-- can currently pay:
--
--   dinner-plate              the original SKU is out of stock, so $4.00 is a
--                             stand-in until a substitute is priced
--   glass-beverage-dispenser  discontinued, $80.00 likewise
--   cornhole-boards           homemade, no purchase cost ever existed, so $100.00
--                             is Becca's estimate of materials plus labour
--
-- Exhibit A prints those three with a footnote rather than as a firm figure.
-- Becca should confirm all three; until she does, the contract does not pretend
-- they are settled.

ALTER TABLE items ADD COLUMN replacement_cost INTEGER;
ALTER TABLE items ADD COLUMN replacement_estimated INTEGER NOT NULL DEFAULT 0;

UPDATE items SET replacement_cost =   400, replacement_estimated = 1 WHERE slug = 'dinner-plate';
UPDATE items SET replacement_cost =   234 WHERE slug = 'salad-plate';
UPDATE items SET replacement_cost =   494 WHERE slug = 'dessert-ramekin';
UPDATE items SET replacement_cost =   476 WHERE slug = 'breadstick-basket';
UPDATE items SET replacement_cost =  8000, replacement_estimated = 1 WHERE slug = 'glass-beverage-dispenser';
UPDATE items SET replacement_cost =  3000 WHERE slug = 'beverage-urn';
UPDATE items SET replacement_cost = 10699 WHERE slug = 'wisteria-chandelier';
UPDATE items SET replacement_cost = 25000 WHERE slug = 'faux-floral-arrangement';
UPDATE items SET replacement_cost =  1500 WHERE slug = 'brass-candlestick';
UPDATE items SET replacement_cost =  5000 WHERE slug = 'brass-candelabra-3arm';
UPDATE items SET replacement_cost = 12500 WHERE slug = 'brass-candelabra-9arm';
UPDATE items SET replacement_cost =  3000 WHERE slug = 'italian-vase-small';
UPDATE items SET replacement_cost =  5000 WHERE slug = 'italian-vase-large';
UPDATE items SET replacement_cost =  2299 WHERE slug = 'toile-round-tablecloth';
UPDATE items SET replacement_cost =  2499 WHERE slug = 'toile-rect-tablecloth';
UPDATE items SET replacement_cost =  9108 WHERE slug = 'patio-umbrella';
UPDATE items SET replacement_cost = 10000, replacement_estimated = 1 WHERE slug = 'cornhole-boards';

-- ---------------------------------------------------------------------------
-- bookings
-- ---------------------------------------------------------------------------
-- An inquiry Becca has decided to take. Separate from inquiries because an
-- inquiry is whatever a stranger typed, while a booking is what the business
-- agreed to, and the two diverge the moment she corrects a date by phone.
--
-- inquiry_id is nullable: a booking can start from a phone call with no
-- inquiry behind it.
--
-- The rental window is stored as explicit start and end timestamps rather than
-- derived from event_date. The standard is 48 hours, Friday 10am to Sunday 10am,
-- but it is a default and not a law, and the contract must state the window that
-- was actually agreed. Availability (Phase 02) will read these columns, which is
-- why the per-item buffers live on items and not here.

CREATE TABLE IF NOT EXISTS bookings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL,
  inquiry_id       INTEGER REFERENCES inquiries(id),

  client_name      TEXT    NOT NULL,
  client_email     TEXT    NOT NULL,
  client_phone     TEXT,

  event_date       TEXT,                        -- YYYY-MM-DD
  venue_name       TEXT,
  venue_address    TEXT,

  -- The 48 hour rental window, as agreed. ISO 8601.
  rental_start     TEXT,
  rental_end       TEXT,

  -- pickup | delivery. Delivery fee is a line on the contract, not a catalog item.
  fulfilment       TEXT    NOT NULL DEFAULT 'pickup',
  delivery_address TEXT,
  delivery_fee     INTEGER NOT NULL DEFAULT 0,  -- cents

  -- Music is not a catalog item yet (CLAUDE.md, Phase 01 remaining), so it is
  -- carried here as a name and a price rather than resolved from a table.
  music_package    TEXT,
  music_price      INTEGER NOT NULL DEFAULT 0,  -- cents

  -- The rental cart, as [{slug, qty}]. The priced breakdown is NOT stored here:
  -- it is recomputed by resolveCart when a contract is generated, and frozen
  -- into that contract. A booking's cart can change until a contract is sent.
  cart             TEXT    NOT NULL DEFAULT '[]',

  -- draft | confirmed | cancelled. A booking is confirmed when Becca says so,
  -- never by a payment event. Payments stay decoupled (owners, 2026-09-09).
  status           TEXT    NOT NULL DEFAULT 'draft',

  notes            TEXT                         -- internal, never shown to the client
);

CREATE INDEX IF NOT EXISTS idx_bookings_event   ON bookings(event_date);
CREATE INDEX IF NOT EXISTS idx_bookings_status  ON bookings(status, event_date);
CREATE INDEX IF NOT EXISTS idx_bookings_inquiry ON bookings(inquiry_id);

-- ---------------------------------------------------------------------------
-- contracts
-- ---------------------------------------------------------------------------
-- One row per contract generated. Superseding a contract writes a NEW row with
-- the next version rather than updating the old one, so the history of what was
-- sent is never destroyed. Only one row per booking is current.
--
-- token is the client's entire credential: an unguessable 32 character string in
-- the URL, emailed to them. That is deliberate and appropriate here. It addresses
-- exactly one record, it is already sitting in their inbox, and asking a couple to
-- create an account to read their own rental agreement is friction for no security.
-- It is NOT appropriate for the admin console, which lists every client's details
-- and sits behind Cloudflare Access instead.
--
-- snapshot is the frozen contract: client, dates, priced lines, replacement costs,
-- policy figures and the full agreement text. See the rule at the top of the file.

CREATE TABLE IF NOT EXISTS contracts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id    INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL,

  token         TEXT    NOT NULL UNIQUE,

  -- draft | sent | viewed | signed | void
  -- signed is unreachable until e-sign is switched on. The column carries it now
  -- so turning that on is a route and a form, not a migration against live rows.
  status        TEXT    NOT NULL DEFAULT 'draft',

  sent_at       TEXT,
  first_viewed_at TEXT,
  signed_at     TEXT,
  voided_at     TEXT,

  -- Frozen at generation. JSON. The only thing rendering reads.
  snapshot      TEXT    NOT NULL,

  -- Denormalised out of the snapshot so the console can list and total without
  -- parsing JSON for every row. The snapshot remains authoritative.
  total         INTEGER NOT NULL,              -- cents, everything included
  deposit       INTEGER NOT NULL DEFAULT 0,    -- cents
  balance_due_on TEXT                          -- YYYY-MM-DD
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_contracts_version ON contracts(booking_id, version);
CREATE INDEX IF NOT EXISTS idx_contracts_token   ON contracts(token);
CREATE INDEX IF NOT EXISTS idx_contracts_status  ON contracts(status, created_at DESC);

-- ---------------------------------------------------------------------------
-- signatures
-- ---------------------------------------------------------------------------
-- THE SEAM. Nothing writes to this table yet: the owners chose on 2026-09-11 to
-- ship generation and sending first and keep collecting signatures the way they
-- do today. It exists now so that switching e-sign on is a route plus a form,
-- not a schema change against a table that already holds live contracts.
--
-- The columns are what ESIGN and Tennessee's UETA actually care about, which is
-- not a drawn squiggle: intent to sign, attribution to a person, and an
-- unalterable record of precisely what that person was shown. The last of those
-- is already handled, because contracts.snapshot is exactly it. A typed name
-- against a frozen document with these columns beside it is stronger evidence
-- than a scanned image of a pen signature.
--
-- snapshot_sha256 is belt and braces: it lets anyone prove after the fact that
-- the snapshot row was not edited between signing and a dispute.

CREATE TABLE IF NOT EXISTS signatures (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id     INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  signed_at       TEXT    NOT NULL,

  -- client | owner. Becca countersigns from the console.
  party           TEXT    NOT NULL,
  typed_name      TEXT    NOT NULL,
  email           TEXT,

  -- Did they tick the box that says they intend this to be their signature.
  -- Without affirmative intent there is no signature, only a name in a field.
  intent_affirmed INTEGER NOT NULL DEFAULT 0,

  snapshot_sha256 TEXT    NOT NULL,
  ip_hash         TEXT,                        -- salted, as in inquiries
  user_agent      TEXT
);

CREATE INDEX IF NOT EXISTS idx_signatures_contract ON signatures(contract_id);
