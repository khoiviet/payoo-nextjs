# payoo-nextjs

[![CI](https://github.com/khoiviet/payoo-nextjs/actions/workflows/ci.yml/badge.svg)](https://github.com/khoiviet/payoo-nextjs/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

**Payoo Payment Gateway v2 for Next.js (App Router) and Node.js.** Create a payment link, send the customer to Payoo, and receive the payment result (IPN) with the signature checked. TypeScript, zero runtime dependencies, tested.

> 🇻🇳 **Tiếng Việt:** thư viện tích hợp cổng thanh toán **Payoo** cho **Next.js**: tạo link thanh toán, nhận thông báo kết quả (IPN) và kiểm chữ ký. [Xem hướng dẫn tiếng Việt ↓](#tiếng-việt)

> **Unofficial.** This project is not affiliated with, endorsed by or supported by Payoo. "Payoo" is a trademark of its owner.

## Why

Payoo documents a REST contract but, as far as I could find, publishes no Next.js / TypeScript client. This library implements that contract:

- 🔗 `createPaymentLink()`: builds the signed order, calls `POST /checkout`, returns the Payoo payment URL.
- 📨 `createIpnHandler()`: a ready-made App Router route handler for Payoo's notification. Verifies the signature, calls **your** `onPayment` once, and answers the way Payoo expects.
- 🔐 Safe by default: checksum key never leaves the client, redirects are not followed, the returned payment URL must be on a Payoo domain, card data is dropped when an IPN is parsed.
- 🧪 Sandbox and production, `TEST_` order helpers, a smoke-test script, a full test suite.
- 📦 Zero dependencies. Uses `node:crypto` and the global `fetch`. ESM. Node 18.17+.

## Install

```bash
npm install github:khoiviet/payoo-nextjs
```

npm may print a warning that the package has a `prepare` script: it only compiles the TypeScript on install, which is expected.

(Server-side only. It holds your checksum key: never import it from a Client Component.)

## Quick start

**1. Environment** (`.env.local`; values come from Payoo when you open a merchant account):

```bash
PAYOO_ENV=sandbox                      # or production
PAYOO_USERNAME=your_merchant_username
PAYOO_SHOP_ID=12345
PAYOO_SHOP_TITLE="Your Shop"
PAYOO_SHOP_DOMAIN=https://shop.example.com   # the domain registered with Payoo
PAYOO_CHECKSUM_KEY=...                 # secret: server only
```

**2. One client for the app** (`lib/payoo.ts`). Created on first use, so `next build` does not need the variables:

```ts
import { createPayooClient, payooConfigFromEnv, type PayooClient } from 'payoo-nextjs';

let client: PayooClient | undefined;
export function getPayoo(): PayooClient {
  return (client ??= createPayooClient(payooConfigFromEnv()));
}
```

**3. Create a payment link** (`app/api/payoo/checkout/route.ts`):

```ts
import { getPayoo } from '@/lib/payoo';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  const { orderId } = await request.json();
  const order = await db.orders.find(orderId); // YOUR data: take the amount from here, never from the browser

  const link = await getPayoo().createPaymentLink({
    orderNo: order.id, // 1-32 chars: letters, digits, underscore. Payoo refuses duplicates.
    amountVND: order.totalVND,
    description: `Order ${order.id}`,
    backUrl: `https://shop.example.com/checkout/return?order=${order.id}`, // where the customer comes back to
    notifyUrl: 'https://shop.example.com/api/payoo/ipn', // where Payoo reports the result
  });

  if (!link.ok) return Response.json({ error: link.message }, { status: 502 }); // link.kind: invalid-input | network | rejected | bad-response
  return Response.json({ paymentUrl: link.paymentUrl }); // redirect the customer to this URL
}
```

**4. Receive the result** (`app/api/payoo/ipn/route.ts`):

```ts
import { createIpnHandler } from 'payoo-nextjs/next';
import { getPayoo } from '@/lib/payoo';

export const runtime = 'nodejs';

