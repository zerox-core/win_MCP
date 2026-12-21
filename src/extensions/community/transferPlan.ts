import { z } from "zod";
import { defineExtension } from "../contract.js";
import { toolJson } from "../../tools/results.js";
import {
  BINARY_ARTIFACT_CHUNK_BYTES as chunkBytes,
  BINARY_ARTIFACT_UPLOAD_MAX_BYTES as maxBytes,
  BINARY_ARTIFACT_UPLOAD_RATE_PER_MIN as uploadsPerMinute,
  BINARY_ARTIFACT_UPLOAD_TTL_MS as sessionMs,
} from "../../config.js";

const size = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const transferPlan = defineExtension({
  id: "transfer-plan",
  owner: "@AresMyL",
  version: "0.1.0",
  description: "Check media upload limits before starting a transfer.",
  tools: [{
    name: "ext_transfer_plan_check",
    description: "Compare file size in bytes with configured upload limits. Counts data chunks only. Does not reserve quota or access files.",
    access: "owner",
    readOnly: true,
    inputSchema: { bytes: size },
    handler: args => {
      const bytes = size.parse(args.bytes);
      return toolJson({
        ok: true, withinSizeLimit: bytes <= maxBytes, maxBytes, chunkBytes,
        chunks: Math.ceil(bytes / chunkBytes), sessionMs, uploadsPerMinute,
      });
    },
  }],
});
