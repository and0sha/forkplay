import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  ApiErrorCode,
  formatBaseUnitsToUsdc,
  previewPaymentBreakdownUsdc,
  type FlattenedSplitEntry,
  type PaymentRail,
  type SplitRole,
} from "@forkplay/shared";
import { env } from "../../config/env.js";
import {
  checkoutSessions,
  db,
  splitLedgerEntries,
  splitRecipients,
  users,
  type DbExecutor,
} from "../../db/index.js";
import { AppError } from "../../utils/errors.js";

export interface CheckoutSessionInput {
  kind: "SUBSCRIPTION" | "DONATION";
  provider?: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE";
  customCheckoutUrl?: string;
  projectId: string;
  tierId?: string;
  amountUsdc: string;
  buyerId: string;
  curatorRefId?: string;
}

export interface CheckoutSessionResult {
  externalPaymentId: string;
  checkoutUrl: string;
  provider: string;
  status: "CONFIRMED" | "PENDING";
  fiatCurrency: string;
  fiatAmountMinor: number;
  amountUsdc: string;
}

export interface ExpectedSessionBinding {
  kind: "SUBSCRIPTION" | "DONATION";
  provider?: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE";
  projectId: string;
  tierId?: string;
  amountUsdc?: string;
}

export interface VerifyPaymentResult {
  externalPaymentId: string;
  confirmed: boolean;
  fiatCurrency: string;
  fiatAmountMinor: number;
  provider: string;
  amountUsdc?: string;
  reason?: string;
}

export interface RefundPaymentResult {
  externalPaymentId: string;
  refunded: boolean;
  refundId: string;
}

export interface PaymentProviderAdapter {
  readonly providerName: string;
  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult>;
  completeCheckoutSession(externalPaymentId: string): Promise<{
    externalPaymentId: string;
    status: "CONFIRMED";
    confirmed: boolean;
  }>;
  verifyPayment(
    externalPaymentId: string,
    expected?: ExpectedSessionBinding,
  ): Promise<VerifyPaymentResult>;
  consumePayment(externalPaymentId: string): Promise<boolean>;
  refund(externalPaymentId: string): Promise<RefundPaymentResult>;
}

function assertProviderConfigured(provider: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE"): void {
  if (provider === "TELEGRAM_TRIBUTE") {
    if (env.NODE_ENV === "production" && !env.TRIBUTE_API_KEY) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "Telegram Tribute is not configured in production",
      );
    }
    return;
  }
  if (env.NODE_ENV === "production" && !env.STRIPE_SECRET_KEY) {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      "Fiat checkout is not configured in production",
    );
  }
}

/**
 * Fiat-ready payment adapter managing PostgreSQL-persisted Checkout sessions bound to
 * `{ projectId, kind, tierId, amountUsdc }`. In production without `STRIPE_SECRET_KEY`,
 * operations fail closed with `501 NOT_CONFIGURED`.
 */
export class MockStripeAdapter implements PaymentProviderAdapter {
  public readonly providerName = "mock-stripe";
  private readonly pendingConsumes = new Map<string, Promise<boolean>>();

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const provider = input.provider ?? "FIAT_ADAPTER";
    assertProviderConfigured(provider);

