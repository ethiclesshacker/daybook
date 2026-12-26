// Reading a payment, a ticket, a place or a product off a screenshot, and
// deciding whether the ledger already has it. Everything here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readPayment, readTicket, readPlace, readProduct } from '../ledger/screens/read.js';
import { matchPayment, matchTicket } from '../ledger/screens/match.js';
import { extractDeterministic } from '../src/ledger/email.js';

const opts = { timeZone: 'Asia/Kolkata' };
const shot = (text, created = '2031-03-02T16:00:00Z') => ({ id: 'x', created, text });
const pay = (text, created) => readPayment(shot(text, created), opts);

const RECEIPTS = {
  one: '20:16\n<\nPaid ·1,450\nPay again\nTo Corner Tea Stall\n2 Mar \'31, 8:14 pm\nNotes: Team snacks\nClaim reward\nShare\nFrom: example savings\nxx4321\nTo: Corner Tea Stall\ncornertea@upi\nUPI Ref ID\n123456789012\nTransaction ID\nABC1d2ddfb3d9',
  two: 'Transaction Successful\n08:14 pm on 02 Mar 2031\nPaid to\nCorner Tea Stall\ncornertea@upi\n₹1,450\nTransfer Details\nTransaction ID\nT3103022014000000000001\nDebited from\nXXXXXX4321\n₹1,450\nUTR: 123456789012',
  three: 'To Corner Tea Stall\n₹1,450\nCompleted\n2 Mar 2031, 8:14 pm\nExample Bank 4321\nUPI transaction ID\n123456789012\nTo: CORNER TEA STALL\nFrom: ASHA EXAMPLE',
};

test('a UPI receipt gives payee, amount, reference and its own time', () => {
  for (const [name, text] of Object.entries(RECEIPTS)) {
    const p = pay(text);
    assert.ok(p, name);
    assert.deepEqual([p.payee, p.amount, p.ref, p.at], ['Corner Tea Stall', 1450, '123456789012', '2031-03-02T14:44:00.000Z'], name);
  }
  assert.deepEqual([pay(RECEIPTS.one).account, pay(RECEIPTS.one).vpa, pay(RECEIPTS.one).note], ['4321', 'cornertea@upi', 'Team snacks']);
  assert.equal(pay(RECEIPTS.two).account, '4321');
});

test('anything that is not a finished payment of yours is left alone', () => {
  const base = RECEIPTS.one;
  const no = {
    failed: base.replace('Pay again', 'Payment failed'), declined: `${base}\nDeclined by your bank`, pending: base.replace('Pay again', 'Pending'),
    requested: 'Payment request\nAsha requested ₹1,450\nPay\nUPI Ref ID 123456789012', received: base.replace('To Corner', 'Received from Corner'),
    refund: `${base}\nRefund initiated`, balance: 'Available balance\n₹1,450\n2 Mar 2031, 8:14 pm', otp: 'Your OTP for ₹1,450 is 445566',
    chat: `Meera\nonline\n${base}`, bubbles: `${base}\n20:15\n20:17\n20:18`, mail: `Subject: Fwd: receipt\n${base}`,
    said: 'Paid 1,450 to Corner Tea Stall yesterday, UPI ref 123456789012',
    history: `${base}\nPaid to Corner Books\nPaid to Corner Cafe`, cart: 'Cart (2)\nTotal ₹1,450\nProceed to pay',
    'no reference': base.replace('123456789012', ''), 'no payee': base.replace(/To:? Corner Tea Stall/g, ''), 'no date': base.replace("2 Mar '31, 8:14 pm", ''),
    'two amounts': `${base}\n₹99`, 'two references': `${base}\nUTR: 210987654321`, 'no rupee sign': base.replace('·1,450', '71,450'),
    'an unclear sign and no comma': base.replace('·1,450', '·1450'), 'a date after the screenshot': base.replace("2 Mar '31", "2 Mar '32"),
    'a date with no year': base.replace(" '31", ''),
  };
  for (const [why, text] of Object.entries(no)) assert.equal(pay(text), null, why);
  assert.equal(pay(base, 'nonsense'), null);
  assert.equal(pay(''), null);
});

const event = (extra = {}, data = {}) => ({ id: 'e', type: 'purchase', status: 'confirmed', title: 'UPI payment', occurred_at: '2031-03-02T14:45:00Z',
  ...extra, data: { amount: 1450, currency: 'INR', direction: 'debit', ...data } });