export const POST = createIpnHandler(getPayoo, {
  async onPayment(event) {
    if (event.outcome !== 'success') return;
    const order = await db.orders.find(event.orderNo);
    if (!order || order.paid) return; // Payoo can deliver the same notification twice
    if (event.amountVND !== order.totalVND) return; // never trust an amount you did not compare
    await db.orders.markPaid(order.id, event.payooTxnId);
  },
  onRejected: (info) => console.warn('[payoo-ipn] rejected', info), // bad signature or malformed body
});
```

Full runnable-shaped examples are in [`examples/`](examples).

### How it fits together

```
Browser ──POST /api/payoo/checkout──▶ your server ──createPaymentLink()──▶ Payoo
   ▲                                      │ paymentUrl
   └─────────────── redirect ◀────────────┘
Customer pays on the Payoo page
Payoo ──IPN: POST notifyUrl──▶ createIpnHandler ──verify signature──▶ your onPayment ──▶ {"ReturnCode":0}
Customer returns to backUrl  (UX only: show the order status from YOUR database)
```

## Try it in the sandbox

```bash
git clone https://github.com/khoiviet/payoo-nextjs && cd payoo-nextjs
npm install
cp .env.example .env   # fill in your sandbox values
node --env-file=.env examples/create-test-link.ts
```

It prints a payment link (or Payoo's reason for refusing). Open it, pay with a Payoo test card or wallet, and watch your IPN endpoint.
You need a public https `notifyUrl` for Payoo to reach (a tunnel such as `cloudflared` or `ngrok` works for local development).

## API

### `createPayooClient(config)`

| option | default | |
| --- | --- | --- |
| `username`, `shopId`, `shopTitle`, `shopDomain`, `checksumKey` | required | From Payoo. `shopDomain` is the domain registered with them. |
| `env` | `'sandbox'` | `'sandbox'` or `'production'`. |
| `baseUrl` | per `env` | Override the API root. Must be https on `payoo.vn`, `payoo.com.vn` or `payoo.ai`. Defaults: `https://newsandbox.payoo.ai/v2` and `https://payoo.vn/v2`. |
| `payooIp` | `''` | Payoo's server IP, appended to the signed string when verifying an IPN (see *Verification status*). |
| `paymentGroup` | all | Limit the Payoo page to some methods: `cc`, `bank-account`, `payoo-account`, `installment`, `qrcode`, `pay-later`, `pod`, `bnpl`, `qr-pay`, `qr-ewallet`, `apple-pay`, `samsung-pay`, `google-pay` (comma-separated string or array). |
| `validityMinutes` | `30` | How long the link stays valid (10 to 1440). |
| `encodeUrls` | `true` | Percent-encode the URLs and description in the order XML, as Payoo's documentation asks. |
| `timeoutMs` | `20000` | Request timeout. |
| `fetch` | global `fetch` | Inject your own (tests, proxies). |

Throws `PayooConfigError` for a bad configuration. The message names the field, never the value.

`payooConfigFromEnv(env = process.env)` builds the config from the `PAYOO_*` variables above (optional: `PAYOO_IP`, `PAYOO_PAYMENT_GROUP`, `PAYOO_VALIDITY_MINUTES`, `PAYOO_BASE_URL`) and reports missing ones by name.

### `client.createPaymentLink(order)` → `Promise<PaymentLinkResult>`

Never throws. `{ ok: true, orderNo, amountVND, expiresAtText, paymentUrl }` or `{ ok: false, kind, code, message }`:

| `kind` | meaning |
| --- | --- |
| `invalid-input` | Refused locally (bad order number, amount, ...): Payoo was not called. |
| `network` | Could not reach Payoo or timed out. Safe to retry. |
| `rejected` | Payoo answered `result: fail`. `code` is Payoo's error code, `message` explains it (for example `401` = checksum mismatch, `405` = shop information mismatch, `400` = duplicate order number). |
| `bad-response` | Payoo's answer was unusable or untrustworthy (HTML error page, payment URL outside Payoo's domains, different order number). |

### `client.verifyIpn(rawBody, { observedIps? })` → `IpnVerification`

- `{ status: 'verified', event }`: `event` has `orderNo`, `amountVND`, `paymentStatus`, `outcome` (`'success'` for 1, `'pending'` for 2, otherwise `'failed'`), `payooTxnId`, `methodName`, `purchaseDate`, `shopId`, `username`. No card number, no bank name.
- `{ status: 'invalid-signature', orderNo, hint }`: the event is deliberately not exposed. `hint` may say which signature variant would have matched, which is useful during setup.
- `{ status: 'malformed', reason }`.

