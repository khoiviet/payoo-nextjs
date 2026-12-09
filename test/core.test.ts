// Pure core of the Payoo gateway: hashing, order XML, create-link response parsing, IPN parsing and signature checks.
// No network, no clock, no environment. Every expected value below is computed independently (Node crypto or a hand-written string),
// never by calling the function under test again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  asciiText,
  buildOrderXml,
  encodeUrlValue,
  isAllowedPayooUrl,
  isTestOrderNo,
  makeTestOrderNo,
  parseCreateResponse,
  parseIpn,
  payooChecksum,
  payooErrorMessage,
  sha512Hex,
  validateBaseUrl,
  validityTime,
  verifyIpnSignature,
  xmlEscape,
} from '../dist/core.js';

const sha = (text: string) => createHash('sha512').update(text, 'utf8').digest('hex').toUpperCase();

// ───────────────────────────── hashing ─────────────────────────────

test('sha512Hex: UPPERCASE hex, matches the standard SHA-512("abc") vector, hashes UTF-8', () => {
  assert.equal(
    sha512Hex('abc'),
    'DDAF35A193617ABACC417349AE20413112E6FA4E89A97EA20A9EEEE64B55D39A2192992A274FC1A836BA3C23A3FEEBBD454D4423643CE80E2A9AC94FA54CA49F',
  );
  assert.equal(sha512Hex('Hà Nội'), sha('Hà Nội'));
});

test('payooChecksum = SHA512(checksumKey + orderXml): the key goes first', () => {
  assert.equal(payooChecksum('KEY', '<shops/>'), sha('KEY<shops/>'));
  assert.notEqual(payooChecksum('KEY', '<shops/>'), sha('<shops/>KEY'));
});

// ───────────────────────────── XML / URL safe strings ─────────────────────────────

test('xmlEscape: escapes the five special characters, & first (no double escaping of its own output)', () => {
  assert.equal(xmlEscape(`A & B <c> "d" 'e'`), 'A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos;');
  assert.equal(xmlEscape('&amp;'), '&amp;amp;', 'an existing entity is escaped too: the function does not guess intent');
});

test("encodeUrlValue: percent-encodes everything outside [A-Za-z0-9-_.~], space is %20 (never +), including !'()*", () => {
  assert.equal(encodeUrlValue('https://shop.example.com/a b?x=1&y=2'), 'https%3A%2F%2Fshop.example.com%2Fa%20b%3Fx%3D1%26y%3D2');
  assert.equal(encodeUrlValue("!'()*"), '%21%27%28%29%2A');
  assert.equal(encodeUrlValue('đơn'), '%C4%91%C6%A1n');
  assert.match(encodeUrlValue(`a'b"c<d>&e`), /^[A-Za-z0-9%\-_.~]+$/, 'nothing left that would need XML escaping');
});

test('asciiText: strips Vietnamese diacritics (đ → d), unknown characters become spaces, whitespace collapses, length is capped', () => {
  assert.equal(asciiText('Thanh toán đơn ORDER001 — Cửa hàng'), 'Thanh toan don ORDER001 Cua hang');
  assert.equal(asciiText('  a\n\tb   c  '), 'a b c');
  assert.equal(asciiText('x'.repeat(500), 40).length, 40);
  assert.equal(asciiText('😀'), '');
});

// ───────────────────────────── validity time ─────────────────────────────

test('validityTime: yyyyMMddHHmmss in VIETNAM time (UTC+7), exact minutes added', () => {
  // 03:00 UTC = 10:00 in Vietnam; +30 min = 10:30:00.
  assert.equal(validityTime(new Date('2026-12-09T03:00:00Z'), 30), '20261209103000');
});

