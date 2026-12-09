import {
  PAYOO_DEFAULT_BASE_URL,
  PAYOO_ENVS,
  PAYOO_PAYMENT_GROUPS,
  buildOrderXml,
  parseCreateResponse,
  parseIpn,
  payooChecksum,
  validateBaseUrl,
  validityTime,
  verifyIpnSignature,
  type IpnData,
  type IpnParseFailure,
  type OrderXmlInput,
  type PayooEnv,
} from './core.js';

/**
 * Payoo Payment Gateway v2 client. Server-side only: it holds the checksum key.
 *
 * Rules kept here:
 *   - The checksum key never leaves this module: not in the request body, not in a result, not in an error. Text coming back from Payoo is masked
 *     in case Payoo echoes it.
 *   - Redirects are never followed (`redirect: 'error'`): a signed order body must not be forwarded to another host.
 *   - Every request has a timeout. Network errors are reported with a generic sentence, never with the underlying error text.
 *   - The payment URL Payoo returns must be https on a Payoo domain before it is handed to anyone.
 */

export class PayooConfigError extends Error {
  override name = 'PayooConfigError';
}

export type PayooConfig = {
  /** `'sandbox'` (default) or `'production'`. */
  env?: PayooEnv;
  /** Merchant username given by Payoo (the `username` of the order XML). */
  username: string;
  shopId: string | number;
  shopTitle: string;
  /** The shop domain registered with Payoo, for example `https://shop.example.com`. */
  shopDomain: string;
  /** The checksum key Payoo gave you. Keep it on the server. */
  checksumKey: string;
  /** Override the API root. Must be https on a Payoo domain. Default: the sandbox or production root of `env`. */
  baseUrl?: string;
  /** Payoo's server IP, appended to the signed string when verifying an IPN (see "Verification status" in the README). Default: empty. */
  payooIp?: string;
  /** Limit the payment methods on the Payoo page: one of `PAYOO_PAYMENT_GROUPS`, comma-separated or as an array. Default: all methods enabled for the shop. */
  paymentGroup?: string | readonly string[];
  /** How long a payment link stays valid, in minutes (10 to 1440). Default 30. */
  validityMinutes?: number;
  /** Percent-encode the URLs and description in the order XML, as the documentation asks. Default true. */
  encodeUrls?: boolean;
  /** Request timeout in milliseconds. Default 20000. */
  timeoutMs?: number;
  /** Custom `fetch` (tests, proxies, instrumentation). Default: the global `fetch`. */
  fetch?: typeof fetch;
};

export type PaymentLinkInput = {
  /** Your order number: 1-32 characters, letters, digits or underscore. Payoo refuses duplicates. */
  orderNo: string;
  /** Whole VND, at least 1. */
  amountVND: number;
  /** Shown to the customer. Sent as plain ASCII (diacritics are stripped). */
  description: string;
  /** Where Payoo sends the customer back after paying. Do not use this page as proof of payment: rely on the IPN. */
  backUrl: string;
  /** Your IPN endpoint: Payoo calls it with the payment result. */
  notifyUrl: string;
  customer?: OrderXmlInput['customer'];
  /** The current time, for deterministic tests. */
  now?: Date;
};

export type PaymentLinkFailKind = 'invalid-input' | 'network' | 'rejected' | 'bad-response';

export type PaymentLinkResult =
  | { ok: true; orderNo: string; amountVND: number | null; expiresAtText: string | null; paymentUrl: string }
  | { ok: false; kind: PaymentLinkFailKind; code: number | null; message: string };

export type IpnOutcome = 'success' | 'pending' | 'failed';

/** A payment notification whose signature has been verified. Card numbers and bank names are never included. */
export type IpnEvent = IpnData & { outcome: IpnOutcome };

export type IpnVerification =
  | { status: 'verified'; event: IpnEvent }
  /** The body parsed but the signature did not match. The event is deliberately not exposed: an unverified event must not be usable by accident. */
  | { status: 'invalid-signature'; orderNo: string; hint: string | null }
  | { status: 'malformed'; reason: IpnParseFailure };

export interface PayooClient {
  readonly env: PayooEnv;
  /** Creates a payment link. Never throws: check `ok`. */
  createPaymentLink(order: PaymentLinkInput): Promise<PaymentLinkResult>;
  /**
   * Reads and verifies an IPN body. `observedIps` (for example the caller's `X-Forwarded-For`) is used only to build the diagnostic hint:
   * it can never make a bad signature pass.
   */
  verifyIpn(rawBody: string, context?: { observedIps?: readonly string[] }): IpnVerification;
}

