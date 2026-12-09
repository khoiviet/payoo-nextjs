import { createPayooClient, payooConfigFromEnv, type PayooClient } from 'payoo-nextjs';

let client: PayooClient | undefined;

/**
 * The Payoo client, created on first use (not at import time) so `next build` works without the PAYOO_* variables.
 * Server-side only: it holds your checksum key. Never import this file from a Client Component.
 */
export function getPayoo(): PayooClient {
  return (client ??= createPayooClient(payooConfigFromEnv()));
}
