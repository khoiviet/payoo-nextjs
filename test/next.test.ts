// createIpnHandler: the Next.js App Router route handler for Payoo's IPN (instant payment notification).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPayooClient, type IpnEvent } from '../dist/client.js';
import { createIpnHandler } from '../dist/next.js';

const sha = (text: string) => createHash('sha512').update(text, 'utf8').digest('hex').toUpperCase();

const KEY = 'super-secret-checksum-key';
const client = createPayooClient({ username: 'my_shop', shopId: '12345', shopTitle: 'My Shop', shopDomain: 'https://shop.example.com', checksumKey: KEY });

const RESPONSE_DATA = JSON.stringify({ OrderNo: 'ORDER_1001', OrderCash: 150000, PaymentStatus: 1, PYTransId: 'PY1', CardNumber: '411111xxxxxx1111' });
const signedBody = (signature = sha(KEY + RESPONSE_DATA)) => JSON.stringify({ ResponseData: RESPONSE_DATA, Signature: signature, SecureHash: 'X' });

const post = (body: string, headers: Record<string, string> = {}) =>
  new Request('https://shop.example.com/api/payoo/ipn', { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

const ACK_OK = { ReturnCode: 0 };

test('a verified IPN calls onPayment once with the event and acknowledges with ReturnCode 0', async () => {
  const events: IpnEvent[] = [];
  const handler = createIpnHandler(client, { onPayment: (event) => void events.push(event) });
  const response = await handler(post(signedBody(), { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), ACK_OK);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.orderNo, 'ORDER_1001');
  assert.equal(events[0]?.amountVND, 150000);
  assert.equal(events[0]?.outcome, 'success');
});

test('onPayment receives the caller IP (CF-Connecting-IP first, else the first X-Forwarded-For entry) and the request headers', async () => {
  const seen: { ip: string; forwarded: string | null }[] = [];
  const handler = createIpnHandler(client, {
    onPayment: (_event, context) => {
      seen.push({ ip: context.ip, forwarded: context.headers.get('x-forwarded-for') });
    },
  });
  await handler(post(signedBody(), { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }));
  await handler(post(signedBody(), { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '10.0.0.1' }));
  await handler(post(signedBody()));
  assert.deepEqual(seen, [
    { ip: '203.0.113.9', forwarded: '203.0.113.9, 10.0.0.1' },
    { ip: '198.51.100.7', forwarded: '10.0.0.1' },
    { ip: '', forwarded: null },
  ]);
});

test('an IP header that is not IP-shaped is ignored', async () => {
  let ip = 'unset';
  const handler = createIpnHandler(client, { onPayment: (_event, context) => void (ip = context.ip) });
  await handler(post(signedBody(), { 'x-forwarded-for': '<script>alert(1)</script>' }));
  assert.equal(ip, '');
});

test('a wrong signature does NOT call onPayment, still answers ReturnCode 0 (retrying cannot fix it), and reports to onRejected', async () => {
  let paid = 0;
  const rejected: unknown[] = [];
  const handler = createIpnHandler(client, {
    onPayment: () => void paid++,
    onRejected: (info) => void rejected.push(info),
  });
  const response = await handler(post(signedBody('0'.repeat(128))));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), ACK_OK);
  assert.equal(paid, 0);
  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0], { status: 'invalid-signature', orderNo: 'ORDER_1001', hint: null, ip: '' });
});

test('malformed bodies are acknowledged too and reported as malformed', async () => {
  const rejected: { status: string; reason?: string }[] = [];
  let paid = 0;
  const handler = createIpnHandler(client, { onPayment: () => void paid++, onRejected: (info) => void rejected.push(info as never) });
  for (const body of ['', 'not json', '{}']) {
    const response = await handler(post(body));
    assert.equal(response.status, 200, body);
    assert.deepEqual(await response.json(), ACK_OK);
  }
  assert.equal(paid, 0);
  assert.deepEqual(
    rejected.map((info) => [info.status, info.reason]),
    [
      ['malformed', 'empty'],
      ['malformed', 'not-json'],
      ['malformed', 'no-response-data'],
    ],
  );
});

