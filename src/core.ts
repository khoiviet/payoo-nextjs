import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Pure core of the Payoo Payment Gateway v2 integration: no network, no clock, no environment.
 * Server-side only (uses `node:crypto`).
 *
 * Two things are NOT yet confirmed against a real Payoo account (see "Verification status" in the README):
 *   1. The IPN signature formula. `verifyIpnSignature` ACCEPTS exactly one formula, `SHA512(checksumKey + ResponseData + payooIp)`.
 *      A few other variants are tried only to produce a diagnostic hint: they never make an IPN acceptable.
 *   2. Whether URLs in the order XML must be percent-encoded. The documentation says yes (this library's default); `encodeUrls: false` turns it off.
 */

export type PayooEnv = 'sandbox' | 'production';

export const PAYOO_ENVS: readonly PayooEnv[] = ['sandbox', 'production'];

/**
 * Default API roots. The sandbox host in the public documentation (`newsandbox.payoo.com.vn`) served a certificate for another hostname when
 * measured on 2026-12-09, while `newsandbox.payoo.ai` worked, so the latter is the default. Both are on the allow-list below, and `baseUrl` can override.
 */
export const PAYOO_DEFAULT_BASE_URL: Record<PayooEnv, string> = {
  sandbox: 'https://newsandbox.payoo.ai/v2',
  production: 'https://payoo.vn/v2',
};

/** Values of the `payment_group` parameter (which payment methods the Payoo checkout page shows). Empty = every method enabled for the shop. */
export const PAYOO_PAYMENT_GROUPS = [
  'cc',
  'bank-account',
  'payoo-account',
  'installment',
  'qrcode',
  'pay-later',
  'pod',
  'bnpl',
  'qr-pay',
  'qr-ewallet',
  'apple-pay',
  'samsung-pay',
  'google-pay',
] as const;

export type PayooPaymentGroup = (typeof PAYOO_PAYMENT_GROUPS)[number];

/** The library only talks to, and only redirects customers to, these domains (subdomains included). */
const PAYOO_HOST_SUFFIXES = ['payoo.vn', 'payoo.com.vn', 'payoo.ai'] as const;

function hostIsPayoo(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PAYOO_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * Is the payment page URL returned by Payoo safe to send a customer to: https, no user:pass, and a Payoo domain?
 * Guards against a tampered response or a mis-configured API root: a customer is never sent to a different payment page.
 */
export function isAllowedPayooUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return hostIsPayoo(url.hostname);
}

/** Normalizes an API root: https + Payoo domain, trailing slash removed. Returns `null` when invalid. */
export function validateBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  if (!hostIsPayoo(url.hostname)) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

// ───────────────────────────── hashing ─────────────────────────────

/** SHA-512 of the UTF-8 bytes, as UPPERCASE hex (the way Payoo prints signatures). */
export function sha512Hex(input: string): string {
  return createHash('sha512').update(input, 'utf8').digest('hex').toUpperCase();
}

/** The `checksum` of a create-link request: SHA512(checksumKey + orderXml), over EXACTLY the string that is sent. */
export function payooChecksum(checksumKey: string, orderXml: string): string {
  return sha512Hex(checksumKey + orderXml);
}

// ───────────────────────────── XML / URL safe strings ─────────────────────────────

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Percent-encodes the whole string (the docs' "UrlEncoded"). A space becomes `%20` (not `+`: form decoders read `+` as a space but others keep it),
 * and `!'()*` are encoded too, so the result only contains `[A-Za-z0-9%-_.~]` and never needs XML escaping.
 */
export function encodeUrlValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Strips Vietnamese diacritics, keeps printable ASCII only, collapses whitespace and caps the length: order descriptions are sent as plain ASCII. */
export function asciiText(value: string, max = 200): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ───────────────────────────── validity time ─────────────────────────────

/** `yyyyMMddHHmmss` in Vietnam time. Vietnam has had no daylight saving since 1975, so a fixed UTC+7 is exact. */
function vnWallClock(date: Date): string {
  return new Date(date.getTime() + 7 * 3_600_000).toISOString().replace(/\D/g, '').slice(0, 14);
}

/** `validity_time` of an order: now + `minutes`, in Vietnam time. Payoo requires it to be in the future. */
export function validityTime(now: Date, minutes: number): string {
  return vnWallClock(new Date(now.getTime() + minutes * 60_000));
}

// ───────────────────────────── order XML ─────────────────────────────

export type OrderXmlInput = {
  username: string;
  shopId: string;
  shopTitle: string;
  shopDomain: string;
  backUrl: string;
  orderNo: string;
  amountVND: number;
  description: string;
  notifyUrl: string;
  /** `yyyyMMddHHmmss` in Vietnam time: see `validityTime`. */
  validityTime: string;
  customer?: { name?: string; phone?: string; address?: string; email?: string };
  /** Percent-encode `shop_back_url`, `notify_url` and `order_description` (what the documentation asks for). */
  encodeUrls: boolean;
};

const ORDER_NO_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

/**
 * Builds `<shops><shop>…</shop></shops>` with the tag order of the documentation's example, on one line with no extra whitespace
 * (this exact string is what gets hashed). Bad input is refused here: Payoo answers a malformed order with an HTML error page that is much
 * harder to read than this message.
 */
export function buildOrderXml(input: OrderXmlInput): string {
  if (!ORDER_NO_PATTERN.test(input.orderNo)) throw new Error('Order number must be 1-32 characters: letters, digits or underscore');
  if (!Number.isSafeInteger(input.amountVND) || input.amountVND < 1) throw new Error('Amount must be a whole number of VND greater than 0');
  if (!/^\d{14}$/.test(input.validityTime)) throw new Error('validityTime must look like yyyyMMddHHmmss');

  const url = (value: string) => (input.encodeUrls ? encodeUrlValue(value) : xmlEscape(value));
  const customerFields = (
    [
      ['name', input.customer?.name],
      ['phone', input.customer?.phone],
      ['address', input.customer?.address],
      ['email', input.customer?.email],
    ] as const
  ).filter((entry): entry is readonly [(typeof entry)[0], string] => Boolean(entry[1]?.trim()));
  const customer = customerFields.length
    ? `<customer>${customerFields.map(([tag, value]) => `<${tag}>${xmlEscape(value.trim())}</${tag}>`).join('')}</customer>`
    : '';

  return (
    '<shops><shop>' +
    `<username>${xmlEscape(input.username)}</username>` +
    `<shop_id>${xmlEscape(input.shopId)}</shop_id>` +
    `<shop_title>${xmlEscape(input.shopTitle)}</shop_title>` +
    `<shop_domain>${xmlEscape(input.shopDomain)}</shop_domain>` +
    `<shop_back_url>${url(input.backUrl)}</shop_back_url>` +
    `<order_no>${input.orderNo}</order_no>` +
    `<order_cash_amount>${input.amountVND}</order_cash_amount>` +
    `<order_description>${url(asciiText(input.description))}</order_description>` +
    `<notify_url>${url(input.notifyUrl)}</notify_url>` +
    `<validity_time>${input.validityTime}</validity_time>` +
    customer +
    '<jsonresponse>TRUE</jsonresponse>' +
    '</shop></shops>'
  );
}

// ───────────────────────────── test order numbers ─────────────────────────────

/**
 * An order number for sandbox smoke tests that belong to no real order. The `TEST_` prefix lets an IPN handler recognize it.
 * At most 32 chars, `[A-Z0-9_]` only; the random part keeps two calls in the same second apart (Payoo refuses duplicate order numbers).
 */
export function makeTestOrderNo(now: Date = new Date(), random: () => string = () => randomBytes(4).toString('hex')): string {
  const stamp = Math.floor(now.getTime() / 1000).toString(36).toUpperCase();
  return `TEST_${stamp}_${random().toUpperCase().slice(0, 6)}`;
}

export function isTestOrderNo(orderNo: string): boolean {
  return /^TEST_/i.test(orderNo);
}

// ───────────────────────────── create-link response ─────────────────────────────

export type CreateLinkResult =
  | { ok: true; orderNo: string; amountVND: number | null; expiresAtText: string | null; paymentUrl: string }
  | { ok: false; kind: 'rejected' | 'bad-response'; code: number | null; message: string };

const ERROR_TEXT: Record<number, string> = {
  300: 'The shop account is locked',
  301: 'The shop account is temporarily locked',
  400: 'Duplicate order number: Payoo already has this order',
  401: 'Checksum mismatch: check the checksum key',
  402: 'Invalid delivery start date',
  403: 'Invalid validity time (it must be in the future)',
  404: 'Invalid number of delivery days',
  405: 'Shop information mismatch: check the username, shop ID, shop title and the domain registered with Payoo',
  406: 'The shop has not been activated by Payoo',
  407: 'This order has already been paid',
  408: 'The amount exceeds the maximum Payoo allows for this shop',
  409: 'Invalid installment period',
  410: 'The amount is below the minimum Payoo allows for this shop',
  411: 'An earlier order with the same number already exists at Payoo',
  412: 'Invalid order number',
  598: 'Payoo reported an unspecified error',
};

export function payooErrorMessage(code: number | null): string {
  if (code === null) return 'Payoo refused the request but gave no error code (reason unknown)';
  return ERROR_TEXT[code] ?? `Payoo reported an error that is not in its documentation (code ${code})`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function toInt(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isInteger(number) ? number : null;
}

/** Trims, caps and removes control characters: strings from outside end up in messages and logs. */
const clean = (value: unknown, max: number): string => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

const bad = (message: string): CreateLinkResult => ({ ok: false, kind: 'bad-response', code: null, message });

/**
 * Reads the response of `POST {baseUrl}/checkout`. Never throws. Payoo answers a malformed order with an HTML 500 page, a refusal with JSON
 * `result: fail` + `errorcode`, and only `result: success` carries `order.payment_url`.
 *
 * The response `checksum` is not verified: the documentation does not say exactly which string is hashed, and the response travels over https
 * from a Payoo domain. The payment URL, however, must be https on a Payoo domain before it is returned (`isAllowedPayooUrl`).
 */
export function parseCreateResponse(httpStatus: number, text: string): CreateLinkResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return bad(`Payoo returned an error page (HTTP ${httpStatus}) instead of JSON: usually malformed shop or order data`);
  }
  if (!isRecord(json)) return bad(`Payoo returned unreadable data (HTTP ${httpStatus})`);

  if (String(json.result ?? '').toLowerCase() !== 'success') {
    const code = toInt(json.errorcode);
    const detail = clean(json.message, 120);
    return { ok: false, kind: 'rejected', code, message: payooErrorMessage(code) + (detail ? ` (Payoo: ${detail})` : '') };
  }
  if (httpStatus < 200 || httpStatus >= 300) return bad(`Payoo answered HTTP ${httpStatus} although the body says success: not trusted`);

  const order = isRecord(json.order) ? json.order : null;
  const paymentUrl = order && typeof order.payment_url === 'string' ? order.payment_url.trim() : '';
  if (!order || !paymentUrl) return bad('Payoo reported success but returned no payment URL');
  if (!isAllowedPayooUrl(paymentUrl)) {
    let host = 'unreadable';
    try {
      host = new URL(paymentUrl).hostname;
    } catch {
      /* keep "unreadable" */
    }
    return bad(`Payoo returned a payment URL that is not https or not on a Payoo domain (${clean(host, 80)}): refusing to use it`);
  }

  const amount = Number(order.amount);
  return {
    ok: true,
    orderNo: clean(order.order_no, 64),
    amountVND: Number.isFinite(amount) ? amount : null,
    expiresAtText: clean(order.expiry_date, 40) || null,
    paymentUrl,
  };
}

// ───────────────────────────── IPN ─────────────────────────────

export type IpnEnvelope = { responseData: string; signature: string; secureHash: string };

export type IpnData = {
  orderNo: string;
  amountVND: number | null;
  /** 1 = success, 2 = pending, anything else = failed. */
  paymentStatus: number | null;
  shopId: string | null;
  username: string | null;
  payooTxnId: string | null;
  methodName: string | null;
  purchaseDate: string | null;
};

export type IpnParseFailure = 'empty' | 'not-json' | 'no-response-data' | 'bad-response-data' | 'no-order-no';

export type ParseIpnResult = { ok: true; envelope: IpnEnvelope; data: IpnData } | { ok: false; reason: IpnParseFailure };

/** Case-insensitive field lookup: PascalCase today, but be tolerant if Payoo changes the casing. */
function field(record: Record<string, unknown>, name: string): unknown {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(record)) if (key.toLowerCase() === wanted) return record[key];
  return undefined;
}

