import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ConfirmCryptoTransferRequestSchema,
  CreateCryptoTransferRequestSchema,
  RecipientSearchQuerySchema,
  TelegramWalletConnectRequestSchema,
  TransferListQuerySchema,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  createSessionToken,
  optionalAuth,
  requireAuth,
  setSessionCookie,
  toUserSummary,
} from "../services/auth/session.js";
import {
  confirmCryptoTransfer,
  connectTelegramWallet,
  createCryptoTransfer,
  disconnectTelegramWallet,
  handleTributeWebhook,
  handleWalletPayWebhook,
  issueTonProofChallenge,
  listUserTransfers,
  searchTransferRecipients,
} from "../services/telegram-wallet.js";

const TransferIdParamSchema = z.object({
  id: z.string().uuid(),
});

export async function telegramWalletRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/telegram/tonconnect-manifest", async () => {
    const baseWeb = env.WEB_PUBLIC_URL.replace(/\/+$/, "");
    return {
      url: baseWeb,
      name: env.branding.appName,
      iconUrl: `${baseWeb}/favicon.ico`,
    };
  });

  app.post("/api/telegram/wallet/challenge", async () => {
    return issueTonProofChallenge();
  });

  app.post("/api/telegram/wallet/connect", async (request, reply) => {
    const caller = await optionalAuth(request);
    const body = TelegramWalletConnectRequestSchema.parse(request.body);
    const result = await connectTelegramWallet({ caller, body });

    let token: string | undefined;
    if (!caller) {
      token = createSessionToken(result.user.id, result.user.tokenVersion);
      setSessionCookie(reply, token);
    }

    return {
      user: toUserSummary(result.user),
      ...(token ? { token } : {}),
      mode: result.mode,
      linked: result.linked,
    };
  });

  app.delete("/api/telegram/wallet/disconnect", async (request) => {
    const user = await requireAuth(request);
    const updated = await disconnectTelegramWallet(user.id);
    return {
      user: toUserSummary(updated),
    };
  });

  app.get("/api/transfers/recipients", async (request) => {
    const caller = await requireAuth(request);
    const query = RecipientSearchQuerySchema.parse(request.query);
    const recipients = await searchTransferRecipients(query.q, query.limit, caller.id);
    return {
      recipients: recipients.map(({ tonWalletAddress, walletAddress, ...rest }) => ({
        ...rest,
        hasTonWallet: Boolean(tonWalletAddress),
        hasEvmWallet: Boolean(walletAddress),
        hasTelegram: Boolean(rest.telegramUsername),
      })),
    };
  });

  app.post("/api/transfers", async (request, reply) => {
    const user = await requireAuth(request);
    const body = CreateCryptoTransferRequestSchema.parse(request.body);
    const created = await createCryptoTransfer(user, body);
    return reply.status(201).send(created);
  });

  app.post("/api/transfers/:id/confirm", async (request) => {
    const user = await requireAuth(request);
    const { id } = TransferIdParamSchema.parse(request.params);
    const body = ConfirmCryptoTransferRequestSchema.parse(request.body ?? {});
    return confirmCryptoTransfer(user, id, body);
  });

  app.get("/api/transfers", async (request) => {
    const user = await requireAuth(request);
    const query = TransferListQuerySchema.parse(request.query);
    const transfers = await listUserTransfers(user.id, query.direction, query.limit);
    return { transfers };
  });

  app.post("/api/webhooks/telegram-wallet-pay", async (request) => {
    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}));
    const tsHeader = request.headers["walletpay-timestamp"];
    const sigHeader = request.headers["walletpay-signature"];
    const uriPath = request.url.split("?")[0] || "/api/webhooks/telegram-wallet-pay";

    return handleWalletPayWebhook({
      method: request.method,
      uriPath,
      timestampHeader: Array.isArray(tsHeader) ? tsHeader[0] : tsHeader,
      signatureHeader: Array.isArray(sigHeader) ? sigHeader[0] : sigHeader,
      rawBody,
      body: request.body,
    });
  });

  app.post("/api/webhooks/tribute", async (request) => {
    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}));
    const sigHeader = request.headers["trbt-signature"];

    return handleTributeWebhook({
      signatureHeader: Array.isArray(sigHeader) ? sigHeader[0] : sigHeader,
      rawBody,
      body: request.body,
    });
  });
}
