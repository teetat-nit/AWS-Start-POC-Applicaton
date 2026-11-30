import {
  AccessDeniedError,
  InvalidRequestError,
  InvalidStateError,
  NotFoundError,
  VersionConflictError,
  type Principal,
} from '@happy-path/platform';
import { loadSalesConfig } from '../config/sales-config';
import { CustomersService } from '../customers/customers';
import { ProductsService } from '../products/products';
import {
  InMemoryCustomersRepository,
  InMemoryOrdersRepository,
  InMemoryProductsRepository,
  InMemorySalesDb,
} from '../storage/in-memory-sales.repositories';
import { OrdersService } from './orders.service';
import { priceOrder } from './pricing';

const rep = (id: string): Principal => ({
  userId: id,
  email: `${id}@example.com`,
  name: id,
  permissions: ['sales.customers.read', 'sales.products.read', 'sales.orders.read', 'sales.orders.create', 'sales.orders.update', 'sales.orders.submit'],
});
const manager: Principal = { userId: 'manager', email: 'm@example.com', name: 'Manager', permissions: ['sales.*'] };

async function setup() {
  const config = loadSalesConfig({ DB_DRIVER: 'memory', CURRENCY: 'THB', TAX_RATE_BPS: '700' });
  const db = new InMemorySalesDb();
  const customers = new CustomersService(new InMemoryCustomersRepository(db));
  const products = new ProductsService(new InMemoryProductsRepository(db), config);
  const orders = new OrdersService(
    new InMemoryOrdersRepository(db),
    new InMemoryCustomersRepository(db),
    new InMemoryProductsRepository(db),
    config,
  );
  const acme = await customers.create({ name: 'ACME Co., Ltd.' });
  const widget = await products.create({ sku: 'wid-1', name: 'Widget', unitPrice: 12_900 }); // 129.00 THB
  const gadget = await products.create({ sku: 'gad-1', name: 'Gadget', unitPrice: 4_550 }); // 45.50 THB
  return { db, customers, products, orders, acme, widget, gadget };
}

describe('priceOrder', () => {
  it('computes line totals, subtotal and VAT in integer minor units, merging duplicate products', async () => {
    const { widget, gadget } = await setup();
    const totals = priceOrder(
      [
        { productId: widget.id, quantity: 2 },
        { productId: gadget.id, quantity: 1 },
        { productId: widget.id, quantity: 1 },
      ],
      new Map([[widget.id, widget], [gadget.id, gadget]]),
      'THB',
      700,
    );
    expect(totals.items.map((l) => [l.sku, l.quantity, l.lineTotal])).toEqual([
      ['WID-1', 3, 38_700],
      ['GAD-1', 1, 4_550],
    ]);
    expect(totals.subtotal).toBe(43_250);
    expect(totals.taxTotal).toBe(3_028); // 3027.5 rounded half-up
    expect(totals.total).toBe(46_278);
  });

  it('refuses unknown or inactive products', async () => {
    const { widget } = await setup();
    expect(() => priceOrder([{ productId: 'nope', quantity: 1 }], new Map(), 'THB', 700)).toThrow(InvalidRequestError);
    const inactive = new Map([[widget.id, { ...widget, active: false }]]);
    expect(() => priceOrder([{ productId: widget.id, quantity: 1 }], inactive, 'THB', 700)).toThrow(/not available/);
  });
});

