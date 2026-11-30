import { Logger } from '@nestjs/common';
import { ConflictError, NotFoundError, VersionConflictError, paginateInMemory, type Page } from '@happy-path/platform';
import { nameKey, type Customer, type Order, type OrderEvent, type Product } from '../sales.entities';
import { CustomersRepository, OrdersRepository, ProductsRepository, type OrderFilter } from './sales.repositories';

/** State shared by the in-memory repositories. `events` plays the role of the outbox. */
export class InMemorySalesDb {
  readonly customers = new Map<string, Customer>();
  readonly products = new Map<string, Product>();
  readonly orders = new Map<string, Order>();
  readonly idempotency = new Map<string, string>();
  readonly events: OrderEvent[] = [];
  orderCounter = 0;
}

const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryCustomersRepository extends CustomersRepository {
  constructor(private readonly db: InMemorySalesDb) {
    super();
  }

  create(customer: Customer): Promise<void> {
    this.db.customers.set(customer.id, copy(customer));
    return Promise.resolve();
  }

  get(id: string): Promise<Customer | undefined> {
    const c = this.db.customers.get(id);
    return Promise.resolve(c ? copy(c) : undefined);
  }

  list(limit?: number, cursor?: string): Promise<Page<Customer>> {
    return Promise.resolve(
      paginateInMemory([...this.db.customers.values()], (c) => `${nameKey(c.name)}#${c.id}`, limit, cursor),
    );
  }

  update(customer: Customer, expectedVersion: number): Promise<void> {
    this.checkVersion(customer.id, expectedVersion);
    this.db.customers.set(customer.id, copy(customer));
    return Promise.resolve();
  }

  delete(id: string, expectedVersion: number): Promise<void> {
    this.checkVersion(id, expectedVersion);
    this.db.customers.delete(id);
    return Promise.resolve();
  }

  private checkVersion(id: string, expectedVersion: number): void {
    const current = this.db.customers.get(id);
    if (!current) throw new NotFoundError('Customer', id);
    if (current.version !== expectedVersion) throw new VersionConflictError('Customer', id);
  }
}

export class InMemoryProductsRepository extends ProductsRepository {
  constructor(private readonly db: InMemorySalesDb) {
    super();
  }

  create(product: Product): Promise<void> {
    if ([...this.db.products.values()].some((p) => p.sku === product.sku)) {
      return Promise.reject(new ConflictError(`SKU ${product.sku} already exists`));
    }
    this.db.products.set(product.id, copy(product));
    return Promise.resolve();
  }

  get(id: string): Promise<Product | undefined> {
    const p = this.db.products.get(id);
    return Promise.resolve(p ? copy(p) : undefined);
  }

  getMany(ids: string[]): Promise<Product[]> {
    return Promise.resolve(ids.flatMap((id) => (this.db.products.has(id) ? [copy(this.db.products.get(id)!)] : [])));
  }

  list(activeOnly: boolean, limit?: number, cursor?: string): Promise<Page<Product>> {
    const items = [...this.db.products.values()].filter((p) => !activeOnly || p.active);
    return Promise.resolve(paginateInMemory(items, (p) => p.sku, limit, cursor));
  }

  update(product: Product, expectedVersion: number): Promise<void> {
    const current = this.db.products.get(product.id);
    if (!current) return Promise.reject(new NotFoundError('Product', product.id));
    if (current.version !== expectedVersion) return Promise.reject(new VersionConflictError('Product', product.id));
    this.db.products.set(product.id, copy(product));
    return Promise.resolve();
  }
}

export class InMemoryOrdersRepository extends OrdersRepository {
  private readonly logger = new Logger('OrderEvents');

  constructor(private readonly db: InMemorySalesDb) {
    super();
  }

  nextOrderNumber(): Promise<string> {
    this.db.orderCounter += 1;
    return Promise.resolve(formatOrderNumber(this.db.orderCounter));
  }

  create(order: Order, event: OrderEvent, idempotencyKey?: string): Promise<{ order: Order; created: boolean }> {
    if (idempotencyKey) {
      const key = `${order.ownerId}#${idempotencyKey}`;
      const existingId = this.db.idempotency.get(key);
      if (existingId) return Promise.resolve({ order: copy(this.db.orders.get(existingId)!), created: false });
      this.db.idempotency.set(key, order.id);
    }
    this.db.orders.set(order.id, copy(order));
    this.publish(event);
    return Promise.resolve({ order: copy(order), created: true });
  }

  get(id: string): Promise<Order | undefined> {
    const o = this.db.orders.get(id);
    return Promise.resolve(o ? copy(o) : undefined);
  }

  update(order: Order, expectedVersion: number, event: OrderEvent): Promise<void> {
    const current = this.db.orders.get(order.id);
    if (!current) return Promise.reject(new NotFoundError('Order', order.id));
    if (current.version !== expectedVersion) return Promise.reject(new VersionConflictError('Order', order.id));
    this.db.orders.set(order.id, copy(order));
    this.publish(event);
    return Promise.resolve();
  }

  list(filter: OrderFilter, limit?: number, cursor?: string): Promise<Page<Order>> {
    const items = [...this.db.orders.values()].filter(
      (o) =>
        (!filter.status || o.status === filter.status) &&
        (!filter.customerId || o.customerId === filter.customerId) &&
        (!filter.ownerId || o.ownerId === filter.ownerId),
    );
    // Newest first: invert the sort key.
    return Promise.resolve(paginateInMemory(items, (o) => `${9e15 - Date.parse(o.createdAt)}#${o.id}`, limit, cursor));
  }

  private publish(event: OrderEvent): void {
    this.db.events.push(copy(event));
    this.logger.log({ msg: 'order event (local outbox)', type: event.type, orderId: event.orderId, status: event.status });
  }
}

export function formatOrderNumber(n: number): string {
  return `SO-${String(n).padStart(6, '0')}`;
}
