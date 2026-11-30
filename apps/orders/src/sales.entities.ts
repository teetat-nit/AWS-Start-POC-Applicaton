/** Money is always an integer amount in minor units (e.g. satang for THB), never a float. */
export type Money = number;

interface Versioned {
  /** Optimistic locking: increments on every change; updates must send the version they read. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Customer extends Versioned {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  taxId?: string;
  address?: string;
}

export interface Product extends Versioned {
  id: string;
  /** Upper-case, unique. Cannot change after creation (orders reference it). */
  sku: string;
  name: string;
  description: string;
  unitPrice: Money;
  currency: string;
  /** Inactive products stay on existing orders but cannot be added to new ones. */
  active: boolean;
}

export const ORDER_STATUSES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'FULFILLED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface OrderLine {
  productId: string;
  /** Snapshot at the time the line was priced, so later catalog changes never alter an order. */
  sku: string;
  name: string;
  quantity: number;
  unitPrice: Money;
  lineTotal: Money;
}

export interface StatusChange {
  status: OrderStatus;
  at: string;
  by: string;
  reason?: string;
}

export interface Order extends Versioned {
  id: string;
  /** Human-friendly, sequential: SO-000123. */
  orderNumber: string;
  customerId: string;
  customerName: string;
  /** User who created the order. Reps only see and edit their own orders. */
  ownerId: string;
  status: OrderStatus;
  currency: string;
  items: OrderLine[];
  subtotal: Money;
  taxRateBps: number;
  taxTotal: Money;
  total: Money;
  notes?: string;
  history: StatusChange[];
}

export type OrderEventType =
  | 'OrderCreated'
  | 'OrderUpdated'
  | 'OrderSubmitted'
  | 'OrderApproved'
  | 'OrderRejected'
  | 'OrderFulfilled'
  | 'OrderCancelled';

/**
 * Domain event, written in the SAME DynamoDB transaction as the order change (transactional outbox).
 * DynamoDB Streams + EventBridge Pipes deliver it to the event bus, so no change is ever lost or
 * published without being saved. Flat on purpose: the pipe maps these fields into the event detail.
 */
export interface OrderEvent {
  eventId: string;
  type: OrderEventType;
  occurredAt: string;
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  previousStatus: OrderStatus | 'NONE';
  customerId: string;
  ownerId: string;
  actorId: string;
  total: Money;
  currency: string;
}

export type OrderTransition = 'submit' | 'approve' | 'reject' | 'fulfill' | 'cancel';

/** The order state machine. Anything not listed is refused. */
export const TRANSITIONS: Record<OrderTransition, { from: OrderStatus[]; to: OrderStatus; event: OrderEventType }> = {
  submit: { from: ['DRAFT'], to: 'SUBMITTED', event: 'OrderSubmitted' },
  approve: { from: ['SUBMITTED'], to: 'APPROVED', event: 'OrderApproved' },
  reject: { from: ['SUBMITTED'], to: 'DRAFT', event: 'OrderRejected' },
  fulfill: { from: ['APPROVED'], to: 'FULFILLED', event: 'OrderFulfilled' },
  cancel: { from: ['DRAFT', 'SUBMITTED', 'APPROVED'], to: 'CANCELLED', event: 'OrderCancelled' },
};

export function nameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
