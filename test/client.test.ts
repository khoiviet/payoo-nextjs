// The client: config validation, createPaymentLink (with an injected fetch: no real network), verifyIpn.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPayooClient, payooConfigFromEnv, PayooConfigError, type PayooConfig } from '../dist/client.js';

const sha = (text: string) => createHash('sha512').update(text, 'utf8').digest('hex').toUpperCase();

const CONFIG: PayooConfig = {
  env: 'sandbox',
  username: 'my_shop',
  shopId: '12345',
  shopTitle: 'My Shop',
  shopDomain: 'https://shop.example.com',
  checksumKey: 'super-secret-checksum-key',
};

const ORDER = {
  orderNo: 'ORDER_1001',
  amountVND: 150000,
  description: 'Thanh toán đơn ORDER_1001',
  backUrl: 'https://shop.example.com/checkout/return?order=ORDER_1001',
  notifyUrl: 'https://shop.example.com/api/payoo/ipn',
  now: new Date('2026-12-09T03:00:00Z'),
};

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch: impl as typeof fetch };
}

const okResponse = (orderNo = 'ORDER_1001') =>
  new Response(
    JSON.stringify({
      result: 'success',
      order: { order_no: orderNo, amount: '150000', expiry_date: '09/12/2026 10:30:00', payment_url: 'https://newsandbox.payoo.ai/v2/paynow/detail?_token=abc' },
    }),
    { status: 200 },
  );

// ───────────────────────────── config ─────────────────────────────

test('createPayooClient: a complete config works and defaults to the sandbox', () => {
  const { env: _omit, ...withoutEnv } = CONFIG;
  assert.equal(createPayooClient(withoutEnv).env, 'sandbox');
  assert.equal(createPayooClient({ ...CONFIG, env: 'production' }).env, 'production');
});

test('createPayooClient: a missing required field names the FIELD, never the value', () => {
  for (const field of ['username', 'shopId', 'shopTitle', 'shopDomain', 'checksumKey'] as const) {
    assert.throws(
      () => createPayooClient({ ...CONFIG, [field]: '  ' }),
      (error: unknown) => error instanceof PayooConfigError && error.message.includes(field) && !error.message.includes(CONFIG.checksumKey),
      field,
    );
  }
});

