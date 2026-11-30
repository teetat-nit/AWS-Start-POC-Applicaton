import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { ConflictError, NotFoundError, VersionConflictError, type Page } from '@happy-path/platform';
import {
  batchGetAll,
  cancellationCodes,
  failedAt,
  isConditionalFailure,
  queryPage,
  stripKeys,
  type Item,
} from '@happy-path/platform/dynamodb';
import { nameKey, type Customer, type Order, type OrderEvent, type Product } from '../sales.entities';
import { formatOrderNumber } from './in-memory-sales.repositories';
import { CustomersRepository, OrdersRepository, ProductsRepository, type OrderFilter } from './sales.repositories';

/**
 * Orders table (pk / sk), see docs/architecture.md "Data model":
 *   CUSTOMER#<id>   / CUSTOMER     gsi1: CUSTOMERS / <name>#<id>
 *   PRODUCT#<id>    / PRODUCT      gsi1: PRODUCTS / <sku>
 *   SKU#<sku>       / SKU          { productId }  unique SKUs
 *   ORDER#<id>      / ORDER        gsi1: STATUS#<status>, gsi2: CUSTOMER#<id>, gsi3: OWNER#<userId>  (sk: <createdAt>#<id>)
 *   COUNTER#ORDER   / COUNTER      sequential order numbers
 *   IDEMPOTENCY#<owner>#<key> / IDEMPOTENCY  { orderId }, expires after 24 h
 *   EVENT#<id>      / EVENT        outbox: picked up by DynamoDB Streams -> EventBridge Pipes, expires after 24 h
 * Additional GSI attributes (gsi2pk/gsi2sk/gsi3pk/gsi3sk) are stripped like the primary keys.
 */
const EXTRA_KEYS = ['gsi2pk', 'gsi2sk', 'gsi3pk', 'gsi3sk'] as const;
const DAY_SECONDS = 24 * 3600;

const strip = (item: Item): Item => {
  const copy = stripKeys(item);
  for (const key of EXTRA_KEYS) delete copy[key];
  return copy;
};

const versionCondition = {
  ConditionExpression: 'attribute_exists(pk) AND #v = :expected',
  names: { '#v': 'version' },
};

export class DynamoDbCustomersRepository extends CustomersRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {
    super();
  }

  async create(customer: Customer): Promise<void> {
    await this.db.send(
      new PutCommand({ TableName: this.table, Item: customerItem(customer), ConditionExpression: 'attribute_not_exists(pk)' }),
    );
  }

  async get(id: string): Promise<Customer | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: customerKey(id) }));
    return Item ? (strip(Item) as unknown as Customer) : undefined;
  }

  async list(limit?: number, cursor?: string): Promise<Page<Customer>> {
    const page = await queryPage(
      this.db,
      { TableName: this.table, IndexName: 'gsi1', KeyConditionExpression: 'gsi1pk = :p', ExpressionAttributeValues: { ':p': 'CUSTOMERS' } },
      limit,
      cursor,
    );
    return { items: page.items.map((i) => strip(i) as unknown as Customer), nextCursor: page.nextCursor };
  }

  async update(customer: Customer, expectedVersion: number): Promise<void> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: customerItem(customer),
          ConditionExpression: versionCondition.ConditionExpression,
          ExpressionAttributeNames: versionCondition.names,
          ExpressionAttributeValues: { ':expected': expectedVersion },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw await this.conflictOrMissing(customer.id);
      throw err;
    }
  }

  async delete(id: string, expectedVersion: number): Promise<void> {
    try {
      await this.db.send(
        new DeleteCommand({
          TableName: this.table,
          Key: customerKey(id),
          ConditionExpression: versionCondition.ConditionExpression,
          ExpressionAttributeNames: versionCondition.names,
          ExpressionAttributeValues: { ':expected': expectedVersion },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw await this.conflictOrMissing(id);
      throw err;
    }
  }

  private async conflictOrMissing(id: string): Promise<Error> {
    return (await this.get(id)) ? new VersionConflictError('Customer', id) : new NotFoundError('Customer', id);
  }
}

export class DynamoDbProductsRepository extends ProductsRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {
    super();
  }

  async create(product: Product): Promise<void> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: this.table, Item: productItem(product), ConditionExpression: 'attribute_not_exists(pk)' } },
            {
              Put: {
                TableName: this.table,
                Item: { pk: `SKU#${product.sku}`, sk: 'SKU', productId: product.id },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new ConflictError(`SKU ${product.sku} already exists`);
      throw err;
    }
  }

  async get(id: string): Promise<Product | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: productKey(id) }));
    return Item ? (strip(Item) as unknown as Product) : undefined;
  }

  async getMany(ids: string[]): Promise<Product[]> {
    const items = await batchGetAll(this.db, this.table, [...new Set(ids)].map(productKey));
    return items.map((i) => strip(i) as unknown as Product);
  }

  async list(activeOnly: boolean, limit?: number, cursor?: string): Promise<Page<Product>> {
    const page = await queryPage(
      this.db,
      {
        TableName: this.table,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ...(activeOnly ? { FilterExpression: 'active = :t' } : {}),
        ExpressionAttributeValues: { ':p': 'PRODUCTS', ...(activeOnly ? { ':t': true } : {}) },
      },
      limit,
      cursor,
    );
    return { items: page.items.map((i) => strip(i) as unknown as Product), nextCursor: page.nextCursor };
  }

  async update(product: Product, expectedVersion: number): Promise<void> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: productItem(product),
          ConditionExpression: versionCondition.ConditionExpression,
          ExpressionAttributeNames: versionCondition.names,
          ExpressionAttributeValues: { ':expected': expectedVersion },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) {
        throw (await this.get(product.id))
          ? new VersionConflictError('Product', product.id)
          : new NotFoundError('Product', product.id);
      }
      throw err;
    }
  }
}

