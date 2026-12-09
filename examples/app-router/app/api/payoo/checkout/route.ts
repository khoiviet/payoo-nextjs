import { getOrder } from '../../../../lib/orders';
import { getPayoo } from '../../../../lib/payoo';

export const runtime = 'nodejs';

/** POST /api/payoo/checkout  { "orderId": "ORDER_1001" }  →  { "paymentUrl": "https://…payoo…" } */
export async function POST(request: Request): Promise<Response> {
  const { orderId } = (await request.json()) as { orderId?: string };
  const order = orderId ? await getOrder(orderId) : null;
  if (!order || order.paid) return Response.json({ error: 'Order not found or already paid' }, { status: 404 });

  const origin = process.env.APP_URL ?? 'https://shop.example.com'; // your public site URL
  const link = await getPayoo().createPaymentLink({
    orderNo: order.id, // 1-32 characters: letters, digits, underscore. Payoo refuses duplicates.
    amountVND: order.totalVND, // always from YOUR database, never from the browser
    description: `Order ${order.id}`,
    backUrl: `${origin}/checkout/return?order=${order.id}`, // the customer comes back here (UX only: do not treat it as proof of payment)
    notifyUrl: `${origin}/api/payoo/ipn`, // Payoo calls this with the result
  });

  if (!link.ok) {
    console.error('[payoo] could not create a payment link:', link.kind, link.code, link.message);
    return Response.json({ error: 'Payment is temporarily unavailable' }, { status: 502 });
  }
  return Response.json({ paymentUrl: link.paymentUrl }); // redirect the customer here
}