test('validityTime: crossing Vietnam midnight moves to the next day (not UTC)', () => {
  // 16:45 UTC = 23:45 in Vietnam on the 9th; +30 min = 00:15 on the 10th.
  assert.equal(validityTime(new Date('2026-12-09T16:45:00Z'), 30), '20261210001500');
  // New year's eve: 16:50 UTC on 31 Dec = 23:50 in Vietnam; +20 min = 00:10 on 1 Jan.
  assert.equal(validityTime(new Date('2026-12-31T16:50:00Z'), 20), '20270101001000');
});

// ───────────────────────────── order XML ─────────────────────────────

const BASE = {
  username: 'my_shop',
  shopId: '12345',
  shopTitle: 'My Shop',
  shopDomain: 'https://shop.example.com',
  backUrl: 'https://shop.example.com/checkout/return',
  orderNo: 'TEST_ABC_1234',
  amountVND: 10000,
  description: 'My Shop - test payment',
  notifyUrl: 'https://shop.example.com/api/payoo/ipn',
  validityTime: '20261209103000',
  encodeUrls: true,
};

test('buildOrderXml: tags in the order of the Payoo docs, one line, URLs and description percent-encoded', () => {
  assert.equal(
    buildOrderXml(BASE),
    '<shops><shop>' +
      '<username>my_shop</username>' +
      '<shop_id>12345</shop_id>' +
      '<shop_title>My Shop</shop_title>' +
      '<shop_domain>https://shop.example.com</shop_domain>' +
      '<shop_back_url>https%3A%2F%2Fshop.example.com%2Fcheckout%2Freturn</shop_back_url>' +
      '<order_no>TEST_ABC_1234</order_no>' +
      '<order_cash_amount>10000</order_cash_amount>' +
      '<order_description>My%20Shop%20-%20test%20payment</order_description>' +
      '<notify_url>https%3A%2F%2Fshop.example.com%2Fapi%2Fpayoo%2Fipn</notify_url>' +
      '<validity_time>20261209103000</validity_time>' +
      '<jsonresponse>TRUE</jsonresponse>' +
      '</shop></shops>',
  );
});

test('buildOrderXml: with URL encoding off the strings stay as they are (still XML-escaped); the description is still ASCII only', () => {
  const xml = buildOrderXml({ ...BASE, encodeUrls: false, backUrl: 'https://shop.example.com/x?a=1&b=2', description: 'Đơn A & B' });
  assert.match(xml, /<shop_back_url>https:\/\/shop\.example\.com\/x\?a=1&amp;b=2<\/shop_back_url>/);
  assert.match(xml, /<order_description>Don A &amp; B<\/order_description>/);
  assert.match(xml, /<notify_url>https:\/\/shop\.example\.com\/api\/payoo\/ipn<\/notify_url>/);
});

test('buildOrderXml: XML characters in shop title / username are escaped: no foreign tag can be injected', () => {
  const xml = buildOrderXml({ ...BASE, shopTitle: 'A</shop_title><x>&', username: 'u"<b>' });
  assert.match(xml, /<shop_title>A&lt;\/shop_title&gt;&lt;x&gt;&amp;<\/shop_title>/);
  assert.match(xml, /<username>u&quot;&lt;b&gt;<\/username>/);
  assert.equal(xml.split('<shop>').length - 1, 1, 'still exactly one <shop>');
  assert.equal(xml.split('<x>').length - 1, 0);
});

test('buildOrderXml: <customer> appears only when at least one field has a value, and only with the filled fields (name, phone, address, email)', () => {
  assert.doesNotMatch(buildOrderXml(BASE), /<customer>/);
  assert.doesNotMatch(buildOrderXml({ ...BASE, customer: { name: '', phone: '  ' } }), /<customer>/);
  const xml = buildOrderXml({ ...BASE, customer: { name: 'Nguyễn Văn A', email: 'a@b.vn' } });
  assert.match(xml, /<validity_time>20261209103000<\/validity_time><customer><name>Nguyễn Văn A<\/name><email>a@b\.vn<\/email><\/customer><jsonresponse>TRUE<\/jsonresponse>/);
});

