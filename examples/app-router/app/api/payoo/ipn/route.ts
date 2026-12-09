import { createIpnHandler } from 'payoo-nextjs/next';
import { getOrder, markPaid } from '../../../../lib/orders';
import { getPayoo } from '../../../../lib/payoo';

export const runtime = 'nodejs';

// Payoo calls this URL (your `notifyUrl`) with the payment result. Give Payoo the full address, for example https://shop.example.com/api/payoo/ipn
export const POST = createIpnHandler(getPayoo, {
  async onPayment(event) {
    if (event.outcome !== 'success') return; // pending / failed: nothing to mark (record it if you like)

    const order = await getOrder(event.orderNo);
    if (!order) return; // unknown order number: acknowledged and ignored
    if (order.paid) return; // Payoo may deliver the same notification more than once
    if (event.amountVND !== order.totalVND) {
      console.error(`[payoo-ipn] amount mismatch for ${order.id}: expected ${order.totalVND}, got ${event.amountVND}`);
      return; // never mark an order paid for an amount you did not compare
    }
    await markPaid(order.id, event.payooTxnId);
  },
  onRejected: (info) => console.warn('[payoo-ipn] rejected notification:', info),
  onError: (error) => console.error('[payoo-ipn] handler failed, Payoo will retry:', error),
});