### `createIpnHandler(client | () => client, options)` from `payoo-nextjs/next`

Returns `(request: Request) => Promise<Response>`. Behavior, on purpose:

- Every notification that was **received** is acknowledged with `{"ReturnCode":0}`, even a forged or badly signed one: Payoo only retries when it does not get that, and a bad notification is no better the tenth time.
- Only when your `onPayment` **throws** (a database that is briefly down) does it answer HTTP 500 `{"ReturnCode":-1}` so Payoo retries. The error text is never sent to the caller.
- `onPayment(event, { ip, headers })` runs only for a verified notification. **Make it idempotent** and compare `event.amountVND` with your order.
- `onRejected(info)` and `onError(error)` are optional hooks for logging. Errors thrown inside them are ignored.
- Bodies over `maxBodyBytes` (default 100000) are acknowledged without being parsed.

### Helpers

`makeTestOrderNo()` / `isTestOrderNo()`: `TEST_…` order numbers for sandbox checks (so your IPN handler can tell them from real orders). `validityTime()`, `parseIpn()`, `verifyIpnSignature()`, `payooErrorMessage()`, `isAllowedPayooUrl()`, `validateBaseUrl()` and the constants `PAYOO_PAYMENT_GROUPS`, `PAYOO_DEFAULT_BASE_URL` are exported for custom flows.

## Security notes

- The **checksum key is a secret**. Keep it in server-side environment variables. The client never puts it in a request, a result or an error message, and masks it if Payoo echoes it back.
- **Take the amount from your database**, never from the browser, when creating a link; **compare it again** in `onPayment`.
- **The return page (`backUrl`) is not proof of payment**: anyone can open that URL. Mark orders paid only from a verified IPN, and show the customer the status stored in your database.
- The IPN endpoint is public. Do not put it behind authentication, and make sure Cloudflare or another WAF does not challenge `POST` requests to it.
- Redirects are never followed and every request has a timeout. The payment URL returned by Payoo must be https on a Payoo domain before it reaches you.

## Verification status

Being straightforward about what has and has not been checked against Payoo itself:

| | |
| --- | --- |
| ✅ Request envelope of `POST /checkout` | Accepted by the live sandbox: with dummy credentials it answers `Invalid checksum` (error `401`), i.e. the request gets as far as Payoo's checksum check. |
| ✅ Checksum of the create-link request | `SHA512(checksumKey + orderXml)` over exactly the string sent, as the documentation describes. |
| ⚠️ A full payment, end to end | **Not yet verified with real sandbox credentials.** |
| ⚠️ IPN signature formula | Implemented as `Signature == SHA512(checksumKey + ResponseData + payooIp)`, the formula of an earlier .NET integration of this gateway. Payoo's public documentation does not spell it out, and it has **not yet been confirmed against a live IPN**. The verifier accepts only this one formula. If your first sandbox IPN comes back `invalid-signature`, read `hint`: it tells you whether the signature matches without the IP, with the IP you configured, with the caller's IP, or in the `SecureHash` field. Please open an issue with the hint (never with your key). |
| ➖ Return-URL checksum | Deliberately not implemented: rely on the IPN. |

Reports and pull requests that confirm or correct any of this are very welcome.

## Troubleshooting

- **`rejected 401` / "Invalid checksum"**: wrong checksum key, or you changed the order XML after hashing (do not post-process `data`).
- **`rejected 405`**: `username`, `shopId`, `shopTitle` or `shopDomain` do not match what Payoo registered for the shop.
- **`bad-response` with an HTML page / HTTP 500**: a malformed order. Check the order number (1-32 of `A-Za-z0-9_`) and amount (whole VND).
- **Payoo says success but you never see an IPN**: `notifyUrl` must be a public https URL reachable from Payoo; check your firewall / WAF, and ask Payoo whether they allow-list the notifying IP.
- **Sandbox host**: the documentation mentions `newsandbox.payoo.com.vn`, but it served a certificate for another hostname when measured (2026-12-09); `newsandbox.payoo.ai` worked, so that is the default. Use `baseUrl` if Payoo gives you another one.

## Development

```bash
npm install
npm test           # builds, then runs the tests with node:test (Node 22.18+ or 24 runs the TypeScript tests directly)
npm run typecheck  # src, tests and examples
```

