import { Inject, Injectable } from '@nestjs/common';
import {
  AccessDeniedError,
  InvalidRequestError,
  InvalidStateError,
  NotFoundError,
  hasPermission,
  metrics,
  type Page,
  type Permission,
  type Principal,
} from '@happy-path/platform';
import { randomUUID } from 'node:crypto';
import { SALES_CONFIG, type SalesConfig } from '../config/sales-config';
import {
  TRANSITIONS,
  type Order,
  type OrderEvent,
  type OrderEventType,
  type OrderStatus,
  type OrderTransition,
  type Product,
} from '../sales.entities';
import { CustomersRepository, OrdersRepository, ProductsRepository, type OrderFilter } from '../storage/sales.repositories';
import { priceOrder, type LineRequest } from './pricing';

export interface CreateOrderInput {
  customerId: string;
  items: LineRequest[];
  notes?: string;
}

export interface UpdateOrderInput {
  version: number;
  customerId?: string;
  items?: LineRequest[];
  notes?: string;
}

export interface ListOrdersInput {
  status?: OrderStatus;
  customerId?: string;
  mine?: boolean;
}

/** Permission needed for each state change. */
const TRANSITION_PERMISSION: Record<OrderTransition, Permission> = {
  submit: 'sales.orders.submit',
  approve: 'sales.orders.approve',
  reject: 'sales.orders.approve',
  fulfill: 'sales.orders.fulfill',
  cancel: 'sales.orders.cancel',
};

const meter = metrics.getMeter('happy-path.sales');

/**
 * Sale orders. Rules enforced here (the API only checks that a caller is signed in):
 *  - reps see and edit only their own orders; "read_all"/"update_all" lift that
 *  - only DRAFT orders can be edited; status changes follow TRANSITIONS
 *  - separation of duties: nobody approves or rejects an order they created
 *  - every change needs the version the caller read (optimistic locking, HTTP 409 on conflict)
 *  - every change emits a domain event through the transactional outbox
 */
@Injectable()
export class OrdersService {
  private readonly ordersCreated = meter.createCounter('sales.orders.created', {
    description: 'Sale orders created',
  });
  private readonly transitions = meter.createCounter('sales.orders.transitions', {
    description: 'Sale order status changes, by action',
  });
  private readonly orderValue = meter.createHistogram('sales.orders.value', {
    description: 'Order total at creation, in minor currency units',
  });

  constructor(
    private readonly orders: OrdersRepository,
    private readonly customers: CustomersRepository,
    private readonly products: ProductsRepository,
    @Inject(SALES_CONFIG) private readonly config: SalesConfig,
  ) {}

