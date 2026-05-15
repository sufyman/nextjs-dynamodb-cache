import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";

import { DynamoDBCacheHandler } from "../src/index.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

describe("DynamoDBCacheHandler", () => {
  beforeEach(() => {
    ddbMock.reset();
    DynamoDBCacheHandler.configure({ tableName: "test-cache", region: "us-east-1", log: false });
  });

  it("returns null on miss", async () => {
    ddbMock.on(GetCommand).resolves({});
    const h = new DynamoDBCacheHandler();
    expect(await h.get("foo")).toBeNull();
  });

  it("returns value on hit", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { key: "foo", value: { hello: "world" }, expiresAt: 9_999_999_999 },
    });
    const h = new DynamoDBCacheHandler();
    expect(await h.get("foo")).toEqual({ hello: "world" });
  });

  it("treats expired entries as miss", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { key: "foo", value: "x", expiresAt: 1 },
    });
    const h = new DynamoDBCacheHandler();
    expect(await h.get("foo")).toBeNull();
  });

  it("writes value and tag mappings on set", async () => {
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(BatchWriteCommand).resolves({});
    const h = new DynamoDBCacheHandler();
    await h.set("foo", { a: 1 }, { revalidate: 60, tags: ["t1", "t2"] });
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
  });

  it("revalidateTag deletes matching keys", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { key: "__tag__t1__foo", cacheKey: "foo", tag: "t1" },
        { key: "__tag__t1__bar", cacheKey: "bar", tag: "t1" },
      ],
    });
    ddbMock.on(BatchWriteCommand).resolves({});
    const h = new DynamoDBCacheHandler();
    await h.revalidateTag("t1");
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
  });
});