export class DynamoDbOrdersRepository extends OrdersRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {
    super();
  }

  async nextOrderNumber(): Promise<string> {
    const { Attributes } = await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: 'COUNTER#ORDER', sk: 'COUNTER' },
        UpdateExpression: 'ADD #v :one',
        ExpressionAttributeNames: { '#v': 'value' },
        ExpressionAttributeValues: { ':one': 1 },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return formatOrderNumber(Number(Attributes?.value));
  }

  async create(order: Order, event: OrderEvent, idempotencyKey?: string): Promise<{ order: Order; created: boolean }> {
    const idemKey = idempotencyKey ? { pk: `IDEMPOTENCY#${order.ownerId}#${idempotencyKey}`, sk: 'IDEMPOTENCY' } : undefined;
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: this.table, Item: orderItem(order), ConditionExpression: 'attribute_not_exists(pk)' } },
            { Put: { TableName: this.table, Item: eventItem(event) } },
            ...(idemKey
              ? [
                  {
                    Put: {
                      TableName: this.table,
                      Item: { ...idemKey, orderId: order.id, ttl: epoch() + DAY_SECONDS },
                      ConditionExpression: 'attribute_not_exists(pk)',
                    },
                  },
                ]
              : []),
          ],
        }),
      );
      return { order, created: true };
    } catch (err) {
      if (idemKey && failedAt(cancellationCodes(err), 2)) {
        const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: idemKey, ConsistentRead: true }));
        const existing = Item ? await this.get(Item.orderId as string) : undefined;
        if (existing) return { order: existing, created: false };
      }
      throw err;
    }
  }

  async get(id: string): Promise<Order | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.table, Key: orderKey(id) }));
    return Item ? (strip(Item) as unknown as Order) : undefined;
  }

  async update(order: Order, expectedVersion: number, event: OrderEvent): Promise<void> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: orderItem(order),
                ConditionExpression: versionCondition.ConditionExpression,
                ExpressionAttributeNames: versionCondition.names,
                ExpressionAttributeValues: { ':expected': expectedVersion },
              },
            },
            { Put: { TableName: this.table, Item: eventItem(event) } },
          ],
        }),
      );
    } catch (err) {
      if (failedAt(cancellationCodes(err), 0)) {
        throw (await this.get(order.id)) ? new VersionConflictError('Order', order.id) : new NotFoundError('Order', order.id);
      }
      throw err;
    }
  }

  async list(filter: OrderFilter, limit?: number, cursor?: string): Promise<Page<Order>> {
    // Pick the most selective index; any remaining criteria become filters.
    const [index, pkName, pkValue] = filter.ownerId
      ? (['gsi3', 'gsi3pk', `OWNER#${filter.ownerId}`] as const)
      : filter.customerId
        ? (['gsi2', 'gsi2pk', `CUSTOMER#${filter.customerId}`] as const)
        : (['gsi1', 'gsi1pk', `STATUS#${filter.status}`] as const);

    const filters: string[] = [];
    const values: Record<string, unknown> = { ':pk': pkValue };
    const names: Record<string, string> = {};
    if (filter.status && index !== 'gsi1') {
      filters.push('#s = :s');
      values[':s'] = filter.status;
      names['#s'] = 'status';
    }
    if (filter.customerId && index === 'gsi3') {
      filters.push('customerId = :c');
      values[':c'] = filter.customerId;
    }

    const page = await queryPage(
      this.db,
      {
        TableName: this.table,
        IndexName: index,
        KeyConditionExpression: `${pkName} = :pk`,
        ExpressionAttributeValues: values,
        ...(filters.length > 0 ? { FilterExpression: filters.join(' AND ') } : {}),
        ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
        ScanIndexForward: false,
      },
      limit,
      cursor,
    );
    return { items: page.items.map((i) => strip(i) as unknown as Order), nextCursor: page.nextCursor };
  }
}

const customerKey = (id: string) => ({ pk: `CUSTOMER#${id}`, sk: 'CUSTOMER' });
const productKey = (id: string) => ({ pk: `PRODUCT#${id}`, sk: 'PRODUCT' });
const orderKey = (id: string) => ({ pk: `ORDER#${id}`, sk: 'ORDER' });
const epoch = () => Math.floor(Date.now() / 1000);

function customerItem(c: Customer): Item {
  return { ...customerKey(c.id), entity: 'CUSTOMER', gsi1pk: 'CUSTOMERS', gsi1sk: `${nameKey(c.name)}#${c.id}`, ...c };
}

function productItem(p: Product): Item {
  return { ...productKey(p.id), entity: 'PRODUCT', gsi1pk: 'PRODUCTS', gsi1sk: p.sku, ...p };
}

function orderItem(o: Order): Item {
  const sort = `${o.createdAt}#${o.id}`;
  return {
    ...orderKey(o.id),
    entity: 'ORDER',
    gsi1pk: `STATUS#${o.status}`,
    gsi1sk: sort,
    gsi2pk: `CUSTOMER#${o.customerId}`,
    gsi2sk: sort,
    gsi3pk: `OWNER#${o.ownerId}`,
    gsi3sk: sort,
    ...o,
  };
}

/** Outbox item. The EventBridge pipe filters on entity = EVENT and maps these attributes to the event. */
function eventItem(e: OrderEvent): Item {
  return { pk: `EVENT#${e.eventId}`, sk: 'EVENT', entity: 'EVENT', ttl: epoch() + DAY_SECONDS, ...e };
}