test('observed caller IPs feed the diagnostic hint (X-Forwarded-For, X-Real-IP, CF-Connecting-IP)', async () => {
  const rejected: { hint?: string | null }[] = [];
  const handler = createIpnHandler(client, { onPayment: () => {}, onRejected: (info) => void rejected.push(info as never) });
  await handler(post(signedBody(sha(KEY + RESPONSE_DATA + '198.51.100.7')), { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '10.0.0.1' }));
  assert.match(rejected[0]?.hint ?? '', /198\.51\.100\.7/);
});

test('when onPayment throws, the handler answers HTTP 500 {ReturnCode:-1} so Payoo retries — and never leaks the error text', async () => {
  const handler = createIpnHandler(client, {
    onPayment: () => {
      throw new Error('db password=hunter2 unreachable');
    },
  });
  const response = await handler(post(signedBody()));
  assert.equal(response.status, 500);
  const json = (await response.json()) as { ReturnCode: number; Description?: string };
  assert.equal(json.ReturnCode, -1);
  assert.doesNotMatch(JSON.stringify(json), /hunter2|db password/);
});

test('onError receives the error thrown by onPayment (a throwing onError changes nothing)', async () => {
  const errors: unknown[] = [];
  const failure = new Error('db down');
  const handler = createIpnHandler(client, {
    onPayment: () => {
      throw failure;
    },
    onError: (error) => void errors.push(error),
  });
  assert.equal((await handler(post(signedBody()))).status, 500);
  assert.deepEqual(errors, [failure]);

  const noisy = createIpnHandler(client, {
    onPayment: () => {
      throw failure;
    },
    onError: () => {
      throw new Error('logger down');
    },
  });
  assert.equal((await noisy(post(signedBody()))).status, 500);
});

test('an async onPayment is awaited before the response is produced', async () => {
  const order: string[] = [];
  const handler = createIpnHandler(client, {
    onPayment: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('saved');
    },
  });
  await handler(post(signedBody()));
  order.push('responded');
  assert.deepEqual(order, ['saved', 'responded']);
});

test('a throwing onRejected cannot change the acknowledgement', async () => {
  const handler = createIpnHandler(client, {
    onPayment: () => {},
    onRejected: () => {
      throw new Error('logger down');
    },
  });
  const response = await handler(post('garbage'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), ACK_OK);
});

test('an oversized body is acknowledged and reported as malformed (too-large) without being parsed', async () => {
  const rejected: { status: string; reason?: string }[] = [];
  let paid = 0;
  const handler = createIpnHandler(client, { onPayment: () => void paid++, onRejected: (info) => void rejected.push(info as never) });
  const response = await handler(post('x'.repeat(200_000)));
  assert.equal(response.status, 200);
  assert.equal(paid, 0);
  assert.deepEqual(rejected.map((info) => [info.status, info.reason]), [['malformed', 'too-large']]);
});

test('an IPN is acknowledged even when no onRejected is given', async () => {
  const handler = createIpnHandler(client, { onPayment: () => {} });
  const response = await handler(post('garbage'));
  assert.equal(response.status, 200);
});

test('the client may be passed lazily as a function: not called until the first request (so `next build` needs no PAYOO_* variables)', async () => {
  let resolved = 0;
  const handler = createIpnHandler(
    () => {
      resolved++;
      return client;
    },
    { onPayment: () => {} },
  );
  assert.equal(resolved, 0, 'creating the handler must not touch the client');
  assert.equal((await handler(post(signedBody()))).status, 200);
  assert.equal(resolved, 1);
});

test('a lazy client that throws (for example missing configuration) answers HTTP 500 so Payoo retries later, and reports through onError', async () => {
  const errors: unknown[] = [];
  const boom = new Error('Missing Payoo environment variables: PAYOO_CHECKSUM_KEY');
  const handler = createIpnHandler(
    () => {
      throw boom;
    },
    { onPayment: () => {}, onError: (error) => void errors.push(error) },
  );
  const response = await handler(post(signedBody()));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { ReturnCode: -1, Description: 'Temporary error, please retry' });
  assert.deepEqual(errors, [boom]);
});
