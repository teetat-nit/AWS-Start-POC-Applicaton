import { InvalidRequestError } from '@happy-path/platform';
import type { Money, OrderLine, Product } from '../sales.entities';

export const MAX_LINES = 100;
export const MAX_QUANTITY = 10_000;

export interface LineRequest {
  productId: string;
  quantity: number;
}

export interface Totals {
  items: OrderLine[];
  subtotal: Money;
  taxTotal: Money;
  total: Money;
}

/**
 * Prices order lines on the server from the catalog (clients never send prices).
 * Duplicate products are merged; inactive, unknown or wrong-currency products are refused.
 */
export function priceOrder(
  requested: LineRequest[],
  products: Map<string, Product>,
  currency: string,
  taxRateBps: number,
): Totals {
  const quantities = new Map<string, number>();
  for (const line of requested) {
    quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
  }
  if (quantities.size > MAX_LINES) throw new InvalidRequestError(`An order can have at most ${MAX_LINES} lines`);

  const items: OrderLine[] = [...quantities].map(([productId, quantity]) => {
    const product = products.get(productId);
    if (!product) throw new InvalidRequestError(`Product ${productId} does not exist`);
    if (!product.active) throw new InvalidRequestError(`Product ${product.sku} is not available`);
    if (product.currency !== currency) {
      throw new InvalidRequestError(`Product ${product.sku} is priced in ${product.currency}, not ${currency}`);
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new InvalidRequestError(`Quantity for ${product.sku} must be between 1 and ${MAX_QUANTITY}`);
    }
    return {
      productId,
      sku: product.sku,
      name: product.name,
      quantity,
      unitPrice: product.unitPrice,
      lineTotal: product.unitPrice * quantity,
    };
  });

  const subtotal = items.reduce((sum, line) => sum + line.lineTotal, 0);
  // Half-up rounding to the minor unit, on the order subtotal (not per line).
  const taxTotal = Math.round((subtotal * taxRateBps) / 10_000);
  if (!Number.isSafeInteger(subtotal + taxTotal)) throw new InvalidRequestError('Order total is too large');
  return { items, subtotal, taxTotal, total: subtotal + taxTotal };
}
