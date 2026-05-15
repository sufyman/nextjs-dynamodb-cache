import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  UpdateTimeToLiveCommand,
  type DynamoDBClientConfig,
} from "@aws-sdk/client-dynamodb";

export interface CreateTableOptions {
  tableName: string;
  region?: string;
  credentials?: DynamoDBClientConfig["credentials"];
  /** GSI name for tag lookups. Defaults to `tag-index`. */
  tagIndexName?: string;
  /** Billing mode. Defaults to PAY_PER_REQUEST (recommended). */
  billingMode?: "PAY_PER_REQUEST" | "PROVISIONED";
}

/**
 * Idempotently create the DynamoDB table required by `nextjs-dynamodb-cache`.
 *
 * Schema:
 *   - Partition key: `key` (S)
 *   - GSI `tag-index`: partition key `tag` (S)
 *   - TTL attribute: `expiresAt` (unix seconds)
 */
export async function createCacheTable(options: CreateTableOptions): Promise<{ created: boolean }> {
  const region = options.region ?? process.env.AWS_REGION ?? "eu-central-1";
  const tagIndexName = options.tagIndexName ?? "tag-index";
  const billingMode = options.billingMode ?? "PAY_PER_REQUEST";

  const client = new DynamoDBClient({
    region,
    ...(options.credentials ? { credentials: options.credentials } : {}),
  });

  try {
    await client.send(
      new CreateTableCommand({
        TableName: options.tableName,
        BillingMode: billingMode,
        AttributeDefinitions: [
          { AttributeName: "key", AttributeType: "S" },
          { AttributeName: "tag", AttributeType: "S" },
        ],
        KeySchema: [{ AttributeName: "key", KeyType: "HASH" }],
        GlobalSecondaryIndexes: [
          {
            IndexName: tagIndexName,
            KeySchema: [{ AttributeName: "tag", KeyType: "HASH" }],
            Projection: { ProjectionType: "ALL" },
          },
        ],
      }),
    );
  } catch (error) {
    if (error instanceof ResourceInUseException) {
      return { created: false };
    }
    throw error;
  }

  // Wait until ACTIVE so we can enable TTL.
  for (let i = 0; i < 60; i++) {
    const status = await client
      .send(new DescribeTableCommand({ TableName: options.tableName }))
      .then((r) => r.Table?.TableStatus);
    if (status === "ACTIVE") break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  await client.send(
    new UpdateTimeToLiveCommand({
      TableName: options.tableName,
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    }),
  );

  return { created: true };
}