    const amountMinor = Math.round(Number(input.amountUsdc) * 100);
    const idPrefix = provider === "TELEGRAM_TRIBUTE" ? "tribute" : "mock_stripe";
    const externalPaymentId = `${idPrefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const checkoutUrl =
      input.customCheckoutUrl ||
      (provider === "TELEGRAM_TRIBUTE"
        ? `${env.TRIBUTE_APP_URL}?startapp=${input.kind === "SUBSCRIPTION" ? "s" : "d"}_${externalPaymentId}`
        : `${env.WEB_PUBLIC_URL}/checkout/mock/${externalPaymentId}`);

    await db.insert(checkoutSessions).values({
      externalPaymentId,
      kind: input.kind,
      provider,
      projectId: input.projectId,
      tierId: input.tierId ?? null,
      buyerId: input.buyerId,
      curatorRefId: input.curatorRefId ?? null,
      amountUsdc: input.amountUsdc,
      fiatCurrency: "USD",
      fiatAmountMinor: amountMinor,
      checkoutUrl,
      status: "PENDING",
      refunded: false,
    });

    return {
      externalPaymentId,
      checkoutUrl,
      provider: provider === "TELEGRAM_TRIBUTE" ? "telegram-tribute" : this.providerName,
      status: "PENDING",
      fiatCurrency: "USD",
      fiatAmountMinor: amountMinor,
      amountUsdc: input.amountUsdc,
    };
  }

  async completeCheckoutSession(externalPaymentId: string): Promise<{
    externalPaymentId: string;
    status: "CONFIRMED";
    confirmed: boolean;
  }> {
    const [existing] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    if (!existing) {
      assertProviderConfigured(
        externalPaymentId.startsWith("tribute_") ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER",
      );
      throw new AppError(
        404,
        ApiErrorCode.NOT_FOUND,
        `Checkout session "${externalPaymentId}" not found`,
      );
    }
    assertProviderConfigured(existing.provider);
    if (existing.refunded) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Checkout session "${externalPaymentId}" has been refunded`,
      );
    }

    await db
      .update(checkoutSessions)
      .set({
        status: "CONFIRMED",
        updatedAt: new Date(),
      })
      .where(eq(checkoutSessions.id, existing.id));

    return {
      externalPaymentId,
      status: "CONFIRMED",
      confirmed: true,
    };
  }

  async verifyPayment(
    externalPaymentId: string,
    expected?: ExpectedSessionBinding,
  ): Promise<VerifyPaymentResult> {
    const pending = this.pendingConsumes.get(externalPaymentId);
    if (pending) {
      await pending.catch(() => false);
    }

    const expectedProvider =
      expected?.provider ??
      (externalPaymentId.startsWith("tribute_") ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER");
    assertProviderConfigured(expectedProvider);

    const [existing] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    if (!existing) {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: "USD",
        fiatAmountMinor: 0,
        provider: expectedProvider === "TELEGRAM_TRIBUTE" ? "telegram-tribute" : this.providerName,
        reason: "Unknown or expired checkout session ID",
      };
    }

    const providerLabel =
      existing.provider === "TELEGRAM_TRIBUTE" ? "telegram-tribute" : this.providerName;

    if (existing.refunded) {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: existing.fiatCurrency,
        fiatAmountMinor: existing.fiatAmountMinor,
        provider: providerLabel,
        reason: "Checkout session was refunded",
      };
    }

    if (existing.consumedAt !== null) {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: existing.fiatCurrency,
        fiatAmountMinor: existing.fiatAmountMinor,
        provider: providerLabel,
        reason: "Checkout session has already been redeemed",
      };
    }

    if (existing.status !== "CONFIRMED") {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: existing.fiatCurrency,
        fiatAmountMinor: existing.fiatAmountMinor,
        provider: providerLabel,
        reason: "Checkout session is still PENDING confirmation",
      };
    }

    if (expected) {
      if (expected.provider && existing.provider !== expected.provider) {
        return {
          externalPaymentId,
          confirmed: false,
          fiatCurrency: existing.fiatCurrency,
          fiatAmountMinor: existing.fiatAmountMinor,
          provider: providerLabel,
          reason: "Checkout session provider mismatch",
        };
      }
      if (existing.projectId !== expected.projectId || existing.kind !== expected.kind) {
        return {
          externalPaymentId,
          confirmed: false,
          fiatCurrency: existing.fiatCurrency,
          fiatAmountMinor: existing.fiatAmountMinor,
          provider: providerLabel,
          reason: "Checkout session does not match target project or payment kind",
        };
      }
      if (expected.tierId && existing.tierId !== expected.tierId) {
        return {
          externalPaymentId,
          confirmed: false,
          fiatCurrency: existing.fiatCurrency,
          fiatAmountMinor: existing.fiatAmountMinor,
          provider: providerLabel,
          reason: "Checkout session does not match subscription tier",
        };
      }
      if (
        expected.amountUsdc !== undefined &&
        Number(existing.amountUsdc) !== Number(expected.amountUsdc)
      ) {
        return {
          externalPaymentId,
          confirmed: false,
          fiatCurrency: existing.fiatCurrency,
          fiatAmountMinor: existing.fiatAmountMinor,
          provider: providerLabel,
          reason: "Checkout session amount does not match requested payment amount",
        };
      }
    }

    return {
      externalPaymentId,
      confirmed: true,
      fiatCurrency: existing.fiatCurrency,
      fiatAmountMinor: existing.fiatAmountMinor,
      provider: providerLabel,
      amountUsdc: existing.amountUsdc,
    };
  }

  async consumePayment(externalPaymentId: string): Promise<boolean> {
    const consumePromise = (async () => {
      const now = new Date();
      const updated = await db
        .update(checkoutSessions)
        .set({
          consumedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(checkoutSessions.externalPaymentId, externalPaymentId),
            isNull(checkoutSessions.consumedAt),
            eq(checkoutSessions.refunded, false),
            eq(checkoutSessions.status, "CONFIRMED"),
          ),
        )
        .returning({ id: checkoutSessions.id });
      return updated.length === 1;
    })();

    this.pendingConsumes.set(externalPaymentId, consumePromise);
    try {
      return await consumePromise;
    } finally {
      if (this.pendingConsumes.get(externalPaymentId) === consumePromise) {
        this.pendingConsumes.delete(externalPaymentId);
      }
    }
  }

  async refund(externalPaymentId: string): Promise<RefundPaymentResult> {
    const [existing] = await db
      .select({
        id: checkoutSessions.id,
        provider: checkoutSessions.provider,
      })
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    assertProviderConfigured(existing?.provider ?? "FIAT_ADAPTER");
    if (existing) {
      await db
        .update(checkoutSessions)
        .set({
          refunded: true,
          updatedAt: new Date(),
        })
        .where(eq(checkoutSessions.id, existing.id));
    }
    return {
      externalPaymentId,
      refunded: true,
      refundId: `re_mock_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    };
  }
}

export const defaultPaymentAdapter: PaymentProviderAdapter = new MockStripeAdapter();

export async function recordSplitLedgerEntries(
  executor: DbExecutor,
  params: {
    paymentType: "SUBSCRIPTION" | "DONATION";
    paymentId: string;
    projectId: string;
    splitConfigId: string | null;
    fallbackRecipientAddress: string;
    amountUsdc: string;
    paymentRail: PaymentRail;
    curatorAddress?: string | null;
    curatorUserId?: string | null;
    curatorBps?: number;
    txHash?: string | null;
  },
): Promise<Array<{ recipientAddress: string; role: SplitRole; amountUsdc: string }>> {
  let flattenedSplits: FlattenedSplitEntry[] = [];

  if (params.splitConfigId) {
    const recipientRows = await executor
      .select()
      .from(splitRecipients)
      .where(eq(splitRecipients.splitConfigId, params.splitConfigId));

    // Ensure CREATOR entry is at index 0 so remainder allocation matches RevenueSplitDAG
    const sorted = [...recipientRows].sort((a, b) => {
      if (a.role === "CREATOR" && b.role !== "CREATOR") return -1;
      if (a.role !== "CREATOR" && b.role === "CREATOR") return 1;
      return a.depthFromChild - b.depthFromChild;
    });

    flattenedSplits = sorted.map((row) => ({
      recipient: row.recipientAddress as `0x${string}`,
      bps: row.bps,
      role: row.role,
      depthFromChild: row.depthFromChild,
      ...(row.recipientProjectId ? { projectId: row.recipientProjectId } : {}),
    }));
  }

  if (flattenedSplits.length === 0) {
    flattenedSplits = [
      {
        recipient: params.fallbackRecipientAddress as `0x${string}`,
        bps: 10_000,
        role: "CREATOR",
        depthFromChild: 0,
        projectId: params.projectId,
      },
    ];
  }

  const breakdown = previewPaymentBreakdownUsdc({
    flattenedSplits,
    amountUsdc: params.amountUsdc,
    curator: params.curatorAddress ?? null,
    curatorBps: params.curatorBps ?? 0,
    protocolFeeBps: env.PROTOCOL_FEE_BPS,
    protocolTreasury: env.PROTOCOL_TREASURY_ADDRESS || null,
  });

  const addresses = Array.from(
    new Set(breakdown.entries.map((entry) => entry.recipient.toLowerCase())),
  );
  const matchingUsers =
    addresses.length > 0
      ? await executor
          .select({ id: users.id, walletAddress: users.walletAddress })
          .from(users)
          .where(inArray(users.walletAddress, addresses))
      : [];

  const userIdByWallet = new Map<string, string>();
  for (const u of matchingUsers) {
    if (u.walletAddress) {
      userIdByWallet.set(u.walletAddress.toLowerCase(), u.id);
    }
  }

  const rowsToInsert = breakdown.entries.map((entry) => {
    const normalizedAddr = entry.recipient.toLowerCase();
    const recipientUserId =
      entry.role === "CURATOR_POOL" && params.curatorUserId
        ? params.curatorUserId
        : (userIdByWallet.get(normalizedAddr) ?? null);

    return {
      paymentType: params.paymentType,
      paymentId: params.paymentId,
      projectId: params.projectId,
      recipientAddress: normalizedAddr,
      recipientUserId,
      role: entry.role,
      amountUsdc: formatBaseUnitsToUsdc(entry.amountBaseUnits),
      paymentRail: params.paymentRail,
      txHash: params.txHash ?? null,
    };
  });

  if (rowsToInsert.length > 0) {
    await executor.insert(splitLedgerEntries).values(rowsToInsert);
  }

  return rowsToInsert.map((r) => ({
    recipientAddress: r.recipientAddress,
    role: r.role,
    amountUsdc: r.amountUsdc,
  }));
}