/**
 * Reads an IPN body: the envelope `{ResponseData, Signature, SecureHash}` where `ResponseData` is a JSON STRING (the signature is computed over that
 * exact string, so it must not be rebuilt from an object). Only the fields needed to reconcile an order are kept: card numbers and bank names are
 * dropped right here and never travel further.
 */
export function parseIpn(rawBody: string): ParseIpnResult {
  if (!rawBody.trim()) return { ok: false, reason: 'empty' };
  let outer: unknown;
  try {
    outer = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: 'not-json' };
  }
  if (!isRecord(outer)) return { ok: false, reason: 'not-json' };

  const responseData = field(outer, 'ResponseData');
  if (typeof responseData !== 'string' || !responseData) return { ok: false, reason: 'no-response-data' };
  let inner: unknown;
  try {
    inner = JSON.parse(responseData);
  } catch {
    return { ok: false, reason: 'bad-response-data' };
  }
  if (!isRecord(inner)) return { ok: false, reason: 'bad-response-data' };

  const orderNo = String(field(inner, 'OrderNo') ?? '');
  if (!/^[A-Za-z0-9_]{1,40}$/.test(orderNo)) return { ok: false, reason: 'no-order-no' };

  const text = (name: string, max = 60) => clean(field(inner as Record<string, unknown>, name), max) || null;
  const cash = Number(field(inner, 'OrderCash'));
  return {
    ok: true,
    envelope: {
      responseData,
      signature: String(field(outer, 'Signature') ?? ''),
      secureHash: String(field(outer, 'SecureHash') ?? ''),
    },
    data: {
      orderNo,
      amountVND: Number.isFinite(cash) ? cash : null,
      paymentStatus: toInt(field(inner, 'PaymentStatus')),
      shopId: text('ShopId', 20),
      username: text('MerchantUsername'),
      payooTxnId: text('PYTransId'),
      methodName: text('PaymentMethodName') ?? text('PaymentMethod'),
      purchaseDate: text('PurchaseDate', 20),
    },
  };
}

