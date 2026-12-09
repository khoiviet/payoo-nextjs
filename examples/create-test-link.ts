// Sandbox smoke test: creates one payment link with your own sandbox credentials and prints it.
//
//   cp .env.example .env     # then fill in the PAYOO_* values Payoo gave you
//   npm install && node --env-file=.env examples/create-test-link.ts
//
// Open the printed link, pay with a Payoo test card or wallet, and watch your IPN endpoint receive the notification.
import { createPayooClient, makeTestOrderNo, payooConfigFromEnv } from 'payoo-nextjs';

const config = payooConfigFromEnv();
const payoo = createPayooClient(config);
const origin = config.shopDomain.replace(/\/+$/, '');

const result = await payoo.createPaymentLink({
  orderNo: makeTestOrderNo(),
  amountVND: 10_000,
  description: 'Payoo sandbox smoke test',
  backUrl: `${origin}/checkout/return`,
  notifyUrl: `${origin}/api/payoo/ipn`,
});

if (result.ok) {
  console.log(`OK (${payoo.env}): ${result.orderNo} · ${result.amountVND} VND · expires ${result.expiresAtText ?? 'n/a'}`);
  console.log(result.paymentUrl);
} else {
  console.error(`FAILED (${payoo.env}): ${result.kind}${result.code === null ? '' : ` ${result.code}`}: ${result.message}`);
  process.exitCode = 1;
}