test('createPayooClient: rejects an unknown env, a base URL outside Payoo, a bad validity, a bad payment group, a bad timeout, a bad IP', () => {
  assert.throws(() => createPayooClient({ ...CONFIG, env: 'live' as never }), PayooConfigError);
  assert.throws(() => createPayooClient({ ...CONFIG, baseUrl: 'https://evil.example/v2' }), /baseUrl/);
  assert.throws(() => createPayooClient({ ...CONFIG, baseUrl: 'http://payoo.vn/v2' }), /baseUrl/);
  assert.throws(() => createPayooClient({ ...CONFIG, validityMinutes: 5 }), /validityMinutes/);
  assert.throws(() => createPayooClient({ ...CONFIG, validityMinutes: 1441 }), /validityMinutes/);
  assert.throws(() => createPayooClient({ ...CONFIG, validityMinutes: 30.5 }), /validityMinutes/);
  assert.throws(() => createPayooClient({ ...CONFIG, paymentGroup: 'cc,bitcoin' }), /bitcoin/);
  assert.throws(() => createPayooClient({ ...CONFIG, timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => createPayooClient({ ...CONFIG, payooIp: 'not an ip!' }), /payooIp/);
});

test('payooConfigFromEnv: reads PAYOO_* variables; a missing one is reported by NAME', () => {
  const config = payooConfigFromEnv({
    PAYOO_ENV: 'production',
    PAYOO_USERNAME: 'my_shop',
    PAYOO_SHOP_ID: '12345',
    PAYOO_SHOP_TITLE: 'My Shop',
    PAYOO_SHOP_DOMAIN: 'https://shop.example.com',
    PAYOO_CHECKSUM_KEY: 'k',
    PAYOO_IP: '198.51.100.20',
    PAYOO_PAYMENT_GROUP: 'cc,qrcode',
    PAYOO_VALIDITY_MINUTES: '60',
  });
  assert.deepEqual(config, {
    env: 'production',
    username: 'my_shop',
    shopId: '12345',
    shopTitle: 'My Shop',
    shopDomain: 'https://shop.example.com',
    checksumKey: 'k',
    payooIp: '198.51.100.20',
    paymentGroup: 'cc,qrcode',
    validityMinutes: 60,
  });

  assert.throws(
    () => payooConfigFromEnv({ PAYOO_USERNAME: 'u' }),
    (error: unknown) =>
      error instanceof PayooConfigError &&
      ['PAYOO_SHOP_ID', 'PAYOO_SHOP_TITLE', 'PAYOO_SHOP_DOMAIN', 'PAYOO_CHECKSUM_KEY'].every((name) => (error as Error).message.includes(name)),
  );
  assert.throws(() => payooConfigFromEnv({ ...envOf(CONFIG), PAYOO_VALIDITY_MINUTES: 'abc' }), /PAYOO_VALIDITY_MINUTES/);
});

function envOf(config: PayooConfig): Record<string, string> {
  return {
    PAYOO_USERNAME: config.username,
    PAYOO_SHOP_ID: String(config.shopId),
    PAYOO_SHOP_TITLE: config.shopTitle,
    PAYOO_SHOP_DOMAIN: config.shopDomain,
    PAYOO_CHECKSUM_KEY: config.checksumKey,
  };
}

// ───────────────────────────── createPaymentLink ─────────────────────────────

test('createPaymentLink: POSTs {data, checksum, refer} as JSON to {sandbox}/checkout and returns the payment URL', async () => {
  const { calls, fetch } = fakeFetch(() => okResponse());
  const client = createPayooClient({ ...CONFIG, fetch });
  const result = await client.createPaymentLink(ORDER);

  assert.deepEqual(result, {
    ok: true,
    orderNo: 'ORDER_1001',
    amountVND: 150000,
    expiresAtText: '09/12/2026 10:30:00',
    paymentUrl: 'https://newsandbox.payoo.ai/v2/paynow/detail?_token=abc',
  });

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.ok(call);
  assert.equal(call.url, 'https://newsandbox.payoo.ai/v2/checkout');
  assert.equal(call.init.method, 'POST');
  assert.match(String((call.init.headers as Record<string, string>)['Content-Type']), /^application\/json/);

  const body = JSON.parse(String(call.init.body)) as Record<string, string>;
  assert.deepEqual(Object.keys(body).sort(), ['checksum', 'data', 'refer']);
  assert.equal(body.checksum, sha(CONFIG.checksumKey + body.data), 'the checksum is computed over EXACTLY the string that is sent');
  assert.equal(body.refer, 'https://shop.example.com');
  assert.match(body.data ?? '', /^<shops><shop><username>my_shop<\/username>/);
  assert.match(body.data ?? '', /<order_no>ORDER_1001<\/order_no><order_cash_amount>150000<\/order_cash_amount>/);
  assert.match(body.data ?? '', /<order_description>Thanh%20toan%20don%20ORDER_1001<\/order_description>/, 'ASCII description, percent-encoded');
  assert.match(body.data ?? '', /<validity_time>20261209103000<\/validity_time>/, 'now + 30 default minutes, Vietnam time');
  assert.doesNotMatch(String(call.init.body), new RegExp(CONFIG.checksumKey), 'the checksum key is never in the request');
});

test('createPaymentLink: production uses https://payoo.vn/v2; baseUrl overrides (trailing slash tolerated)', async () => {
  const prod = fakeFetch(() => okResponse());
  await createPayooClient({ ...CONFIG, env: 'production', fetch: prod.fetch }).createPaymentLink(ORDER);
  assert.equal(prod.calls[0]?.url, 'https://payoo.vn/v2/checkout');

  const custom = fakeFetch(() => okResponse());
  await createPayooClient({ ...CONFIG, baseUrl: 'https://newsandbox.payoo.com.vn/v2/', fetch: custom.fetch }).createPaymentLink(ORDER);
  assert.equal(custom.calls[0]?.url, 'https://newsandbox.payoo.com.vn/v2/checkout');
});

test('createPaymentLink: payment_group is sent only when configured, normalized and de-duplicated; validityMinutes and encodeUrls are honored', async () => {
  const plain = fakeFetch(() => okResponse());
  await createPayooClient({ ...CONFIG, fetch: plain.fetch }).createPaymentLink(ORDER);
  assert.equal('payment_group' in JSON.parse(String(plain.calls[0]?.init.body)), false);

  const grouped = fakeFetch(() => okResponse());
  await createPayooClient({ ...CONFIG, paymentGroup: ['CC', 'qrcode', 'cc'], validityMinutes: 60, encodeUrls: false, fetch: grouped.fetch }).createPaymentLink(ORDER);
  const body = JSON.parse(String(grouped.calls[0]?.init.body)) as Record<string, string>;
  assert.equal(body.payment_group, 'cc,qrcode');
  assert.match(body.data ?? '', /<validity_time>20261209110000<\/validity_time>/);
  assert.match(body.data ?? '', /<notify_url>https:\/\/shop\.example\.com\/api\/payoo\/ipn<\/notify_url>/, 'URLs left as they are when encodeUrls is false');
});

test('createPaymentLink: does not follow redirects and has a timeout signal', async () => {
  const { calls, fetch } = fakeFetch(() => okResponse());
  await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.equal(calls[0]?.init.redirect, 'error', 'a signed order body must never be forwarded to another host');
  assert.ok(calls[0]?.init.signal instanceof AbortSignal);
});

test('createPaymentLink: bad input is refused locally (invalid-input) and Payoo is not called', async () => {
  const { calls, fetch } = fakeFetch(() => okResponse());
  const client = createPayooClient({ ...CONFIG, fetch });
  for (const bad of [{ ...ORDER, amountVND: 0 }, { ...ORDER, orderNo: 'has space' }, { ...ORDER, amountVND: 10.5 }]) {
    const result = await client.createPaymentLink(bad);
    assert.ok(!result.ok);
    assert.equal(result.kind, 'invalid-input');
  }
  assert.equal(calls.length, 0);
});

test('createPaymentLink: Payoo rejects (result=fail) → kind "rejected" with the code and a readable sentence', async () => {
  const { fetch } = fakeFetch(() => new Response(JSON.stringify({ result: 'fail', message: 'Invalid checksum', order: null, errorcode: 401 }), { status: 200 }));
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.equal(result.kind, 'rejected');
  assert.equal(result.code, 401);
  assert.match(result.message, /checksum/i);
});

test('createPaymentLink: a network failure is reported as "network" without leaking the underlying error text', async () => {
  const { fetch } = fakeFetch(() => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:443 super-secret-checksum-key');
  });
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.equal(result.kind, 'network');
  assert.doesNotMatch(result.message, /ECONNREFUSED|10\.0\.0\.5|super-secret/);
});

test('createPaymentLink: a timeout says so', async () => {
  const { fetch } = fakeFetch(() => {
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  });
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.equal(result.kind, 'network');
  assert.match(result.message, /timed out/i);
});

test('createPaymentLink: Payoo answering with a different order number is not trusted', async () => {
  const { fetch } = fakeFetch(() => okResponse('SOMEONE_ELSE'));
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.equal(result.kind, 'bad-response');
});

test('createPaymentLink: if Payoo echoes the checksum key back in a message, it is masked', async () => {
  const { fetch } = fakeFetch(() => new Response(JSON.stringify({ result: 'fail', message: `bad key super-secret-checksum-key`, errorcode: 401 }), { status: 200 }));
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.doesNotMatch(JSON.stringify(result), /super-secret-checksum-key/);
});

test('createPaymentLink: an HTML error page from the gateway becomes a bad-response, not an exception', async () => {
  const { fetch } = fakeFetch(() => new Response('<html>Invalid order information</html>', { status: 500 }));
  const result = await createPayooClient({ ...CONFIG, fetch }).createPaymentLink(ORDER);
  assert.ok(!result.ok);
  assert.equal(result.kind, 'bad-response');
});

// ───────────────────────────── verifyIpn ─────────────────────────────

const RESPONSE_DATA = JSON.stringify({
  PaymentMethod: 'CC',
  PurchaseDate: '20261209101500',
  MerchantUsername: 'my_shop',
  ShopId: 12345,
  OrderNo: 'ORDER_1001',
  OrderCash: 150000,
  CardNumber: '411111xxxxxx1111',
  PaymentStatus: 1,
  PYTransId: 'PY99887766',
  PaymentMethodName: 'International card',
});
const ipnBody = (signature: string) => JSON.stringify({ ResponseData: RESPONSE_DATA, Signature: signature, SecureHash: 'X' });

test('verifyIpn: a correctly signed IPN is "verified" and carries a normalized event (no card data)', () => {
  const client = createPayooClient(CONFIG);
  const result = client.verifyIpn(ipnBody(sha(CONFIG.checksumKey + RESPONSE_DATA)));
  assert.equal(result.status, 'verified');
  assert.ok(result.status === 'verified');
  assert.deepEqual(result.event, {
    orderNo: 'ORDER_1001',
    amountVND: 150000,
    paymentStatus: 1,
    outcome: 'success',
    shopId: '12345',
    username: 'my_shop',
    payooTxnId: 'PY99887766',
    methodName: 'International card',
    purchaseDate: '20261209101500',
  });
  assert.doesNotMatch(JSON.stringify(result), /411111/);
});

test('verifyIpn: the configured payooIp is part of the signed string', () => {
  const client = createPayooClient({ ...CONFIG, payooIp: '198.51.100.20' });
  assert.equal(client.verifyIpn(ipnBody(sha(CONFIG.checksumKey + RESPONSE_DATA + '198.51.100.20'))).status, 'verified');
  assert.equal(client.verifyIpn(ipnBody(sha(CONFIG.checksumKey + RESPONSE_DATA))).status, 'invalid-signature');
});

test('verifyIpn: outcome maps PaymentStatus 1 → success, 2 → pending, anything else → failed', () => {
  const client = createPayooClient(CONFIG);
  const outcomeOf = (status: number | string) => {
    const data = JSON.stringify({ OrderNo: 'ORDER_1001', OrderCash: 1, PaymentStatus: status });
    const result = client.verifyIpn(JSON.stringify({ ResponseData: data, Signature: sha(CONFIG.checksumKey + data) }));
    assert.ok(result.status === 'verified');
    return result.event.outcome;
  };
  assert.equal(outcomeOf(1), 'success');
  assert.equal(outcomeOf('1'), 'success');
  assert.equal(outcomeOf(2), 'pending');
  assert.equal(outcomeOf(0), 'failed');
  assert.equal(outcomeOf(-1), 'failed');
});

test('verifyIpn: a wrong signature is "invalid-signature" with the order number only (the event is NOT exposed) and a hint when one is available', () => {
  const client = createPayooClient({ ...CONFIG, payooIp: '198.51.100.20' });
  const result = client.verifyIpn(ipnBody(sha(CONFIG.checksumKey + RESPONSE_DATA)));
  assert.ok(result.status === 'invalid-signature');
  assert.equal(result.orderNo, 'ORDER_1001');
  assert.match(result.hint ?? '', /without the IP/);
  assert.equal('event' in result, false, 'an unverified event must not be usable by accident');

  const nothing = client.verifyIpn(ipnBody('0'.repeat(128)));
  assert.ok(nothing.status === 'invalid-signature');
  assert.equal(nothing.hint, null);
});

test('verifyIpn: observed caller IPs only feed the hint — they never make a bad signature pass', () => {
  const client = createPayooClient(CONFIG);
  const signature = sha(CONFIG.checksumKey + RESPONSE_DATA + '203.0.113.9');
  const result = client.verifyIpn(ipnBody(signature), { observedIps: ['203.0.113.9'] });
  assert.ok(result.status === 'invalid-signature');
  assert.match(result.hint ?? '', /203\.0\.113\.9/);
});

test('verifyIpn: garbage is "malformed" with a reason, never an exception', () => {
  const client = createPayooClient(CONFIG);
  for (const [body, reason] of [
    ['', 'empty'],
    ['nope', 'not-json'],
    ['{}', 'no-response-data'],
  ] as const) {
    assert.deepEqual(client.verifyIpn(body), { status: 'malformed', reason }, body);
  }
});

test('verifyIpn: results never contain the checksum key', () => {
  const client = createPayooClient(CONFIG);
  for (const body of [ipnBody(sha(CONFIG.checksumKey + RESPONSE_DATA)), ipnBody('x'), 'junk']) {
    assert.doesNotMatch(JSON.stringify(client.verifyIpn(body)), /super-secret-checksum-key/);
  }
});
