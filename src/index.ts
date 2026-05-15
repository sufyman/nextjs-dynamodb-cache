import { DynamoDBClient, type DynamoDBClientConfig } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export interface DynamoDBCacheOptions {
  /** DynamoDB table name. Defaults to env `NEXT_CACHE_DYNAMODB_TABLE` or `nextjs-cache`. */
  tableName?: string;
  /** AWS region. Defaults to env `NEXT_CACHE_AWS_REGION` / `AWS_REGION` / `eu-central-1`. */
  region?: string;
  /** Optional explicit credentials. Otherwise the default AWS credential chain is used. */
  credentials?: DynamoDBClientConfig["credentials"];
  /** Name of the GSI used for tag-based revalidation. Defaults to `tag-index`. */
  tagIndexName?: string;
  /** Default TTL in seconds when the Next.js context omits `revalidate`. Defaults to 7 days. */
  defaultTtlSeconds?: number;
  /** Optional prefix added to every DynamoDB key (useful when sharing a table across apps). */
  keyPrefix?: string;
  /** Set to false to disable verbose logs. Defaults to true. */
  log?: boolean;
}

interface NextCacheContext {
  revalidate?: number | false;
  tags?: string[];
}

interface CachedItem {
  key: string;
  value: unknown;
  createdAt: number;
  expiresAt: number;
  tags?: string[];
  tag?: string;
  cacheKey?: string;
}

/**
 * Next.js CacheHandler backed by DynamoDB.
 *
 * Register it in `next.config.js`:
 *
 * ```js
 * // next.config.js
 * module.exports = {
 *   cacheHandler: require.resolve("./cache-handler.mjs"),
 *   cacheMaxMemorySize: 0,
 * };
 *
 * // cache-handler.mjs
 * import { DynamoDBCacheHandler } from "nextjs-dynamodb-cache";
 * export default DynamoDBCacheHandler;
 * ```
 */
export class DynamoDBCacheHandler {
  private readonly tableName: string;
  private readonly region: string;
  private readonly tagIndexName: string;
  private readonly defaultTtlSeconds: number;
  private readonly keyPrefix: string;
  private readonly log: boolean;
  private readonly credentials?: DynamoDBClientConfig["credentials"];
  private docClient: DynamoDBDocumentClient | null = null;

  // Next.js instantiates the handler with its own options bag; we accept and ignore it.
  // Library users configure via the static `configure()` helper or env vars.
  constructor(_nextOptions?: unknown) {
    const cfg = DynamoDBCacheHandler.globalConfig ?? {};
    this.tableName = cfg.tableName ?? process.env.NEXT_CACHE_DYNAMODB_TABLE ?? "nextjs-cache";
    this.region =
      cfg.region ??
      process.env.NEXT_CACHE_AWS_REGION ??
      process.env.AWS_REGION ??
      "eu-central-1";
    this.tagIndexName = cfg.tagIndexName ?? "tag-index";
    this.defaultTtlSeconds = cfg.defaultTtlSeconds ?? 7 * 24 * 60 * 60;
    this.keyPrefix = cfg.keyPrefix ?? "";
    this.log = cfg.log ?? true;
    this.credentials = cfg.credentials;
  }

  /**
   * Configure the handler globally before Next.js instantiates it.
   * Call this from your `cache-handler.mjs` entrypoint.
   */
  static globalConfig: DynamoDBCacheOptions | null = null;
  static configure(options: DynamoDBCacheOptions): typeof DynamoDBCacheHandler {
    DynamoDBCacheHandler.globalConfig = options;
    return DynamoDBCacheHandler;
  }

  private getClient(): DynamoDBDocumentClient {
    if (!this.docClient) {
      const config: DynamoDBClientConfig = { region: this.region };
      if (this.credentials) config.credentials = this.credentials;
      this.docClient = DynamoDBDocumentClient.from(new DynamoDBClient(config), {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
    return this.docClient;
  }

  private k(key: string): string {
    return this.keyPrefix ? `${this.keyPrefix}${key}` : key;
  }

  async get(rawKey: string): Promise<unknown | null> {
    const key = this.k(rawKey);
    try {
      const result = await this.getClient().send(
        new GetCommand({ TableName: this.tableName, Key: { key } }),
      );
      const item = result.Item as CachedItem | undefined;
      if (!item) return null;
      if (item.expiresAt && item.expiresAt < Math.floor(Date.now() / 1000)) return null;
      return item.value;
    } catch (error) {
      this.warn("get", error);
      return null;
    }
  }

  async set(rawKey: string, data: unknown, ctx?: NextCacheContext): Promise<void> {
    const key = this.k(rawKey);
    try {
      const now = Math.floor(Date.now() / 1000);
      const ttl =
        typeof ctx?.revalidate === "number" && ctx.revalidate > 0
          ? ctx.revalidate
          : this.defaultTtlSeconds;
      const expiresAt = now + ttl;
      const tags = ctx?.tags ?? [];

      const item: CachedItem = {
        key,
        value: data,
        createdAt: now,
        expiresAt,
        tags: tags.length > 0 ? tags : undefined,
        tag: tags[0],
      };

      await this.getClient().send(new PutCommand({ TableName: this.tableName, Item: item }));

      if (tags.length > 0) {
        const mappings = tags.map((t) => ({
          PutRequest: {
            Item: { key: this.k(`__tag__${t}__${rawKey}`), cacheKey: key, tag: t, expiresAt },
          },
        }));
        for (let i = 0; i < mappings.length; i += 25) {
          await this.getClient().send(
            new BatchWriteCommand({
              RequestItems: { [this.tableName]: mappings.slice(i, i + 25) },
            }),
          );
        }
      }
    } catch (error) {
      this.warn("set", error);
    }
  }

  async revalidateTag(tag: string): Promise<void> {
    try {
      const result = await this.getClient().send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: this.tagIndexName,
          KeyConditionExpression: "tag = :tag",
          ExpressionAttributeValues: { ":tag": tag },
        }),
      );

      const items = (result.Items as CachedItem[] | undefined) ?? [];
      if (items.length === 0) return;

      const keysToDelete = new Set<string>();
      for (const item of items) {
        const cacheKey = item.cacheKey ?? item.key;
        if (cacheKey && !cacheKey.includes("__tag__")) keysToDelete.add(cacheKey);
        keysToDelete.add(item.key);
      }

      const deleteRequests = Array.from(keysToDelete).map((k) => ({
        DeleteRequest: { Key: { key: k } },
      }));
      for (let i = 0; i < deleteRequests.length; i += 25) {
        await this.getClient().send(
          new BatchWriteCommand({
            RequestItems: { [this.tableName]: deleteRequests.slice(i, i + 25) },
          }),
        );
      }

      if (this.log) {
        console.log(
          `[nextjs-dynamodb-cache] revalidated tag "${tag}" (${keysToDelete.size} keys)`,
        );
      }
    } catch (error) {
      this.warn("revalidateTag", error);
    }
  }

  /** Manual deletion of a single key. Not called by Next.js but useful for ops scripts. */
  async delete(rawKey: string): Promise<void> {
    try {
      await this.getClient().send(
        new DeleteCommand({ TableName: this.tableName, Key: { key: this.k(rawKey) } }),
      );
    } catch (error) {
      this.warn("delete", error);
    }
  }

  private warn(op: string, error: unknown): void {
    if (!this.log) return;
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[nextjs-dynamodb-cache] ${op} failed: ${msg}`);
  }
}

export default DynamoDBCacheHandler;
