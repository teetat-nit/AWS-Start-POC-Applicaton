import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Global, Logger, Module } from '@nestjs/common';
import { DynamoDbSessionsRepository, InMemorySessionsRepository, SessionsRepository } from '../auth/sessions.repository';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { AuditRepository, DynamoDbAuditRepository, InMemoryAuditRepository } from '../iam/audit.repository';
import { DynamoDbRbacRepository } from '../iam/dynamodb-rbac.repository';
import { InMemoryRbacRepository } from '../iam/in-memory-rbac.repository';
import { RbacRepository } from '../iam/rbac.repository';
import { DynamoDbUsersRepository } from '../users/dynamodb-users.repository';
import { InMemoryUsersRepository } from '../users/in-memory-users.repository';
import { UsersRepository } from '../users/users.repository';
import { InMemoryIdentityDb } from './in-memory-db';

type Backend = { kind: 'memory'; db: InMemoryIdentityDb } | { kind: 'dynamodb'; doc: DynamoDBDocumentClient; table: string };

const BACKEND = Symbol('IDENTITY_STORE_BACKEND');

/** Chooses DynamoDB (AWS, DynamoDB Local) or the in-memory store once, and builds every repository on it. */
@Global()
@Module({
  providers: [
    {
      provide: BACKEND,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Backend => {
        if (config.db.driver === 'memory') {
          new Logger('IdentityStore').warn('Using the in-memory identity store: data is lost on restart (local dev only)');
          return { kind: 'memory', db: new InMemoryIdentityDb() };
        }
        const client = new DynamoDBClient({
          region: config.db.region,
          endpoint: config.db.endpoint,
          // DynamoDB Local accepts any credentials. In AWS the ECS task role is used (default chain).
          ...(config.db.endpoint ? { credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
        });
        const doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
        return { kind: 'dynamodb', doc, table: config.db.tableName };
      },
    },
    {
      provide: UsersRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryUsersRepository(b.db) : new DynamoDbUsersRepository(b.doc, b.table),
    },
    {
      provide: RbacRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryRbacRepository(b.db) : new DynamoDbRbacRepository(b.doc, b.table),
    },
    {
      provide: SessionsRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemorySessionsRepository(b.db) : new DynamoDbSessionsRepository(b.doc, b.table),
    },
    {
      provide: AuditRepository,
      inject: [BACKEND],
      useFactory: (b: Backend) =>
        b.kind === 'memory' ? new InMemoryAuditRepository(b.db) : new DynamoDbAuditRepository(b.doc, b.table),
    },
  ],
  exports: [UsersRepository, RbacRepository, SessionsRepository, AuditRepository],
})
export class IdentityStoreModule {}
