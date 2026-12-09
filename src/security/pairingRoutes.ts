/**
 * Pairing and client-management HTTP routes.
 *
 *   POST /pair               redeem a one-time code, mint a client key
 *   GET  /pair/status        whether an unexpired code is outstanding
 *   GET  /clients            list paired clients (bound owner)
 *   POST /clients/revoke     revoke one client by id or label (bound owner)
 *   POST /clients/local-revoke  revoke from the loopback control panel
 *
 * The /pair endpoints are unauthenticated by design: the code *is* the
 * credential being exchanged, and requiring an existing credential would
 * defeat the point. The /clients endpoints are authenticated, because listing
 * or revoking clients is an administrative action.
 *
 * `local-revoke` exists because the panel is a separate process on the same
 * machine: it has no owner key and should not need one just to let the operator
 * drop a device they own. It is gated on two things instead — the request must
 * arrive on loopback from loopback, and it must carry the shared local admin
 * secret that the panel reads from the same protected data directory. A remote
 * client reaching this server through the public tunnel cannot satisfy either.
 */

import type { Express, Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { logger } from "../security/logger.js";
import type { ClientRegistry, PairingCodeRegistry } from "../security/clientPairing.js";
import { extractToken, isBoundOwnerToken } from "../security/auth.js";
import { isOwnerClientId, OWNER_CLIENT_IDS, OWNER_USER_ID } from "../config.js";
import { isAuthenticated } from "../auth/pinAuth.js";
import { assertLoopbackRequest, authorizeLocalAdmin } from "./localAdmin.js";

export interface PairingRoutesOptions {
  app: Express;
  registry: PairingCodeRegistry;
  clients: ClientRegistry;
  /** Absolute public base URL used to print a copyable pairing hint. */
  publicBaseUrl: () => string;
  /**
   * Shared secret that lets the loopback control panel manage clients without
   * an owner key. Absent in embeddings that have no local panel.
   */
  localAdminSecret?: string;
}

const MAX_BODY_BYTES = 512;

function bodyOf(req: Request): Record<string, unknown> {
  const raw = req.body;
  if (!raw || typeof raw !== "object") return {};
  return raw as Record<string, unknown>;
}

export function registerPairingRoutes(options: PairingRoutesOptions): void {
  const { app, registry, clients, publicBaseUrl, localAdminSecret } = options;

  const requireAdmin = (req: Request, res: Response): boolean => {
    const token = extractToken(req.headers.authorization);
    if (isBoundOwnerToken(token) && isAuthenticated(OWNER_USER_ID)) return true;
    logger.warn("client_admin_unauthenticated", { ip: req.ip });
    res.status(token ? 403 : 401).json({ ok: false, error: "authenticated bound owner required" });
    return false;
  };

  /**
   * Loopback + shared-secret administration, for the local control panel.
   *
   * This is intentionally a separate gate from `requireAdmin`: the panel holds
   * no client key, and requiring an owner key here would push the operator back
   * into an AI client to do a purely local housekeeping task.
   */
  const requireLocalAdmin = (req: Request, res: Response): boolean => {
    if (!localAdminSecret) {
      res.status(503).json({ ok: false, error: "local administration is not configured" });
      return false;
    }
    const outcome = authorizeLocalAdmin(req, localAdminSecret);
    if (!outcome.ok) {
      res.status(outcome.status).json({ ok: false, error: outcome.error });
      return false;
    }
    return true;
  };

  app.post("/pair", (req: Request, res: Response) => {
    const body = bodyOf(req);
    const code = body.code;
    if (typeof code !== "string" || code.length === 0 || code.length > MAX_BODY_BYTES) {
      res.status(400).json({ ok: false, error: "code is required" });
      return;
    }
    const rawLabel = body.label;
    const label = typeof rawLabel === "string" ? rawLabel : undefined;

    const outcome = registry.redeem(code);
    if (!outcome.ok) {
      // One generic message: distinguishing "expired" from "wrong" would let a
      // caller confirm a partial guess.
      logger.warn("client_pairing_failed", { reason: outcome.reason });
      const status = outcome.reason === "locked_out" ? 429 : 401;
      res.status(status).json({
        ok: false,
        error: "pairing code is not valid",
        hint: "restart the server to print a fresh pairing code",
      });
      return;
    }

    // Each redemption mints a distinct client, so revoking one leaves the
    // others working.
    const created = clients.create(label);
    logger.info("client_paired", { clientId: created.client.id, label: created.client.label });
    res.json({
      ok: true,
      clientKey: created.clientKey,
      client: created.client,
      tokenType: "Bearer",
      usage: "Authorization: Bearer <clientKey>",
      mcpEndpoint: `${publicBaseUrl()}/mcp`,
      note: "Store this key in the client. It does not change across restarts.",
    });
  });

  app.get("/pair/status", (_req: Request, res: Response) => {
    const status = registry.status();
    res.json({
      ok: true,
      pairingPending: status.pending,
      expiresAt: status.expiresAt ?? null,
      lockedOut: status.lockedOut,
      pairedClients: clients.count(),
    });
  });

  app.get("/clients", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({ ok: true, clients: clients.list() });
  });

  app.post("/clients/revoke", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const body = bodyOf(req);
    if (body.all === true) {
      const removed = clients.revokeAll();
      logger.info("client_revoked_all", { removed });
      res.json({ ok: true, revokedAll: true, removed });
      return;
    }
    const identifier = body.id ?? body.label;
    if (typeof identifier !== "string" || identifier.trim().length === 0) {
      res.status(400).json({ ok: false, error: "id or label is required" });
      return;
    }
    const revoked = clients.revoke(identifier);
    if (!revoked) {
      res.status(404).json({ ok: false, error: "client not found" });
      return;
    }
    logger.info("client_revoked", { clientId: revoked.id, label: revoked.label });
    res.json({ ok: true, revoked });
  });

  /**
   * Revoke from the local control panel.
   *
   * Same effect as `/clients/revoke`, different gate: loopback peer, loopback
   * Host, and the shared local admin secret. A request tunnelled in from the
   * internet arrives from the local connector address but carries a public Host
   * header, and cannot present the secret — so this cannot be driven remotely.
   */
  app.post("/clients/local-revoke", (req: Request, res: Response) => {
    if (!requireLocalAdmin(req, res)) return;
    const body = bodyOf(req);
    const identifier = body.id ?? body.label;
    if (typeof identifier !== "string" || identifier.trim().length === 0) {
      res.status(400).json({ ok: false, error: "id or label is required" });
      return;
    }
    const revoked = clients.revoke(identifier);
    if (!revoked) {
      res.status(404).json({ ok: false, error: "client not found" });
      return;
    }
    logger.info("client_revoked_via_panel", { clientId: revoked.id, label: revoked.label });
    res.json({ ok: true, revoked });
  });

  /**
   * Local-only one-click mint for the control panel.
   *
   * Eliminates the need to ask an already-connected AI for a pairing code or
   * restart the server just to add a new local/cloud client. Protected by the
   * exact same loopback + shared local admin secret gate as local-revoke.
   */
  app.post("/clients/local-mint", (req: Request, res: Response) => {
    if (!requireLocalAdmin(req, res)) return;
    const body = bodyOf(req);
    const rawLabel = body.label;
    const label = typeof rawLabel === "string" ? rawLabel.trim().slice(0, 64) : undefined;
    const grantOwner = body.owner !== false;
    const created = clients.create(label, { owner: grantOwner });
    const ownerFromEnv = OWNER_CLIENT_IDS.includes(created.client.id.toLowerCase());
    const effectiveOwner = isOwnerClientId(created.client.id);
    logger.info("client_minted_via_panel", {
      clientId: created.client.id,
      label: created.client.label,
      owner: grantOwner,
    });
    res.json({
      ok: true,
      clientKey: created.clientKey,
      client: {
        ...created.client,
        isOwner: effectiveOwner,
        ownerFromEnv,
      },
      ownerGranted: effectiveOwner,
      tokenType: "Bearer",
      usage: "Authorization: Bearer <clientKey>",
      mcpEndpoint: `${publicBaseUrl()}/mcp`,
      note: "Store this key in the client. It does not change across restarts.",
    });
  });

  /** Local-only owner toggle so the panel can grant/revoke owner access without restarting. */
  app.post("/clients/local-set-owner", (req: Request, res: Response) => {
    if (!requireLocalAdmin(req, res)) return;
    const body = bodyOf(req);
    const identifier = body.id ?? body.label;
    if (typeof identifier !== "string" || identifier.trim().length === 0) {
      res.status(400).json({ ok: false, error: "id or label is required" });
      return;
    }
    if (typeof body.owner !== "boolean") {
      res.status(400).json({ ok: false, error: "owner boolean is required" });
      return;
    }
    const updated = clients.setOwner(identifier, body.owner);
    if (!updated) {
      res.status(404).json({ ok: false, error: "client not found" });
      return;
    }
    const ownerFromEnv = OWNER_CLIENT_IDS.includes(updated.id.toLowerCase());
    logger.info("client_owner_updated_via_panel", {
      clientId: updated.id,
      label: updated.label,
      owner: body.owner,
      ownerFromEnv,
    });
    res.json({
      ok: true,
      client: {
        ...updated,
        isOwner: isOwnerClientId(updated.id),
        ownerFromEnv,
      },
    });
  });

  /** Local-only listing so the panel never needs an owner key to render. */
  app.get("/clients/local-list", (req: Request, res: Response) => {
    if (!requireLocalAdmin(req, res)) return;
    const list = clients.list().map((client) => ({
      ...client,
      isOwner: isOwnerClientId(client.id),
      ownerFromEnv: OWNER_CLIENT_IDS.includes(client.id.toLowerCase()),
    }));
    res.json({ ok: true, clients: list });
  });
}