Contributions are welcome. Keep the zero-dependency rule, and add a test with every change.

## License

[MIT](LICENSE)

---

## Tiếng Việt

**payoo-nextjs** là thư viện tích hợp cổng thanh toán **Payoo (Payment Gateway v2)** cho **Next.js** (App Router) và Node.js, viết bằng TypeScript, không phụ thuộc thư viện nào khác.

> Đây là dự án **không chính thức**, không liên kết với Payoo.

### Làm được gì

- Tạo **link thanh toán** Payoo (`createPaymentLink`) và chuyển khách sang trang Payoo.
- Nhận **thông báo kết quả thanh toán (IPN)** bằng một route handler dựng sẵn (`createIpnHandler`), có **kiểm chữ ký**, luôn trả `{"ReturnCode":0}` đúng kiểu Payoo mong đợi.
- An toàn mặc định: Checksum Key không bao giờ lộ ra ngoài, không đi theo chuyển hướng, link thanh toán trả về phải thuộc tên miền Payoo, số thẻ bị bỏ ngay khi đọc IPN.
- Có sẵn môi trường **sandbox** và **production**, có bộ test đầy đủ.

### Cài đặt

```bash
npm install github:khoiviet/payoo-nextjs
```

### Bắt đầu nhanh

1. Khai báo biến môi trường ở `.env.local` (`PAYOO_ENV`, `PAYOO_USERNAME`, `PAYOO_SHOP_ID`, `PAYOO_SHOP_TITLE`, `PAYOO_SHOP_DOMAIN`, `PAYOO_CHECKSUM_KEY`; các giá trị này do Payoo cấp khi mở tài khoản merchant).
2. Tạo `lib/payoo.ts`, route `app/api/payoo/checkout/route.ts` và `app/api/payoo/ipn/route.ts` y như mục *Quick start* phía trên (có ví dụ đầy đủ trong thư mục [`examples/`](examples)).
3. Gửi cho Payoo địa chỉ nhận thông báo (ví dụ `https://shop.example.com/api/payoo/ipn`) và tên miền shop đã đăng ký.
4. Thử ở sandbox: `node --env-file=.env examples/create-test-link.ts`, mở link in ra, thanh toán bằng thẻ / ví thử của Payoo.

### Lưu ý quan trọng

- **Checksum Key là bí mật**: chỉ để ở biến môi trường phía máy chủ, không đưa vào mã chạy trên trình duyệt.
- **Số tiền lấy từ cơ sở dữ liệu của bạn**, không lấy từ trình duyệt; trong `onPayment` hãy **so lại** `event.amountVND` với đơn hàng.
- **Trang khách quay lại (`backUrl`) không phải bằng chứng đã thanh toán**: ai cũng mở được địa chỉ đó. Chỉ đánh dấu đơn đã thanh toán khi nhận IPN hợp lệ.
- `onPayment` phải **chạy lặp lại không sao** (Payoo có thể gửi cùng một thông báo nhiều lần).
- Địa chỉ IPN phải công khai; nếu dùng Cloudflare thì không để nó thách thức (challenge) các yêu cầu `POST` tới địa chỉ này.

### Tình trạng kiểm chứng (nói thẳng)

- ✅ Phong bì yêu cầu `POST /checkout` đã được sandbox Payoo thật nhận (với dữ liệu giả, Payoo trả `Invalid checksum`, lỗi `401`, nghĩa là yêu cầu đã đi tới bước kiểm checksum của Payoo).
- ⚠️ **Chưa kiểm một lần thanh toán trọn vẹn bằng khoá sandbox thật**, và **công thức chữ ký IPN** `SHA512(ChecksumKey + ResponseData + IP của Payoo)` (lấy theo một bản tích hợp .NET cũ của cổng này; tài liệu công khai của Payoo không nói rõ) **chưa được xác nhận với IPN thật**. Nếu IPN đầu tiên báo `invalid-signature`, xem trường `hint`: nó cho biết chữ ký khớp khi bỏ IP, khi dùng IP đã khai, khi dùng IP máy gọi tới, hay nằm ở trường `SecureHash`. Bạn nào thử được xin mở issue kèm `hint` (đừng kèm khoá).

Mọi đóng góp (issue, pull request) đều được hoan nghênh. Giấy phép: [MIT](LICENSE).