test('buildOrderXml: rejects bad input BEFORE hashing and sending: order number, amount, validity time', () => {
  assert.throws(() => buildOrderXml({ ...BASE, orderNo: 'có dấu' }), /order number/i);
  assert.throws(() => buildOrderXml({ ...BASE, orderNo: 'A'.repeat(33) }), /order number/i);
  assert.throws(() => buildOrderXml({ ...BASE, orderNo: '' }), /order number/i);
  assert.throws(() => buildOrderXml({ ...BASE, amountVND: 0 }), /amount/i);
  assert.throws(() => buildOrderXml({ ...BASE, amountVND: 1500.5 }), /amount/i);
  assert.throws(() => buildOrderXml({ ...BASE, amountVND: -5 }), /amount/i);
  assert.throws(() => buildOrderXml({ ...BASE, amountVND: Number.NaN }), /amount/i);
  assert.throws(() => buildOrderXml({ ...BASE, validityTime: '2026-12-09' }), /validityTime/);
  assert.doesNotThrow(() => buildOrderXml({ ...BASE, orderNo: 'A'.repeat(32) }));
});

// ───────────────────────────── test order numbers ─────────────────────────────

test('makeTestOrderNo: starts with TEST_, only [A-Za-z0-9_], at most 32 chars, two calls in the same second differ', () => {
  const now = new Date('2026-12-09T03:00:00Z');
  const a = makeTestOrderNo(now);
  const b = makeTestOrderNo(now);
  for (const orderNo of [a, b]) {
    assert.match(orderNo, /^TEST_[A-Z0-9]+_[A-Z0-9]{6}$/);
    assert.ok(orderNo.length <= 32);
    assert.equal(isTestOrderNo(orderNo), true);
  }
  assert.notEqual(a, b);
});

test('isTestOrderNo: only a leading TEST_ counts (case-insensitive); real order numbers do not', () => {
  assert.equal(isTestOrderNo('TEST_X'), true);
  assert.equal(isTestOrderNo('test_x'), true);
  assert.equal(isTestOrderNo('ORDER_1001'), false);
  assert.equal(isTestOrderNo('MYTEST_X'), false);
  assert.equal(isTestOrderNo(''), false);
});

// ───────────────────────────── Payoo URLs ─────────────────────────────

test('isAllowedPayooUrl: https and Payoo domains only (subdomains included); http, foreign hosts, @-spoofing and suffix tricks are refused', () => {
  for (const ok of [
    'https://payoo.vn/v2/paynow/detail?_token=abc',
    'https://newsandbox.payoo.ai//v2//paynow//detail?_token=abc',
    'https://newsandbox.payoo.com.vn/v2/paynow/detail?_token=abc',
    'https://www.payoo.vn/x',
  ]) {
    assert.equal(isAllowedPayooUrl(ok), true, ok);
  }
  for (const bad of [
    'http://payoo.vn/x',
    'https://evil.example/payoo.vn',
    'https://payoo.vn.evil.example/x',
    'https://notpayoo.vn/x',
    'https://payoo.vn@evil.example/x',
    'javascript:alert(1)',
    '//payoo.vn/x',
    'not a url',
    '',
  ]) {
    assert.equal(isAllowedPayooUrl(bad), false, bad);
  }
});

test('validateBaseUrl: https + Payoo domain, trailing slash removed, no user:pass, query or fragment; anything else is null', () => {
  assert.equal(validateBaseUrl('https://newsandbox.payoo.ai/v2/'), 'https://newsandbox.payoo.ai/v2');
  assert.equal(validateBaseUrl(' https://payoo.vn/v2 '), 'https://payoo.vn/v2');
  assert.equal(validateBaseUrl('http://payoo.vn/v2'), null);
  assert.equal(validateBaseUrl('https://evil.example/v2'), null);
  assert.equal(validateBaseUrl('https://user:pw@payoo.vn/v2'), null);
  assert.equal(validateBaseUrl('https://payoo.vn/v2?x=1'), null);
  assert.equal(validateBaseUrl('https://payoo.vn/v2#frag'), null);
  assert.equal(validateBaseUrl(''), null);
});