test('the UPI reference decides; without it, the exact amount, the time and the name', () => {
  const p = pay(RECEIPTS.one);
  const is = (events, answer, why) => assert.deepEqual(Object.keys(matchPayment(p, [].concat(events)))[0], answer, why);
  is(event({ occurred_at: '2031-03-05T00:00:00Z' }, { transaction_id: '123456789012', merchant: 'R Example' }), 'match', 'whatever the name and day');
  is(event({}, { transaction_id: '123456789012', amount: 145 }), 'unsure', 'one of the two was misread');
  is(event({}, { transaction_id: '999999999999', merchant: 'Corner Tea Stall' }), 'none', 'a second payment of the same amount');
  is(event(), 'match', 'same amount, a minute apart, no name');
  is(event({}, { merchant: 'Corner Tea' }), 'match');
  is(event({}, { merchant: 'Example Books' }), 'unsure', 'another name');
  is(event({ occurred_at: '2031-03-02T06:00:00Z' }, { merchant: 'Corner Tea' }), 'unsure', 'the same shop that morning');
  is(event({}, { amount: 1451 }), 'none', 'close is not equal');
  is(event({}, { direction: 'credit' }), 'none');
  is(event({}, { currency: 'USD' }), 'none');
  is([event(), event({ id: 'f' })], 'unsure', 'two it could be');
  is([], 'none');
});

test("the bank's mail about a UPI debit carries the reference the receipt shows; a reversal does not", () => {
  const read = text => extractDeterministic({ messageId: 'm', date: new Date('2031-03-02T14:45:00Z'), subject: 'Account update', text,
    from: { name: 'Example Bank', address: 'alerts@examplebank.com' } }, { timeZone: 'Asia/Kolkata' }).extractions[0];
  for (const text of ['Rs.1450.00 has been debited from account ending 4321 to VPA rk@okexample (R EXAMPLE) on 02-03-31. UPI transaction reference no.: 123456789012.',
    '₹1450 debited from your example account xx4321 via UPI.\nTo\nR EXAMPLE\nRRN\n123456789012\nBest,\nTeam']) {
    const mail = read(text);
    assert.equal(mail.data.transaction_id, '123456789012');
    assert.ok(matchPayment(pay(RECEIPTS.one), [{ ...mail, id: 'm' }]).match, 'though the names differ');
  }
  const back = read('Rs.1450.00 has been credited to account ending 4321 via UPI. UPI transaction reference no.: 123456789012.');
  assert.deepEqual([back.data.direction, back.data.transaction_id], ['credit', undefined]);
});

const FILM = '15:30\n1\nThe Quiet Harbour\n@ M-Ticket\nSun, 9 Mar, 2031\n09:30 PM\nEnglish (2D)\nCL-F7,F8\nINOX: Example Mall (SCREEN 4)\nBooking ID\nWXYZ123';
const FLIGHT = 'Boarding Pass\nASHA EXAMPLE\nPNR\nQWE4RT\n6E 1234\nXAA\nXBB\nDate 9 Mar 2031\nBoarding 17:55\nDeparture 18:40\nSeat 14C';
const TRAIN = 'PNR: 1234567890\nTrain No 12345\nEXPRESS\nABC - DEF\nDeparture 22:40 9 Mar 2031\nCNF/B2/14';
const ticketOf = text => readTicket(shot(text), opts);

test('a booked film, flight and train, with the last day the ticket is needed', () => {
  const film = ticketOf(FILM);
  assert.deepEqual([film.title, film.subtype, film.at, film.data.place, film.data.seats, film.ref, film.keep_until],
    ['The Quiet Harbour', 'movie', '2031-03-09T16:00:00.000Z', 'INOX: Example Mall', 'CL-F7,F8', 'WXYZ123', '2031-03-09']);
  assert.equal(film.key, 'happens:the-quiet-harbour:2031-03-09t16-00', 'the key the mail reader uses');
  const flight = ticketOf(FLIGHT);
  assert.deepEqual([flight.title, flight.ref, flight.at, flight.keep_until], ['Flight 6E 1234 XAA → XBB', 'QWE4RT', '2031-03-09T13:10:00.000Z', '2031-03-10']);
  const train = ticketOf(TRAIN);
  assert.deepEqual([train.title, train.ref, train.at], ['Train 12345 ABC → DEF', '1234567890', '2031-03-09T17:10:00.000Z']);
  assert.equal(ticketOf(FLIGHT.replace(' 2031', '')).at, flight.at, 'the next 9 March');
});