  async create(actor: Principal, input: CreateOrderInput, idempotencyKey?: string): Promise<{ order: Order; created: boolean }> {
    const customer = await this.customers.get(input.customerId);
    if (!customer) throw new InvalidRequestError(`Customer ${input.customerId} does not exist`);
    const totals = await this.price(input.items);

    const now = new Date().toISOString();
    const order: Order = {
      id: randomUUID(),
      orderNumber: await this.orders.nextOrderNumber(),
      customerId: customer.id,
      customerName: customer.name,
      ownerId: actor.userId,
      status: 'DRAFT',
      currency: this.config.currency,
      ...totals,
      taxRateBps: this.config.taxRateBps,
      notes: input.notes?.trim() || undefined,
      history: [{ status: 'DRAFT', at: now, by: actor.userId }],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const result = await this.orders.create(order, this.event('OrderCreated', order, 'NONE', actor), idempotencyKey);
    if (result.created) {
      this.ordersCreated.add(1, { currency: order.currency });
      this.orderValue.record(order.total, { currency: order.currency });
    }
    return result;
  }

  async get(actor: Principal, id: string): Promise<Order> {
    const order = await this.orders.get(id);
    // Orders the caller may not see are reported as missing, so IDs cannot be probed.
    if (!order || !this.canSee(actor, order)) throw new NotFoundError('Order', id);
    return order;
  }

  list(actor: Principal, input: ListOrdersInput, limit?: number, cursor?: string): Promise<Page<Order>> {
    const filter: OrderFilter = { status: input.status, customerId: input.customerId };
    if (input.mine || !hasPermission(actor.permissions, 'sales.orders.read_all')) {
      filter.ownerId = actor.userId;
    } else if (!filter.status && !filter.customerId) {
      throw new InvalidRequestError('Filter by status or customerId, or pass mine=true');
    }
    return this.orders.list(filter, limit, cursor);
  }

  async update(actor: Principal, id: string, input: UpdateOrderInput): Promise<Order> {
    const order = await this.get(actor, id);
    const isOwner = order.ownerId === actor.userId;
    const allowed =
      hasPermission(actor.permissions, 'sales.orders.update_all') ||
      (isOwner && hasPermission(actor.permissions, 'sales.orders.update'));
    if (!allowed) throw new AccessDeniedError('You may only edit your own draft orders');
    if (order.status !== 'DRAFT') throw new InvalidStateError(`Only DRAFT orders can be edited (this one is ${order.status})`);

    const updated: Order = { ...order, version: order.version + 1, updatedAt: new Date().toISOString() };
    if (input.customerId && input.customerId !== order.customerId) {
      const customer = await this.customers.get(input.customerId);
      if (!customer) throw new InvalidRequestError(`Customer ${input.customerId} does not exist`);
      updated.customerId = customer.id;
      updated.customerName = customer.name;
    }
    if (input.items) Object.assign(updated, await this.price(input.items));
    if (input.notes !== undefined) updated.notes = input.notes.trim() || undefined;

    await this.orders.update(updated, input.version, this.event('OrderUpdated', updated, order.status, actor));
    return updated;
  }

  async transition(
    actor: Principal,
    id: string,
    action: OrderTransition,
    version: number,
    reason?: string,
  ): Promise<Order> {
    const permission = TRANSITION_PERMISSION[action];
    const order = await this.orders.get(id);
    // Someone allowed to act on orders may see them; otherwise the usual visibility rules apply.
    if (!order || !(this.canSee(actor, order) || hasPermission(actor.permissions, permission))) {
      throw new NotFoundError('Order', id);
    }
    if (!hasPermission(actor.permissions, permission)) throw new AccessDeniedError(`Missing permission: ${permission}`);

    const isOwner = order.ownerId === actor.userId;
    if (action === 'submit' && !isOwner && !hasPermission(actor.permissions, 'sales.orders.update_all')) {
      throw new AccessDeniedError('Only the creator can submit this order');
    }
    if ((action === 'approve' || action === 'reject') && isOwner) {
      throw new AccessDeniedError('Separation of duties: you cannot approve or reject your own order');
    }

    const rule = TRANSITIONS[action];
    if (!rule.from.includes(order.status)) {
      throw new InvalidStateError(`Cannot ${action} an order that is ${order.status}`);
    }
    if (action === 'submit' && order.items.length === 0) throw new InvalidStateError('Add at least one line before submitting');
    if ((action === 'reject' || action === 'cancel') && !reason?.trim()) {
      throw new InvalidRequestError(`A reason is required to ${action} an order`);
    }

    const now = new Date().toISOString();
    const updated: Order = {
      ...order,
      status: rule.to,
      version: order.version + 1,
      updatedAt: now,
      history: [...order.history, { status: rule.to, at: now, by: actor.userId, ...(reason?.trim() ? { reason: reason.trim() } : {}) }],
    };
    await this.orders.update(updated, version, this.event(rule.event, updated, order.status, actor));
    this.transitions.add(1, { action });
    return updated;
  }

  private canSee(actor: Principal, order: Order): boolean {
    return (
      hasPermission(actor.permissions, 'sales.orders.read_all') ||
      (order.ownerId === actor.userId && hasPermission(actor.permissions, 'sales.orders.read'))
    );
  }

  private async price(items: LineRequest[]) {
    const products = await this.products.getMany(items.map((i) => i.productId));
    const byId = new Map<string, Product>(products.map((p) => [p.id, p]));
    return priceOrder(items, byId, this.config.currency, this.config.taxRateBps);
  }

  private event(type: OrderEventType, order: Order, previousStatus: OrderEvent['previousStatus'], actor: Principal): OrderEvent {
    return {
      eventId: randomUUID(),
      type,
      occurredAt: order.updatedAt,
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      previousStatus,
      customerId: order.customerId,
      ownerId: order.ownerId,
      actorId: actor.userId,
      total: order.total,
      currency: order.currency,
    };
  }
}
