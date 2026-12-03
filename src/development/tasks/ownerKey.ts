/**
 * Non-reversible owner key for development tasks.
 *
 * The raw owner user ID is never persisted to task metadata. Instead we store
 * a full HMAC-SHA256 derived from the shared approval signing key and the
 * canonical owner ID. The digest is used only to scope task queries to the
 * owning identity; it cannot be reversed to recover the user ID.
 */

import { createHmac } from "node:crypto";
import { approvalSigningKey } from "../../security/approvalState.js";

export function developmentOwnerKey(userId: string): string {
  if (!userId) {
    throw new Error("developmentOwnerKey requires a non-empty owner ID");
  }
  return createHmac("sha256", approvalSigningKey()).update(userId, "utf8").digest("hex");
}