/** Compares two hex strings case-insensitively, in time that does not depend on where the first differing byte is. */
function sameHex(expected: string, given: string): boolean {
  const a = Buffer.from(expected.toLowerCase(), 'utf8');
  const b = Buffer.from(String(given ?? '').trim().toLowerCase(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verifies an IPN signature. The ONLY accepted formula is `Signature == SHA512(checksumKey + ResponseData + payooIp)` (`payooIp` empty = nothing appended).
 *
 * When it does not match, a few other variants (no IP, the configured IP, the IP of the calling machine, and the `SecureHash` field) are tried
 * only to explain WHY: the result stays `ok: false` and `hint` says which variant matched. Anyone forging an IPN gains nothing from a lucky guess of a
 * variant: they would still need the checksum key.
 */
export function verifyIpnSignature(args: {
  envelope: IpnEnvelope;
  checksumKey: string;
  payooIp: string;
  observedIps: readonly string[];
}): { ok: boolean; hint: string | null } {
  const { envelope, checksumKey, payooIp, observedIps } = args;
  if (!checksumKey || !envelope.responseData) return { ok: false, hint: null };

  const base = checksumKey + envelope.responseData;
  const primary = sha512Hex(base + payooIp);
  if (sameHex(primary, envelope.signature)) return { ok: true, hint: null };

  const variants: { text: string; hash: string }[] = [];
  const seen = new Set<string>();
  const add = (suffix: string, text: string) => {
    if (seen.has(suffix)) return;
    seen.add(suffix);
    variants.push({ text, hash: sha512Hex(base + suffix) });
  };
  add('', 'signed without the IP');
  if (payooIp) add(payooIp, `signed with the configured IP ${payooIp}`);
  for (const ip of observedIps) if (ip) add(ip, `signed with the IP ${ip}`);

  for (const [name, value] of [
    ['Signature', envelope.signature],
    ['SecureHash', envelope.secureHash],
  ] as const) {
    for (const variant of variants) {
      if (name === 'Signature' && variant.hash === primary) continue; // the primary formula itself, just tried and failed
      if (sameHex(variant.hash, value)) return { ok: false, hint: `${name} matches when ${variant.text}` };
    }
  }
  return { ok: false, hint: null };
}