// ───────────────────────────── create-link response ─────────────────────────────

const OK_BODY = JSON.stringify({
  result: 'success',
  checksum: 'ABC',
  order: {
    order_no: 'TEST_ABC_1234',
    amount: '10000',
    expiry_date: '09/12/2026 10:30:00',
    payment_url: 'https://newsandbox.payoo.ai//v2//paynow//detail?_token=7523dbeaf7798e03d6b21991501af11d',
  },
});

test('parseCreateResponse: success → order number, amount (a number), expiry text, payment URL', () => {
  const result = parseCreateResponse(200, OK_BODY);
  assert.ok(result.ok);
  assert.equal(result.orderNo, 'TEST_ABC_1234');
  assert.equal(result.amountVND, 10000);
  assert.equal(result.expiresAtText, '09/12/2026 10:30:00');
  assert.match(result.paymentUrl, /^https:\/\/newsandbox\.payoo\.ai\//);
});

test('parseCreateResponse: result=fail → error code + a readable sentence, with the original Payoo text appended', () => {
  const result = parseCreateResponse(200, JSON.stringify({ result: 'fail', message: 'Decrypt failed', order: null, errorcode: 401 }));
  assert.ok(!result.ok);
  assert.equal(result.kind, 'rejected');
  assert.equal(result.code, 401);
  assert.match(result.message, /checksum/i);
  assert.match(result.message, /Decrypt failed/);
});

test('parseCreateResponse: an HTML error page (Payoo answers 500 for a malformed order) is NOT treated as JSON and names the HTTP status', () => {
  const result = parseCreateResponse(500, '<html><body>Invalid order information</body></html>');
  assert.ok(!result.ok);
  assert.equal(result.kind, 'bad-response');
  assert.equal(result.code, null);
  assert.match(result.message, /500/);
  assert.doesNotMatch(result.message, /<html>/, 'the raw HTML page is never echoed back');
});

test('parseCreateResponse: success JSON without a payment URL, or with a URL outside Payoo, is refused', () => {
  const noUrl = parseCreateResponse(200, JSON.stringify({ result: 'success', order: { order_no: 'X', amount: '1' } }));
  assert.ok(!noUrl.ok);
  assert.equal(noUrl.kind, 'bad-response');

  const foreign = parseCreateResponse(200, JSON.stringify({ result: 'success', order: { order_no: 'X', amount: '1', payment_url: 'https://evil.example/pay' } }));
  assert.ok(!foreign.ok);
  assert.equal(foreign.kind, 'bad-response');
  assert.match(foreign.message, /evil\.example/, 'names the foreign host so a misconfigured base URL is easy to spot');
  assert.doesNotMatch(foreign.message, /https:\/\/evil\.example\/pay/, 'but never prints the whole URL');
});

test('parseCreateResponse: non-2xx status, empty body or a non-object are all errors, never exceptions', () => {
  for (const [status, body] of [
    [502, ''],
    [200, ''],
    [200, 'null'],
    [200, '[]'],
    [200, '123'],
    [403, '{"result":"fail"}'],
  ] as const) {
    assert.equal(parseCreateResponse(status, body).ok, false, `${status} ${body}`);
  }
});

test('parseCreateResponse: a "success" body with a non-2xx HTTP status is not trusted', () => {
  assert.equal(parseCreateResponse(502, OK_BODY).ok, false);
});

test('payooErrorMessage: every documented code has its own sentence; unknown codes still produce one', () => {
  for (const code of [300, 301, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 598]) {
    const text = payooErrorMessage(code);
    assert.ok(text.length > 10 && !/code \d+\)$/.test(text), `${code}: ${text}`);
  }
  assert.match(payooErrorMessage(405), /shop ID/i);
  assert.match(payooErrorMessage(403), /validity/i);
  assert.match(payooErrorMessage(12345), /12345/);
  assert.match(payooErrorMessage(null), /no error code/i);
});

