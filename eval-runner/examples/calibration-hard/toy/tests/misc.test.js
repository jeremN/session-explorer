import assert from 'node:assert/strict';
import { test } from 'node:test';

import { booleanOf, loadSettings } from '../src/config.js';
import { cell, invoicesCsv } from '../src/csv.js';
import { parseDay } from '../src/dates.js';
import { createEmitter } from '../src/events.js';
import { convert, lookup, rateFromText } from '../src/fx.js';
import { checkDigit, createSequence, invoiceNumber, parseInvoiceNumber } from '../src/ids.js';
import { createJournal } from '../src/journal.js';
import { dueDay, dueReminders, sendReminders } from '../src/reminders.js';
import { prorate } from '../src/subscriptions.js';

test('invoice numbers carry a Luhn check digit', () => {
	assert.equal(checkDigit('7992739871'), 3);
	const number = invoiceNumber(2026, 123);
	assert.match(number, /^INV-2026-000123-\d$/);
	assert.deepEqual(parseInvoiceNumber(number), { year: 2026, sequence: 123 });
	assert.equal(parseInvoiceNumber(number.slice(0, -1) + ((Number(number.at(-1)) + 1) % 10)), undefined);
	const next = createSequence({ 2026: 41 });
	assert.match(next(2026), /^INV-2026-000042-/);
	assert.match(next(2027), /^INV-2027-000001-/);
});

test('settings: defaults, file, environment', () => {
	const settings = loadSettings({ seller: { name: 'Shop' } }, { LEDGER_REMINDER_DAYS: '7', LEDGER_SANDBOX: 'no' });
	assert.deepEqual(settings.seller, { region: 'fr', name: 'Shop' });
	assert.equal(settings.reminderDays, 7);
	assert.equal(settings.sandbox, false);
	assert.throws(() => loadSettings({}, { LEDGER_MAX_RETRIES: '-1' }), /whole number/);
	assert.throws(() => booleanOf('maybe', 'X'), /true or false/);
});

test('the emitter keeps going when a listener throws, and once runs once', () => {
	const errors = [];
	const emitter = createEmitter((error) => errors.push(error.message));
	const seen = [];
	emitter.on('paid', () => {
		throw new Error('boom');
	});
	emitter.once('paid', (id) => seen.push(`once ${id}`));
	emitter.on('paid', (id) => seen.push(id));
	emitter.emit('paid', 'a');
	emitter.emit('paid', 'b');
	assert.deepEqual(seen, ['once a', 'a', 'b']);
	assert.deepEqual(errors, ['boom', 'boom']);
});

test('csv cells are quoted and formulas are defused', () => {
	assert.equal(cell('a,b'), '"a,b"');
	assert.equal(cell('say "hi"'), '"say ""hi"""');
	assert.equal(cell('=SUM(A1)'), "'=SUM(A1)");
	assert.equal(cell(null), '');
	assert.equal(cell(-100), '-100');
	assert.equal(cell('-cmd'), "'-cmd");
	const csv = invoicesCsv([{ number: 'INV-1', customerName: 'Ada, Ltd', issuedAt: parseDay('2026-03-01'), net: 100, tax: 20, total: 120, status: 'paid' }]);
	assert.equal(csv, 'number,customer,issued,net,tax,total,status\r\nINV-1,"Ada, Ltd",2026-03-01,100,20,120,paid\r\n');
});

test('fx: rates in millionths, no float on the way', () => {
	assert.equal(rateFromText('1.0832'), 1_083_200);
	assert.equal(convert(10_000, 1_083_200), 10_832);
	assert.equal(convert(-5, 1_500_000), -8);
	assert.equal(lookup({ 'EUR>USD': 2_000_000 }, 'USD', 'EUR'), 500_000);
	assert.throws(() => lookup({}, 'EUR', 'JPY'), /no rate/);
});

test('the journal stays balanced and postAll is all or nothing', () => {
	const journal = createJournal();
	journal.post({ from: 'customer', to: 'revenue', amount: 1200 });
	assert.throws(() => journal.postAll([{ from: 'a', to: 'b', amount: 5 }, { from: 'a', to: 'a', amount: 5 }]), /none was posted/);
	assert.equal(journal.balance('a'), 0);
	assert.equal(journal.trialBalance(), 0);
	assert.equal(journal.balance('revenue'), 1200);
	assert.equal(journal.history('customer')[0].amount, 1200);
});

test('reminders: due days and the days between two reminders', async () => {
	assert.equal(dueDay(parseDay('2026-01-31'), false).toISOString().slice(0, 10), '2026-03-02');
	assert.equal(dueDay(parseDay('2026-01-31'), true).toISOString().slice(0, 10), '2026-02-28');
	const today = parseDay('2026-03-20');
	const open = [
		{ number: 'A', status: 'open', dueAt: parseDay('2026-03-01'), total: 100, currency: 'EUR' },
		{ number: 'B', status: 'open', dueAt: parseDay('2026-03-10'), total: 100, currency: 'EUR' },
		{ number: 'C', status: 'open', dueAt: parseDay('2026-02-01'), remindedAt: parseDay('2026-03-15'), total: 100, currency: 'EUR' }
	];
	assert.deepEqual(dueReminders(open, today, 14).map((invoice) => invoice.number), ['A']);
	const saved = [];
	const sent = await sendReminders(open, today, 7, async (invoice) => {
		if (invoice.number === 'B') throw new Error('mail down');
	}, async (invoice) => saved.push(invoice.number));
	assert.deepEqual(sent, ['A']);
	assert.deepEqual(saved, ['A']);
});

test('prorate credits the old plan and charges the new one on the same share', () => {
	const result = prorate(3000, 6000, parseDay('2026-03-16'), 1);
	assert.equal(result.credit, 1548);
	assert.equal(result.charge, 3097);
	assert.equal(result.due, 1549);
});
