import type { Page } from '@happy-path/platform';
import type { Customer, Order, OrderEvent, OrderStatus, Product } from '../sales.entities';

/**
 * Storage ports for the sales service. Implementations: DynamoDB (AWS / DynamoDB Local) and in-memory
 * (local dev without Docker, unit tests). Updates use optimistic locking: they succeed only if the stored
 * version still equals `expectedVersion`, otherwise VersionConflictError (HTTP 409).
 */
export abstract class CustomersRepository {
  abstract create(customer: Customer): Promise<void>;
  abstract get(id: string): Promise<Customer | undefined>;
  /** Ordered by name. */
  abstract list(limit?: number, cursor?: string): Promise<Page<Customer>>;
  abstract update(customer: Customer, expectedVersion: number): Promise<void>;
  abstract delete(id: string, expectedVersion: number): Promise<void>;
}

export abstract class ProductsRepository {
  /** Throws ConflictError when the SKU is taken. */
  abstract create(product: Product): Promise<void>;
  abstract get(id: string): Promise<Product | undefined>;
  abstract getMany(ids: string[]): Promise<Product[]>;
  /** Ordered by SKU. */
  abstract list(activeOnly: boolean, limit?: number, cursor?: string): Promise<Page<Product>>;
  abstract update(product: Product, expectedVersion: number): Promise<void>;
}

export interface OrderFilter {
  status?: OrderStatus;
  customerId?: string;
  /** Set for callers who may only see their own orders. */
  ownerId?: string;
}

export abstract class OrdersRepository {
  /** Sequential, human-friendly number: SO-000001, SO-000002, ... (gaps are possible, duplicates are not). */
  abstract nextOrderNumber(): Promise<string>;
  /**
   * Saves a new order and its event atomically. With an idempotency key, a repeated request from the same
   * owner returns the order created the first time (created: false) instead of creating a duplicate.
   */
  abstract create(order: Order, event: OrderEvent, idempotencyKey?: string): Promise<{ order: Order; created: boolean }>;
  abstract get(id: string): Promise<Order | undefined>;
  /** Saves the changed order (version already incremented) and its event atomically. */
  abstract update(order: Order, expectedVersion: number, event: OrderEvent): Promise<void>;
  /** Newest first. */
  abstract list(filter: OrderFilter, limit?: number, cursor?: string): Promise<Page<Order>>;
}
