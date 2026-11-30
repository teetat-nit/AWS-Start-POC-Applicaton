/**
 * Creates the orders table in DynamoDB Local (docker compose). In AWS the table is created by CDK
 * (with a DynamoDB stream feeding the EventBridge outbox pipe; DynamoDB Local has no pipes, so events
 * just stay in the table locally).
 * Usage: pnpm --filter orders db:init
 */
import {
  CreateTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { config } from 'dotenv';

config({ quiet: true });

const endpoint = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
const tableName = process.env.ORDERS_TABLE_NAME || 'happy-path-orders';

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(endpoint)) {
  console.error(`Refusing to run against ${endpoint}: this script is for DynamoDB Local only.`);
  process.exit(1);
}

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'ap-southeast-2',
  endpoint,
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

const gsi = (n: number) => ({
  IndexName: `gsi${n}`,
  KeySchema: [
    { AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const },
    { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const },
  ],
  Projection: { ProjectionType: 'ALL' as const },
});

async function main(): Promise<void> {
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: ['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'gsi3pk', 'gsi3sk'].map(
          (AttributeName) => ({ AttributeName, AttributeType: 'S' as const }),
        ),
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [gsi(1), gsi(2), gsi(3)],
      }),
    );
    await client.send(
      new UpdateTimeToLiveCommand({ TableName: tableName, TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } }),
    );
    console.log(`Created table ${tableName} at ${endpoint}`);
  } catch (err) {
    if (err instanceof ResourceInUseException) {
      console.log(`Table ${tableName} already exists`);
      return;
    }
    throw err;
  }
}

void main();
