import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Global, Logger, Module } from '@nestjs/common';
import { SALES_CONFIG, type SalesConfig } from '../config/sales-config';
import {
  DynamoDbCustomersRepository,
  DynamoDbOrdersRepository,
  DynamoDbProductsRepository,
} from './dynamodb-sales.repositories';
import {
  InMemoryCustomersRepository,
  InMemoryOrdersRepository,
  InMemoryProductsRepository,
  InMemorySalesDb,
} from './in-memory-sales.repositories';
import { CustomersRepository, OrdersRepository, ProductsRepository } from './sales.repositories';

type Backend = { kind: 'memory'; db: InMemorySalesDb } | { kind: 'dynamodb'; doc: DynamoDBDocumentClient; table: string };
const BACKEND = Symbol('SALES_STORE_BACKEND');

@Global()
@Module({
  providers: [
    {
      provide: BACKEND,
      inject: [SALES_CONFIG],
      useFactory: (config: SalesConfig): Backend => {
        if (config.db.driver === 'memory') {
          new Logger('SalesStore').warn('Using the in-memory sales store: data is lost on restart (local dev only)');
          return { kind: 'memory', db: new InMemorySalesDb() };
        }
        const client = new DynamoDBClient({
          region: config.db.region,
          endpoint: config.db.endpoint,
          ...(config.db.endpoint ? { credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
        });
        const doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
        return { kind: 'dynamodb', doc, table: config.db.tableName };
      },
    },
    {
      provide: CustomersRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryCustomersRepository(b.db) : new DynamoDbCustomersRepository(b.doc, b.table),
    },
    {
      provide: ProductsRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryProductsRepository(b.db) : new DynamoDbProductsRepository(b.doc, b.table),
    },
    {
      provide: OrdersRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryOrdersRepository(b.db) : new DynamoDbOrdersRepository(b.doc, b.table),
    },
  ],
  exports: [CustomersRepository, ProductsRepository, OrdersRepository],
})
export class SalesStoreModule {}
