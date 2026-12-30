-- Inquiry tracking and follow-up reminders (2026-12-30).
--
-- Additive only: three new tables, nothing existing is altered, so applying it
-- ahead of the code changes nothing on the live site. The console also works
-- without it (src/followups.js checks), it just shows no follow-ups.

-- One row per booking that has any contact history. No row simply means nothing
-- has been recorded yet; the rules in src/followups.js then fall back to when
-- the inquiry arrived and when its documents were sent.
CREATE TABLE IF NOT EXISTS followups (
  booking_id       INTEGER PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  channel          TEXT,                        -- a key of CHANNELS, null = work it out from the booking
  external_id      TEXT,                        -- the ad lead's own id, so one lead is stored once
  received_at      TEXT,                        -- when they first got in touch, if not when the row was made
  last_contact_at  TEXT,                        -- Becca last wrote or spoke to them
  replied_at       TEXT,                        -- they last wrote or spoke to her
  reminders        INTEGER NOT NULL DEFAULT 0,  -- reminders since their last reply
  reminded_at      TEXT,
  quiet_at         TEXT                         -- moved to Gone quiet
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_followups_external ON followups(external_id);

-- What happened and when, shown on the booking page. Append only.
CREATE TABLE IF NOT EXISTS contact_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id  INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  at          TEXT    NOT NULL,
  what        TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contact_log_booking ON contact_log(booking_id, id);

-- One row per morning the reminders ran, so a repeated trigger cannot send twice.
CREATE TABLE IF NOT EXISTS followup_runs (
  day     TEXT PRIMARY KEY,                     -- YYYY-MM-DD, Nashville
  ran_at  TEXT NOT NULL
);
