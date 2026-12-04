#!/usr/bin/env node
/**
 * Test support: mint a paired client before the server starts.
 *
 * `test/e2e_test.py` drives a real server over HTTP, and since 1c00426 the
 * owner identity is only honoured for a *verified paired client* whose id
 * matches OWNER_CLIENT_ID. A shared MCP_AUTH_TOKEN plus a bare
 * `x-aily-user: owner` header is deliberately dropped (requestContext.ts sets
 * userId = null), which is correct server behaviour — the Python harness was
 * simply written before that rule existed.
 *
 * The Python test therefore needs a real paired client before booting. It must
 * not hand-craft `clients.json`: the file format carries a version and the key
 * is stored only as a SHA-256 digest, so writing it by hand would silently
 * drift from the implementation. This script instead imports the compiled
 * ClientRegistry and calls its public `create()`, exactly as
 * `test/support/clientKey.mjs` (seedPairedClient) does for the Node suite.
 *
 * Contract with the caller (stdout is a single JSON object, nothing else):
 *   { "clientId": "<uuid>", "clientKey": "<64 hex>" }
 *
 * Both values are secrets-adjacent. The Python harness prints neither.
 *
 * Usage: node test/helpers/seed-paired-client.mjs <approval-data-dir> [label]
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function main() {
  const dataDir = process.argv[2];
  const label = process.argv[3] ?? "python-e2e-owner";
  if (!dataDir) {
    console.error("usage: seed-paired-client.mjs <approval-data-dir> [label]");
    process.exit(2);
  }

  await mkdir(dataDir, { recursive: true });

  let ClientRegistry;
  try {
    ({ ClientRegistry } = await import(
      new URL("../../dist/security/clientPairing.js", import.meta.url).href
    ));
  } catch (error) {
    console.error(`cannot load dist/security/clientPairing.js: ${error.message}`);
    process.exit(3);
  }

  const registry = new ClientRegistry(dataDir);
  const { client, clientKey } = registry.create(label);

  // Single-line JSON so the Python side needs no framing logic.
  process.stdout.write(`${JSON.stringify({ clientId: client.id, clientKey })}\n`);
}

main().catch((error) => {
  console.error(`seed-paired-client failed: ${error && error.message ? error.message : error}`);
  process.exit(1);
});
