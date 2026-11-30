/**
 * Creates the identity table in DynamoDB Local (docker compose). In AWS the table is created by CDK.
 * Usage: pnpm --filter api db:init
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
const tableName = process.env.IDENTITY_TABLE_NAME || 'happy-path-identity';

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(endpoint)) {
  console.error(`Refusing to run against ${endpoint}: this script is for DynamoDB Local only.`);
  process.exit(1);
}

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'ap-southeast-2',
  endpoint,
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

async function main(): Promise<void> {
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: ['pk', 'sk', 'gsi1pk', 'gsi1sk'].map((AttributeName) => ({ AttributeName, AttributeType: 'S' })),
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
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