test('a page before payment, a list, a waitlist and a talk about tickets are not tickets', () => {
  for (const [why, text] of Object.entries({
    'before paying': FILM.replace('15:30', 'Confirm booking').replace('WXYZ123', 'WXYZ123\nPay with'),
    'no booking': FILM.replace('Booking ID\nWXYZ123', ''), cancelled: `${FILM}\nCancelled`, 'two shows': `${FILM}\nMon, 10 Mar, 2031\n09:30 PM`,
    'no cinema': FILM.replace(/INOX.*/, ''), waitlisted: TRAIN.replace('CNF/B2/14', 'WL 14'), 'two flights': `${FLIGHT}\n6E 4321`,
    'no departure time': FLIGHT.replace('Departure 18:40', ''), 'no route': FLIGHT.replace('XAA\nXBB\n', ''),
    chat: `Meera\nonline\n${FLIGHT}`, 'years away': FLIGHT.replace('2031', '2039'), search: 'Search flights\n6E 1234\nXAA - XBB\nfrom ₹4,500',
  })) assert.equal(ticketOf(text), null, why);
});

test('a ticket finds the same evening or journey, not its own purchase', () => {
  const t = ticketOf(FILM);
  const show = { id: 'show', type: 'entertainment', subtype: 'movie', title: 'The Quiet Harbour', occurred_at: t.at, data: {} };
  const sale = { id: 'sale', type: 'entertainment', subtype: 'movie', title: 'Ticket — x', occurred_at: '2031-03-09T12:00:00Z', data: { booking_reference: 'WXYZ123', amount: 600 } };
  assert.equal(matchTicket(t, [sale, show]).match.id, 'show');
  assert.equal(matchTicket(t, [sale, show]).booking.id, 'sale');
  assert.equal(matchTicket(t, [sale]).match, undefined);
  assert.equal(matchTicket(t, [{ ...show, title: 'Paper Lanterns' }]).unsure.id, 'show');
  assert.ok(matchTicket(t, []).none);
  const f = ticketOf(FLIGHT);
  assert.ok(matchTicket(f, [{ id: 'f', type: 'travel', subtype: 'flight', title: 'Flight', occurred_at: f.at, data: { flight_number: '6E1234' } }]).match);
});

test('one place on a map, with its address when it is shown', () => {
  const card = '12:05\n•••\nt Lake Rd\nThe Saffron\nCourtyard Cafe\n4.5 *\n** (1,234) • 9 min\nCafe\nOpen • Closes 22:30\nDirections\nStart\nOverview\nReviews\nPhotos';
  assert.deepEqual(readPlace(shot(card)), { name: 'The Saffron Courtyard Cafe', area: null });
  assert.equal(readPlace(shot(`${card}\n12, Lake Road, near Old Mill,\nLakeside, Exampleton,\nExampleshire 560999\nOpen • Closes 22:30`)).area,
    '12, Lake Road, near Old Mill, Lakeside, Exampleton, Exampleshire 560999');
  for (const [why, text] of Object.entries({
    'a list': `${card}\nOther Cafe\n4.1 *\nDirections`, 'a chat location': 'Meera\nLake Road, Exampleton\nLive\nDirections\n2 km',
    'a name in another script only': card.replace('The Saffron\nCourtyard Cafe', 'xqz\nseiN'), 'a bare map': 'Lake Rd\nCafe\nView\nDirections',
  })) assert.equal(readPlace(shot(text)), null, why);
});

test('one product with a price and a shop, and not a cart, a list or an order', () => {
  const page = 'Amazon\nVisit the Lumo Store\n4.3 * (210)\nLumo Arc Desk Lamp, Warm White,\nTouch Dimmer\n₹1,499\nM.R.P.: ₹2,999\nAdd to Cart\nBuy Now';
  assert.deepEqual(readProduct(shot(page)), { name: 'Lumo Arc Desk Lamp, Warm White, Touch Dimmer', shop: 'Amazon', price: 1499 });
  assert.equal(readProduct(shot('PharmEasy\nExample Vitamin Tablets\nStrip Of 10\nBy EXAMPLE LABS\n·99.50\nAdd To Cart')).price, 99.5);
  for (const [why, text] of Object.entries({
    'a list': `${page}\nAdd to Cart`, 'a cart': `Cart (1)\n${page}`, 'an order': `Order placed\n${page}`, 'two prices': `${page}\n₹1,299`,
    'no shop': page.replace('Amazon\n', ''), 'no brand line': page.replace('Visit the Lumo Store\n', ''),
  })) assert.equal(readProduct(shot(text)), null, why);
});