describe('OrdersService', () => {
  it('creates a draft priced from the catalog and emits OrderCreated', async () => {
    const { orders, acme, widget, db } = await setup();
    const { order, created } = await orders.create(rep('alice'), { customerId: acme.id, items: [{ productId: widget.id, quantity: 2 }] });
    expect(created).toBe(true);
    expect(order).toMatchObject({ orderNumber: 'SO-000001', status: 'DRAFT', ownerId: 'alice', customerName: 'ACME Co., Ltd.', total: 27_606 });
    expect(db.events.map((e) => e.type)).toEqual(['OrderCreated']);
  });

  it('is idempotent: the same Idempotency-Key returns the first order', async () => {
    const { orders, acme, widget, db } = await setup();
    const input = { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] };
    const first = await orders.create(rep('alice'), input, 'retry-key-123');
    const again = await orders.create(rep('alice'), input, 'retry-key-123');
    expect(again).toEqual({ order: first.order, created: false });
    expect(db.orders.size).toBe(1);
  });

  it('runs the workflow draft -> submitted -> approved -> fulfilled, with an event per step', async () => {
    const { orders, acme, widget, db } = await setup();
    const { order } = await orders.create(rep('alice'), { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] });
    const submitted = await orders.transition(rep('alice'), order.id, 'submit', order.version);
    const approved = await orders.transition(manager, order.id, 'approve', submitted.version);
    const fulfilled = await orders.transition(manager, order.id, 'fulfill', approved.version);
    expect(fulfilled.status).toBe('FULFILLED');
    expect(fulfilled.history.map((h) => h.status)).toEqual(['DRAFT', 'SUBMITTED', 'APPROVED', 'FULFILLED']);
    expect(db.events.map((e) => e.type)).toEqual(['OrderCreated', 'OrderSubmitted', 'OrderApproved', 'OrderFulfilled']);
    await expect(orders.transition(manager, order.id, 'cancel', fulfilled.version, 'late')).rejects.toBeInstanceOf(
      InvalidStateError,
    );
  });

  it('enforces separation of duties: nobody approves their own order', async () => {
    const { orders, acme, widget } = await setup();
    const { order } = await orders.create(manager, { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] });
    const submitted = await orders.transition(manager, order.id, 'submit', order.version);
    await expect(orders.transition(manager, order.id, 'approve', submitted.version)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
  });

  it('lets reps see and edit only their own orders; others get 404', async () => {
    const { orders, acme, widget, gadget } = await setup();
    const { order } = await orders.create(rep('alice'), { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] });
    await expect(orders.get(rep('bob'), order.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      orders.update(rep('bob'), order.id, { version: 1, items: [{ productId: gadget.id, quantity: 1 }] }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await orders.list(rep('bob'), {})).items).toHaveLength(0);
    expect((await orders.list(rep('alice'), {})).items).toHaveLength(1);
    // A manager (read_all) can query the approval queue across all reps.
    await orders.transition(rep('alice'), order.id, 'submit', 1);
    expect((await orders.list(manager, { status: 'SUBMITTED' })).items).toHaveLength(1);
  });

  it('only edits drafts, and rejects a stale version (optimistic locking)', async () => {
    const { orders, acme, widget, gadget } = await setup();
    const { order } = await orders.create(rep('alice'), { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] });
    const edited = await orders.update(rep('alice'), order.id, { version: 1, items: [{ productId: gadget.id, quantity: 4 }] });
    expect(edited).toMatchObject({ version: 2, subtotal: 18_200 });
    await expect(orders.update(rep('alice'), order.id, { version: 1, notes: 'stale' })).rejects.toBeInstanceOf(
      VersionConflictError,
    );
    await orders.transition(rep('alice'), order.id, 'submit', 2);
    await expect(orders.update(rep('alice'), order.id, { version: 3, notes: 'too late' })).rejects.toBeInstanceOf(
      InvalidStateError,
    );
  });

  it('requires a reason to reject or cancel, and the right permission for each action', async () => {
    const { orders, acme, widget } = await setup();
    const { order } = await orders.create(rep('alice'), { customerId: acme.id, items: [{ productId: widget.id, quantity: 1 }] });
    const submitted = await orders.transition(rep('alice'), order.id, 'submit', 1);
    await expect(orders.transition(manager, order.id, 'reject', submitted.version)).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    const rejected = await orders.transition(manager, order.id, 'reject', submitted.version, 'Wrong price list');
    expect(rejected.status).toBe('DRAFT');
    await expect(orders.transition(rep('alice'), order.id, 'cancel', rejected.version, 'no')).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
  });
});