// ───────────────────────────── IPN: parsing ─────────────────────────────

const KEY = 'sandbox-checksum-key-123';
const RESPONSE_DATA = JSON.stringify({
  PaymentMethod: 'CC',
  PurchaseDate: '20261209101500',
  MerchantUsername: 'my_shop',
  ShopId: 12345,
  MasterShopId: 0,
  OrderNo: 'TEST_ABC_1234',
  OrderCash: 10000,
  BankName: 'VCB',
  CardNumber: '411111xxxxxx1111',
  PaymentStatus: 1,
  PYTransId: 'PY99887766',
  PaymentMethodName: 'International card',
});
const envelope = (extra: Record<string, string> = {}) => JSON.stringify({ ResponseData: RESPONSE_DATA, Signature: sha(KEY + RESPONSE_DATA), SecureHash: 'X', ...extra });

test('parseIpn: reads the {ResponseData, Signature, SecureHash} envelope, then the fields needed from ResponseData (never the card number)', () => {
  const result = parseIpn(envelope());
  assert.ok(result.ok);
  assert.equal(result.envelope.responseData, RESPONSE_DATA);
  assert.equal(result.envelope.signature, sha(KEY + RESPONSE_DATA));
  assert.equal(result.envelope.secureHash, 'X');
  assert.deepEqual(result.data, {
    orderNo: 'TEST_ABC_1234',
    amountVND: 10000,
    paymentStatus: 1,
    shopId: '12345',
    username: 'my_shop',
    payooTxnId: 'PY99887766',
    methodName: 'International card',
    purchaseDate: '20261209101500',
  });
  assert.doesNotMatch(JSON.stringify(result.data), /411111/, 'the card number never reaches the parsed data');
});

test('parseIpn: field names are case-insensitive, numbers may be strings', () => {
  const data = JSON.stringify({ orderno: 'ABC_1', ORDERCASH: '25000', paymentstatus: '2' });
  const result = parseIpn(JSON.stringify({ ResponseData: data, Signature: 'S' }));
  assert.ok(result.ok);
  assert.equal(result.data.orderNo, 'ABC_1');
  assert.equal(result.data.amountVND, 25000);
  assert.equal(result.data.paymentStatus, 2);
});

test('parseIpn: empty / not JSON / no ResponseData / ResponseData not a JSON string / no order number → a clear reason, never an exception', () => {
  const cases: [string, string][] = [
    ['', 'empty'],
    ['   ', 'empty'],
    ['not json', 'not-json'],
    ['[]', 'not-json'],
    ['{}', 'no-response-data'],
    [JSON.stringify({ ResponseData: { OrderNo: 'X' } }), 'no-response-data'],
    [JSON.stringify({ ResponseData: 'not json' }), 'bad-response-data'],
    [JSON.stringify({ ResponseData: '{"PaymentStatus":1}' }), 'no-order-no'],
    [JSON.stringify({ ResponseData: '{"OrderNo":"has space"}' }), 'no-order-no'],
    [JSON.stringify({ ResponseData: '{"OrderNo":"' + 'A'.repeat(41) + '"}' }), 'no-order-no'],
  ];
  for (const [body, reason] of cases) {
    const result = parseIpn(body);
    assert.equal(result.ok, false, body);
    if (!result.ok) assert.equal(result.reason, reason, body);
  }
});

// ───────────────────────────── IPN: signature ─────────────────────────────

const envelopeOf = (extra: Record<string, string> = {}) => {
  const result = parseIpn(envelope(extra));
  assert.ok(result.ok);
  return result.envelope;
};

