import type { IpnEvent, PayooClient } from './client.js';
import type { IpnParseFailure } from './core.js';

/**
 * Next.js App Router helper for Payoo's IPN (instant payment notification). It only uses the standard `Request` / `Response`, so it works in any
 * route handler (and outside Next.js too). Use it from the Node.js runtime: `export const runtime = 'nodejs'`.
 *
 *   export const POST = createIpnHandler(payoo, { onPayment: async (event) => { ... } });
 *
 * Behavior, on purpose:
 *   - Every notification that was RECEIVED is acknowledged with `{"ReturnCode":0}`, even a forged, malformed or badly signed one: Payoo retries only
 *     when it does not get ReturnCode 0, and a bad notification is no better the tenth time.
 *   - Only when `onPayment` throws (typically a database that is briefly down) does the handler answer HTTP 500 `{"ReturnCode":-1}`, so Payoo retries.
 *   - `onPayment` is called only for a notification whose signature verified. Payoo may deliver the same notification more than once:
 *     make `onPayment` idempotent, and compare `event.amountVND` with the amount of YOUR order before marking it paid.
 */

export type IpnContext = {
  /** The caller IP as reported by the proxy (`CF-Connecting-IP`, else the first `X-Forwarded-For` entry, else `X-Real-IP`), or an empty string. */
  ip: string;
  /** The request headers. (The body has already been read.) */
  headers: Headers;
};

export type IpnRejection =
  | { status: 'invalid-signature'; orderNo: string; hint: string | null; ip: string }
  | { status: 'malformed'; reason: IpnParseFailure | 'too-large'; ip: string };

export type IpnHandlerOptions = {
  /** Called once per verified notification. Throw to ask Payoo to retry later. */
  onPayment(event: IpnEvent, context: IpnContext): void | Promise<void>;
  /** Called for a malformed or badly signed notification (log it, count it). Errors thrown here are ignored. */
  onRejected?(info: IpnRejection): void | Promise<void>;
  /** Called with the error when `onPayment` throws, before the 500 is returned. Errors thrown here are ignored. */
  onError?(error: unknown): void | Promise<void>;
  /** Largest accepted body in bytes (default 100000; a real IPN is about 1 KB). A larger body is acknowledged and reported as `too-large`. */
  maxBodyBytes?: number;
};

const DEFAULT_MAX_BODY_BYTES = 100_000;
const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

const reply = (status: number, body: { ReturnCode: number; Description?: string }): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const ack = () => reply(200, { ReturnCode: 0 });
const retryLater = () => reply(500, { ReturnCode: -1, Description: 'Temporary error, please retry' });

/** Runs a user hook and ignores anything it throws: a hook must never change what Payoo is told. */
async function safely(hook: (() => void | Promise<void>) | undefined): Promise<void> {
  try {
    await hook?.();
  } catch {
    /* ignored on purpose */
  }
}

function callerIps(headers: Headers): { ip: string; observedIps: string[] } {
  const forwarded = (headers.get('x-forwarded-for') ?? '').split(',').map((part) => part.trim());
  const candidates = [headers.get('cf-connecting-ip') ?? '', ...forwarded, headers.get('x-real-ip') ?? ''].map((value) => value.trim()).filter((value) => IP_PATTERN.test(value));
  return { ip: candidates[0] ?? '', observedIps: [...new Set(candidates)].slice(0, 8) };
}

/** Reads the body as text, giving up (null) as soon as it is larger than `maxBytes`. */
async function readBody(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

type IpnVerifier = Pick<PayooClient, 'verifyIpn'>;

/**
 * `client` may be the client itself or a function returning it. The function form is resolved on every request, never at import time, so
 * `next build` does not need the PAYOO_* variables (memoize it in your own code).
 */
export function createIpnHandler(client: IpnVerifier | (() => IpnVerifier), options: IpnHandlerOptions): (request: Request) => Promise<Response> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return async function handleIpn(request: Request): Promise<Response> {
    const { ip, observedIps } = callerIps(request.headers);

    let body: string | null;
    try {
      body = await readBody(request, maxBodyBytes);
    } catch {
      await safely(() => options.onRejected?.({ status: 'malformed', reason: 'empty', ip }));
      return ack();
    }
    if (body === null) {
      await safely(() => options.onRejected?.({ status: 'malformed', reason: 'too-large', ip }));
      return ack();
    }

    let verification: ReturnType<IpnVerifier['verifyIpn']>;
    try {
      verification = (typeof client === 'function' ? client() : client).verifyIpn(body, { observedIps });
    } catch (error) {
      // Not the sender's fault (for example the server is missing its configuration): ask Payoo to retry once it is fixed.
      await safely(() => options.onError?.(error));
      return retryLater();
    }
    if (verification.status === 'verified') {
      try {
        await options.onPayment(verification.event, { ip, headers: request.headers });
      } catch (error) {
        await safely(() => options.onError?.(error));
        return retryLater();
      }
      return ack();
    }

    await safely(() =>
      options.onRejected?.(
        verification.status === 'malformed'
          ? { status: 'malformed', reason: verification.reason, ip }
          : { status: 'invalid-signature', orderNo: verification.orderNo, hint: verification.hint, ip },
      ),
    );
    return ack();
  };
}
