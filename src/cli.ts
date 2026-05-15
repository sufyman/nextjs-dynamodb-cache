#!/usr/bin/env node
import { createCacheTable } from "./create-table.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const tableName = arg("--table") ?? process.env.NEXT_CACHE_DYNAMODB_TABLE;
  if (!tableName) {
    console.error("usage: nextjs-dynamodb-cache-create-table --table <name> [--region <region>]");
    process.exit(1);
  }
  const region = arg("--region");
  const result = await createCacheTable({ tableName, ...(region ? { region } : {}) });
  console.log(result.created ? `Created table ${tableName}.` : `Table ${tableName} already exists.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
