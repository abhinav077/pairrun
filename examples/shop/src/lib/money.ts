const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** 3400 → "$34.00". Prices are stored in cents so sums are exact. */
export function formatPrice(cents: number): string {
  return usd.format(cents / 100);
}
