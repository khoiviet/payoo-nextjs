// Stand-in for YOUR data layer (Prisma, Drizzle, SQL...). Replace the bodies.

export type Order = { id: string; totalVND: number; paid: boolean };

export async function getOrder(id: string): Promise<Order | null> {
  return { id, totalVND: 150_000, paid: false };
}

export async function markPaid(id: string, payooTxnId: string | null): Promise<void> {
  console.log(`order ${id} paid (Payoo transaction ${payooTxnId ?? 'unknown'})`);
}