test('verifyIpnSignature: the one accepted formula is SHA512(checksumKey + ResponseData + configured IP): a match is accepted', () => {
  const IP = '198.51.100.20';
  const result = verifyIpnSignature({ envelope: envelopeOf({ Signature: sha(KEY + RESPONSE_DATA + IP) }), checksumKey: KEY, payooIp: IP, observedIps: [] });
  assert.deepEqual(result, { ok: true, hint: null });
});

test('verifyIpnSignature: with no IP configured the formula is SHA512(checksumKey + ResponseData); comparison ignores letter case', () => {
  const env = envelopeOf({ Signature: sha(KEY + RESPONSE_DATA).toLowerCase() });
  assert.equal(verifyIpnSignature({ envelope: env, checksumKey: KEY, payooIp: '', observedIps: [] }).ok, true);
});

test('verifyIpnSignature: wrong key / one character changed in ResponseData / empty signature → NOT accepted', () => {
  const good = envelopeOf();
  assert.equal(verifyIpnSignature({ envelope: good, checksumKey: 'wrong-key', payooIp: '', observedIps: [] }).ok, false);

  const tampered = { ...good, responseData: RESPONSE_DATA.replace('10000', '10001') };
  assert.equal(verifyIpnSignature({ envelope: tampered, checksumKey: KEY, payooIp: '', observedIps: [] }).ok, false, 'changing the amount breaks the signature');

  assert.equal(verifyIpnSignature({ envelope: { ...good, signature: '' }, checksumKey: KEY, payooIp: '', observedIps: [] }).ok, false);
  assert.equal(verifyIpnSignature({ envelope: good, checksumKey: '', payooIp: '', observedIps: [] }).ok, false, 'no key means never accepted');
});

test('verifyIpnSignature: odd-length or non-hex signatures do not throw', () => {
  for (const signature of ['abc', 'Z'.repeat(128), 'A'.repeat(129), ' ', '\u0000']) {
    const result = verifyIpnSignature({ envelope: { ...envelopeOf(), signature }, checksumKey: KEY, payooIp: '', observedIps: [] });
    assert.equal(result.ok, false, signature);
  }
});

test('diagnostics: IP configured but the signature actually has no IP → still refused, and the hint says "without the IP"', () => {
  const result = verifyIpnSignature({ envelope: envelopeOf(), checksumKey: KEY, payooIp: '198.51.100.20', observedIps: [] });
  assert.equal(result.ok, false, 'diagnostics NEVER make an IPN acceptable');
  assert.match(result.hint ?? '', /Signature/);
  assert.match(result.hint ?? '', /without the IP/);
});

test('diagnostics: the signature actually includes the caller IP → refused, and the hint names the IP to configure', () => {
  const env = envelopeOf({ Signature: sha(KEY + RESPONSE_DATA + '203.0.113.9') });
  const result = verifyIpnSignature({ envelope: env, checksumKey: KEY, payooIp: '', observedIps: ['198.51.100.1', '203.0.113.9'] });
  assert.equal(result.ok, false);
  assert.match(result.hint ?? '', /203\.0\.113\.9/);
});

test('diagnostics: the signature is in SecureHash instead of Signature → refused, and the hint says so', () => {
  const env = envelopeOf({ Signature: 'NOT-A-HASH', SecureHash: sha(KEY + RESPONSE_DATA) });
  const result = verifyIpnSignature({ envelope: env, checksumKey: KEY, payooIp: '', observedIps: [] });
  assert.equal(result.ok, false);
  assert.match(result.hint ?? '', /SecureHash/);
});

test('diagnostics: when no variant matches, hint is null (no invented explanation)', () => {
  const env = envelopeOf({ Signature: 'A'.repeat(128), SecureHash: 'B'.repeat(128) });
  assert.deepEqual(verifyIpnSignature({ envelope: env, checksumKey: KEY, payooIp: '1.2.3.4', observedIps: ['5.6.7.8'] }), { ok: false, hint: null });
});
