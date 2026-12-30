/**
 * Inquiry tracking and the morning reminder.
 * Run (Node 22): node --experimental-sqlite --test src/followups.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, d1 } from './testdb.mjs';
import worker from './index.js';
import {
  assess, local, openInquiries, followupFor, recordContact, recordReply, recordNo, addInquiry,
  draftMessage, runMorning, followupsReady,
} from './followups.js';

const at = (day, time = '13:00') => `${day}T${time}:00.000Z`; // 13:00Z is 7am in winter
const base = { status: 'draft', event_date: '2027-10-02', started_at: at('2027-01-01'), reminders: 0 };

function setup() {
  const raw = freshDb();
  const mails = [], alerts = [];
  globalThis.fetch = async (url, init) => { alerts.push({ url, ...init }); return new Response('ok'); };
  const env = { augustine_inquiries: d1(raw), EMAIL: { send: async (m) => { mails.push(m); } }, NTFY_URL: 'https://ntfy.example/secret-topic' };
  return { raw, env, db: env.augustine_inquiries, mails, alerts };
}
const lead = (over = {}) => ({ name: 'Nora Vale', channel: 'instagram', email: 'nora@example.com', event_date: '2027-10-02', ...over });

test('Nashville days, winter and summer', () => {
  assert.deepEqual(local('2027-01-05T13:00:00Z'), { day: '2027-01-05', hour: 7 });
  assert.deepEqual(local('2027-07-05T12:00:00Z'), { day: '2027-07-05', hour: 7 });
  assert.equal(local('2027-01-05T03:00:00Z').day, '2027-01-04');
  assert.equal(local('2027-01-05T06:30:00Z').hour, 0);
});

test('a new inquiry is flagged the next day, not the same day', () => {
  assert.equal(assess(base, '2027-01-01').needs, false);
  const a = assess(base, '2027-01-02');
  assert.equal(a.state, 'unanswered');
  assert.equal(a.needs, true);
});

test('two weeks after contact, five days when the event is close', () => {
  const far = { ...base, last_contact_at: at('2027-01-05') };
  assert.equal(assess(far, '2027-01-18').state, 'waiting');
  assert.equal(assess(far, '2027-01-19').state, 'due');
  const near = { ...far, event_date: '2027-03-01' };
  assert.equal(assess(near, '2027-01-09').state, 'waiting');
  assert.equal(assess(near, '2027-01-10').state, 'due');
});

test('booked, declined and past events are never chased', () => {
  assert.equal(assess({ ...base, status: 'confirmed' }, '2027-02-01'), null);
  assert.equal(assess({ ...base, status: 'cancelled' }, '2027-02-01'), null);
  assert.equal(assess({ ...base, event_date: '2027-01-31' }, '2027-02-01'), null);
});

test('reminded twice, then gone quiet, whether or not she acts', async () => {
  const { env, db, mails, alerts } = setup();
  const { id } = await addInquiry(db, lead({ answered: true }), at('2027-01-05'));

  assert.equal((await runMorning(env, at('2027-01-18'))).contact, 0);
  assert.equal(mails.length, 0, 'nothing is sent on a quiet morning');

  assert.equal((await runMorning(env, at('2027-01-19'))).contact, 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'raugustinemusic@gmail.com');
  assert.match(mails[0].text, /Nora Vale/);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].url, 'https://ntfy.example/secret-topic');
  assert.doesNotMatch(alerts[0].body + JSON.stringify(alerts[0].headers), /Nora|Vale|example\.com\/|2027/, 'no client details on the phone');

  // Still on the page the next day, but not emailed again.
  assert.equal((await runMorning(env, at('2027-01-20'))).contact, 0);
  assert.equal((await followupFor(db, id, at('2027-01-20'))).at.needs, true);

  await recordContact(db, id, undefined, at('2027-01-20', '18:00'));
  assert.equal((await followupFor(db, id, at('2027-01-21'))).at.state, 'waiting');
  assert.equal((await runMorning(env, at('2027-02-03'))).contact, 1, 'second reminder');
  // She ignores this one.
  assert.deepEqual(await runMorning(env, at('2027-02-17')), { contact: 0, quiet: 1, mail: true, phone: false });
  assert.equal((await followupFor(db, id, at('2027-02-18'))).at.state, 'quiet');
  assert.equal((await runMorning(env, at('2027-03-30', '12:00'))).contact, 0, 'quiet stays quiet');
});

test('a reply stops the reminder, resets the count and brings back a quiet one', async () => {
  const { raw, db } = setup();
  const { id } = await addInquiry(db, lead({ answered: true }), at('2027-01-05'));
  raw.prepare('UPDATE followups SET reminders = 2, reminded_at = ?, quiet_at = ? WHERE booking_id = ?').run(at('2027-02-02'), at('2027-02-16'), id);
  await recordReply(db, id, at('2027-02-20'));
  const r = await followupFor(db, id, at('2027-02-21'));
  assert.equal(r.at.state, 'waiting');
  assert.equal(r.reminders, 0);
  assert.equal(r.at.dueOn, '2027-03-06');
});

test('an unanswered inquiry is listed every morning and never goes quiet', async () => {
  const { env, db } = setup();
  await addInquiry(db, lead(), at('2027-01-05', '22:00'));
  for (const d of ['2027-01-06', '2027-01-07', '2027-01-08', '2027-02-20']) {
    assert.equal((await runMorning(env, at(d))).contact, 1, d);
  }
});

test('saying no closes an inquiry but never a confirmed booking', async () => {
  const { raw, db } = setup();
  const { id } = await addInquiry(db, lead(), at('2027-01-05'));
  assert.equal(await recordNo(db, id), true);
  assert.equal((await openInquiries(db, at('2027-01-08'))).length, 0);
  raw.prepare("UPDATE bookings SET status = 'confirmed' WHERE id = ?").run(id);
  assert.equal(await recordNo(db, id), false);
});

test('runs once a day, and only at 7am Nashville', async () => {
  const { env, db, mails } = setup();
  await addInquiry(db, lead(), at('2027-01-05'));
  assert.ok((await runMorning(env, at('2027-01-06', '12:00'))).skipped);
  assert.equal((await runMorning(env, at('2027-01-06', '13:00'))).contact, 1);
  assert.ok((await runMorning(env, at('2027-01-06', '13:01'))).skipped);
  assert.equal(mails.length, 1);
});

test('if nothing could be delivered the reminder is not used up', async () => {
  const { env, db } = setup();
  const { id } = await addInquiry(db, lead({ answered: true }), at('2027-01-05'));
  const broken = { ...env, NTFY_URL: undefined, EMAIL: { send: async () => { throw new Error('down'); } } };
  assert.equal((await runMorning(broken, at('2027-01-19'))).failed, true);
  assert.equal((await followupFor(db, id)).reminders, 0);
  assert.equal((await runMorning(env, at('2027-01-20'))).contact, 1);
});

test('drafted messages fit where things stand, with no dashes', async () => {
  const r = { client_name: 'Nora Vale', event_date: '2027-10-02', reminders: 1, at: { state: 'due' } };
  const withQuote = draftMessage(r, 'https://x/q/ABC').body;
  assert.match(withQuote, /^Hi Nora,/);
  assert.match(withQuote, /quote I sent you for October 2, 2027/);
  assert.doesNotMatch(draftMessage(r, null).body, /quote/);
  assert.match(draftMessage({ ...r, reminders: 2 }, null).body, /one last time/);
  assert.match(draftMessage({ ...r, at: { state: 'unanswered' } }, null).body, /Thank you for reaching out/);
  assert.match(draftMessage({ ...r, client_name: 'Unnamed client' }, null).body, /^Hi there,/);
  assert.doesNotMatch(withQuote, /[\u2013\u2014]/);
});

test('ad leads: secret required, stored once, date kept as written', async () => {
  const { raw, env } = setup();
  const send = (body, token = 'tok', e = { ...env, LEADS_TOKEN: 'tok' }) => worker.fetch(new Request('https://augustineevents.com/api/leads', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }), e, {});
  const l = { external_id: '123', name: 'Ada Bell', email: 'ada@example.com', phone: '615 555 0100', event_date: 'next fall', received_at: '2026-12-29T20:00:00Z' };
  assert.equal((await send(l, 'tok', env)).status, 404, 'no secret set, no endpoint');
  assert.equal((await send(l, 'wrong')).status, 401);
  assert.equal((await send({ external_id: '9' })).status, 422);
  assert.equal((await send(l)).status, 201);
  assert.equal((await send(l)).status, 200);
  const rows = raw.prepare('SELECT b.*, f.received_at, i.message FROM bookings b JOIN followups f ON f.booking_id = b.id JOIN inquiries i ON i.id = b.inquiry_id').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client_phone, '615 555 0100');
  assert.equal(rows[0].received_at, '2026-12-29T20:00:00.000Z');
  assert.match(rows[0].message, /next fall/);
});

test('without the migration everything is skipped quietly', async () => {
  const { raw, env, db } = setup();
  raw.exec('DROP TABLE followups');
  assert.equal(await followupsReady(db), false);
  assert.ok((await runMorning(env, at('2027-01-06'))).skipped);
});