const REQUIRED_FIELDS = ['username', 'shopId', 'shopTitle', 'shopDomain', 'checksumKey'] as const;
const DEFAULT_VALIDITY_MINUTES = 30;
const DEFAULT_TIMEOUT_MS = 20_000;
/** A Payoo reply is a few hundred bytes; its HTML error pages can be longer and do not need reading in full. */
const MAX_RESPONSE_CHARS = 20_000;
const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

function normalizePaymentGroup(value: string | readonly string[] | undefined): string {
  if (value === undefined) return '';
  const raw = typeof value === 'string' ? value.split(',') : value;
  const codes: string[] = [];
  for (const item of raw) {
    const code = String(item).trim().toLowerCase();
    if (!code) continue;
    if (!(PAYOO_PAYMENT_GROUPS as readonly string[]).includes(code)) {
      throw new PayooConfigError(`paymentGroup contains an unknown code: ${code.slice(0, 40)} (allowed: ${PAYOO_PAYMENT_GROUPS.join(', ')})`);
    }
    if (!codes.includes(code)) codes.push(code);
  }
  return codes.join(',');
}

export function createPayooClient(config: PayooConfig): PayooClient {
  const env = config.env ?? 'sandbox';
  if (!PAYOO_ENVS.includes(env)) throw new PayooConfigError('env must be "sandbox" or "production"');

  const values: Record<(typeof REQUIRED_FIELDS)[number], string> = {
    username: String(config.username ?? '').trim(),
    shopId: String(config.shopId ?? '').trim(),
    shopTitle: String(config.shopTitle ?? '').trim(),
    shopDomain: String(config.shopDomain ?? '').trim(),
    checksumKey: String(config.checksumKey ?? '').trim(),
  };
  const missing = REQUIRED_FIELDS.filter((name) => !values[name]);
  if (missing.length) throw new PayooConfigError(`Missing or empty Payoo config: ${missing.join(', ')}`);

  const baseUrl = config.baseUrl === undefined ? PAYOO_DEFAULT_BASE_URL[env] : validateBaseUrl(config.baseUrl);
  if (!baseUrl) throw new PayooConfigError('baseUrl must be an https URL on a Payoo domain (payoo.vn, payoo.com.vn or payoo.ai)');

  const validityMinutes = config.validityMinutes ?? DEFAULT_VALIDITY_MINUTES;
  if (!Number.isInteger(validityMinutes) || validityMinutes < 10 || validityMinutes > 1440) {
    throw new PayooConfigError('validityMinutes must be a whole number between 10 and 1440');
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new PayooConfigError('timeoutMs must be a positive whole number');
  const payooIp = (config.payooIp ?? '').trim();
  if (payooIp && !IP_PATTERN.test(payooIp)) throw new PayooConfigError('payooIp must look like an IPv4 or IPv6 address');
  if (config.encodeUrls !== undefined && typeof config.encodeUrls !== 'boolean') throw new PayooConfigError('encodeUrls must be true or false');
  const encodeUrls = config.encodeUrls ?? true;
  const paymentGroup = normalizePaymentGroup(config.paymentGroup);

  const { username, shopId, shopTitle, shopDomain, checksumKey } = values;
  const redact = (text: string): string => text.split(checksumKey).join('••••');
  const fail = (kind: PaymentLinkFailKind, message: string, code: number | null = null): PaymentLinkResult => ({ ok: false, kind, code, message });

  async function createPaymentLink(order: PaymentLinkInput): Promise<PaymentLinkResult> {
    let orderXml: string;
    try {
      orderXml = buildOrderXml({
        username,
        shopId,
        shopTitle,
        shopDomain,
        backUrl: order.backUrl,
        orderNo: order.orderNo,
        amountVND: order.amountVND,
        description: order.description,
        notifyUrl: order.notifyUrl,
        validityTime: validityTime(order.now ?? new Date(), validityMinutes),
        customer: order.customer,
        encodeUrls,
      });
    } catch (error) {
      // The message is written by buildOrderXml itself (it never contains outside data).
      return fail('invalid-input', error instanceof Error ? error.message : 'Invalid order data');
    }

    const payload: Record<string, string> = { data: orderXml, checksum: payooChecksum(checksumKey, orderXml), refer: shopDomain };
    if (paymentGroup) payload.payment_group = paymentGroup;

    let status: number;
    let text: string;
    try {
      const response = await (config.fetch ?? globalThis.fetch)(`${baseUrl}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return fail('network', `Could not reach Payoo (${timedOut ? 'timed out' : 'connection error'}): try again in a few minutes`);
    }

    const parsed = parseCreateResponse(status, text);
    if (!parsed.ok) return fail(parsed.kind, redact(parsed.message), parsed.code);

    // Only use the link if Payoo answers for the order number we sent (compared case-insensitively, and only when Payoo returned one).
    if (parsed.orderNo && parsed.orderNo.toLowerCase() !== order.orderNo.toLowerCase()) {
      return fail('bad-response', 'Payoo answered for a different order number than the one sent: not using this link');
    }
    return { ok: true, orderNo: order.orderNo, amountVND: parsed.amountVND, expiresAtText: parsed.expiresAtText, paymentUrl: parsed.paymentUrl };
  }

  function verifyIpn(rawBody: string, context: { observedIps?: readonly string[] } = {}): IpnVerification {
    const parsed = parseIpn(rawBody);
    if (!parsed.ok) return { status: 'malformed', reason: parsed.reason };

    // Observed IPs arrive from request headers controlled by the caller: keep only IP-shaped strings, and few of them.
    const observedIps = [...new Set((context.observedIps ?? []).map((ip) => ip.trim()).filter((ip) => IP_PATTERN.test(ip)))].slice(0, 8);
    const result = verifyIpnSignature({ envelope: parsed.envelope, checksumKey, payooIp, observedIps });
    if (!result.ok) return { status: 'invalid-signature', orderNo: parsed.data.orderNo, hint: result.hint };

    const outcome: IpnOutcome = parsed.data.paymentStatus === 1 ? 'success' : parsed.data.paymentStatus === 2 ? 'pending' : 'failed';
    return { status: 'verified', event: { ...parsed.data, outcome } };
  }

  return { env, createPaymentLink, verifyIpn };
}

/**
 * Reads the configuration from environment variables:
 * `PAYOO_ENV`, `PAYOO_USERNAME`, `PAYOO_SHOP_ID`, `PAYOO_SHOP_TITLE`, `PAYOO_SHOP_DOMAIN`, `PAYOO_CHECKSUM_KEY` (required, except `PAYOO_ENV`),
 * and optionally `PAYOO_IP`, `PAYOO_PAYMENT_GROUP`, `PAYOO_VALIDITY_MINUTES`, `PAYOO_BASE_URL`.
 * A missing variable is reported by NAME (never by value).
 */
export function payooConfigFromEnv(source: Record<string, string | undefined> = process.env): PayooConfig {
  const read = (name: string): string => (source[name] ?? '').trim();

  const required = {
    username: 'PAYOO_USERNAME',
    shopId: 'PAYOO_SHOP_ID',
    shopTitle: 'PAYOO_SHOP_TITLE',
    shopDomain: 'PAYOO_SHOP_DOMAIN',
    checksumKey: 'PAYOO_CHECKSUM_KEY',
  } as const;
  const missing = Object.values(required).filter((name) => !read(name));
  if (missing.length) throw new PayooConfigError(`Missing Payoo environment variables: ${missing.join(', ')}`);

  const config: PayooConfig = {
    username: read(required.username),
    shopId: read(required.shopId),
    shopTitle: read(required.shopTitle),
    shopDomain: read(required.shopDomain),
    checksumKey: read(required.checksumKey),
  };
  if (read('PAYOO_ENV')) config.env = read('PAYOO_ENV') as PayooEnv;
  if (read('PAYOO_BASE_URL')) config.baseUrl = read('PAYOO_BASE_URL');
  if (read('PAYOO_IP')) config.payooIp = read('PAYOO_IP');
  if (read('PAYOO_PAYMENT_GROUP')) config.paymentGroup = read('PAYOO_PAYMENT_GROUP');
  if (read('PAYOO_VALIDITY_MINUTES')) {
    const minutes = Number(read('PAYOO_VALIDITY_MINUTES'));
    if (!Number.isInteger(minutes)) throw new PayooConfigError('PAYOO_VALIDITY_MINUTES must be a whole number');
    config.validityMinutes = minutes;
  }
  return config;
}
