import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  ApiErrorCode,
  formatBaseUnitsToUsdc,
  parseUsdcToBaseUnits,
  previewPaymentBreakdown,
  previewPaymentBreakdownUsdc,
  type FlattenedSplitEntry,
  type PaymentRail,
  type SplitRole,
} from "@forkplay/shared";
import { env } from "../../config/env.js";
import {
  checkoutSessions,
  creatorProfiles,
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
  externalPaymentId?: string;
  projectId: string;
  projectSlug?: string;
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
  buyerId: string;
  tierId?: string;
  amountUsdc?: string;
  curatorRefId?: string | null;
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
  consumePayment(externalPaymentId: string, executor?: DbExecutor): Promise<boolean>;
  refund(externalPaymentId: string): Promise<RefundPaymentResult>;
}

function assertProviderConfigured(provider: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE"): void {
  if (provider === "TELEGRAM_TRIBUTE") {
    if (env.NODE_ENV === "production" && !env.TRIBUTE_API_KEY.trim()) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "Telegram Tribute is not configured in production",
      );
    }
    return;
  }
  if (env.NODE_ENV === "production" && !env.STRIPE_SECRET_KEY.trim()) {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      "Fiat checkout is not configured in production",
    );
  }
}

function evaluateStoredCheckoutSession(
  existing: typeof checkoutSessions.$inferSelect | undefined,
  externalPaymentId: string,
  expectedProvider: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE",
  fiatProviderLabel: string,
  expected?: ExpectedSessionBinding,
): VerifyPaymentResult {
  if (!existing) {
    return {
      externalPaymentId,
      confirmed: false,
      fiatCurrency: "USD",
      fiatAmountMinor: 0,
      provider: expectedProvider === "TELEGRAM_TRIBUTE" ? "telegram-tribute" : fiatProviderLabel,
      reason: "Unknown or expired checkout session ID",
    };
  }

  const providerLabel =
    existing.provider === "TELEGRAM_TRIBUTE" ? "telegram-tribute" : fiatProviderLabel;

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
    if (existing.buyerId !== expected.buyerId) {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: existing.fiatCurrency,
        fiatAmountMinor: existing.fiatAmountMinor,
        provider: providerLabel,
        reason: "Checkout session does not belong to this buyer",
      };
    }
    if (
      expected.curatorRefId !== undefined &&
      (existing.curatorRefId ?? null) !== (expected.curatorRefId ?? null)
    ) {
      return {
        externalPaymentId,
        confirmed: false,
        fiatCurrency: existing.fiatCurrency,
        fiatAmountMinor: existing.fiatAmountMinor,
        provider: providerLabel,
        reason: "Checkout session curator referral mismatch",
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

async function consumeStoredCheckoutSession(
  externalPaymentId: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const now = new Date();
  const updated = await executor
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
}

/**
 * Real Stripe Checkout & Refunds REST adapter used for `FIAT_ADAPTER` whenever
 * `STRIPE_SECRET_KEY` is configured.
 */
export class StripePaymentAdapter implements PaymentProviderAdapter {
  public readonly providerName = "stripe";

  private requireSecretKey(): string {
    const key = env.STRIPE_SECRET_KEY.trim();
    if (!key) {
      throw new AppError(501, ApiErrorCode.NOT_CONFIGURED, "STRIPE_SECRET_KEY is not configured");
    }
    return key;
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    if (input.provider === "TELEGRAM_TRIBUTE") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "StripePaymentAdapter only handles FIAT_ADAPTER checkout sessions",
      );
    }
    const secretKey = this.requireSecretKey();
    const numericAmount = Number(input.amountUsdc);
    const amountMinor = Math.round(numericAmount * 100);
    if (!Number.isFinite(numericAmount) || numericAmount < 0.5 || amountMinor < 50) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Minimum fiat checkout amount is 0.50 USDC",
      );
    }

    const form = new URLSearchParams();
    form.set("mode", "payment");
    form.set("line_items[0][price_data][currency]", "usd");
    form.set("line_items[0][price_data][unit_amount]", String(amountMinor));
    form.set(
      "line_items[0][price_data][product_data][name]",
      `ForkPlay ${input.kind === "SUBSCRIPTION" ? "Patron Subscription" : "Project Donation"}`,
    );
    form.set("line_items[0][quantity]", "1");
    form.set(
      "success_url",
      `${env.WEB_PUBLIC_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    );
    const cancelUrl = input.projectSlug
      ? `${env.WEB_PUBLIC_URL}/checkout/cancel?slug=${encodeURIComponent(input.projectSlug)}`
      : `${env.WEB_PUBLIC_URL}/checkout/cancel`;
    form.set("cancel_url", cancelUrl);
    form.set("client_reference_id", input.buyerId);
    form.set("metadata[projectId]", input.projectId);
    form.set("metadata[kind]", input.kind);
    form.set("metadata[buyerId]", input.buyerId);
    if (input.tierId) {
      form.set("metadata[tierId]", input.tierId);
    }
    if (input.curatorRefId) {
      form.set("metadata[curatorRefId]", input.curatorRefId);
    }

    const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `Stripe checkout session creation failed (HTTP ${res.status})`,
      );
    }

    const stripeJson = (await res.json()) as {
      id?: string;
      url?: string;
      currency?: string;
      amount_total?: number;
    };
    if (!stripeJson.id || !stripeJson.url) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        "Stripe checkout session response missing id or url",
      );
    }

    const checkoutUrl = input.customCheckoutUrl || stripeJson.url;
    await db.insert(checkoutSessions).values({
      externalPaymentId: stripeJson.id,
      kind: input.kind,
      provider: "FIAT_ADAPTER",
      projectId: input.projectId,
      tierId: input.tierId ?? null,
      buyerId: input.buyerId,
      curatorRefId: input.curatorRefId ?? null,
      amountUsdc: input.amountUsdc,
      fiatCurrency: (stripeJson.currency ?? "usd").toUpperCase(),
      fiatAmountMinor:
        typeof stripeJson.amount_total === "number" ? stripeJson.amount_total : amountMinor,
      checkoutUrl,
      status: "PENDING",
      refunded: false,
    });

    return {
      externalPaymentId: stripeJson.id,
      checkoutUrl,
      provider: this.providerName,
      status: "PENDING",
      fiatCurrency: (stripeJson.currency ?? "usd").toUpperCase(),
      fiatAmountMinor:
        typeof stripeJson.amount_total === "number" ? stripeJson.amount_total : amountMinor,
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
      throw new AppError(
        404,
        ApiErrorCode.NOT_FOUND,
        `Checkout session "${externalPaymentId}" not found`,
      );
    }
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
    let [existing] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    if (existing && existing.status === "PENDING" && !existing.refunded) {
      const secretKey = env.STRIPE_SECRET_KEY.trim();
      if (secretKey) {
        try {
          const res = await fetch(
            `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(externalPaymentId)}`,
            {
              headers: { authorization: `Bearer ${secretKey}` },
              signal: AbortSignal.timeout(5000),
            },
          );
          if (res.ok) {
            const sessionObj = (await res.json()) as {
              payment_status?: string;
              currency?: string;
              amount_total?: number;
            };
            const paidCurrency = (sessionObj.currency ?? "").toUpperCase();
            if (
              sessionObj.payment_status === "paid" &&
              paidCurrency === existing.fiatCurrency.toUpperCase() &&
              typeof sessionObj.amount_total === "number" &&
              sessionObj.amount_total >= existing.fiatAmountMinor
            ) {
              const [updated] = await db
                .update(checkoutSessions)
                .set({ status: "CONFIRMED", updatedAt: new Date() })
                .where(eq(checkoutSessions.id, existing.id))
                .returning();
              if (updated) {
                existing = updated;
              }
            }
          }
        } catch {
          // Keep existing PENDING status if Stripe lookup transiently fails
        }
      }
    }

    return evaluateStoredCheckoutSession(
      existing,
      externalPaymentId,
      expected?.provider ?? "FIAT_ADAPTER",
      this.providerName,
      expected,
    );
  }

  async consumePayment(externalPaymentId: string, executor: DbExecutor = db): Promise<boolean> {
    return consumeStoredCheckoutSession(externalPaymentId, executor);
  }

  async refund(externalPaymentId: string): Promise<RefundPaymentResult> {
    const secretKey = this.requireSecretKey();
    const [existing] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    const sessionRes = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(externalPaymentId)}`,
      {
        headers: { authorization: `Bearer ${secretKey}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!sessionRes.ok) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `Stripe session retrieval failed for refund (HTTP ${sessionRes.status})`,
      );
    }
    const sessionJson = (await sessionRes.json()) as { payment_intent?: string | null };
    if (!sessionJson.payment_intent) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Stripe checkout session does not have a payment_intent to refund",
      );
    }

    const form = new URLSearchParams();
    form.set("payment_intent", sessionJson.payment_intent);
    const refundRes = await fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!refundRes.ok) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `Stripe refund failed (HTTP ${refundRes.status})`,
      );
    }
    const refundJson = (await refundRes.json()) as { id?: string };

    if (existing) {
      await db
        .update(checkoutSessions)
        .set({ refunded: true, updatedAt: new Date() })
        .where(eq(checkoutSessions.id, existing.id));
    }

    return {
      externalPaymentId,
      refunded: true,
      refundId: refundJson.id ?? `re_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    };
  }
}

/**
 * PostgreSQL-backed checkout session adapter used for `TELEGRAM_TRIBUTE` and
 * non-production `FIAT_ADAPTER` tests when `STRIPE_SECRET_KEY` is unset.
 */
export class MockStripeAdapter implements PaymentProviderAdapter {
  public readonly providerName = "mock-stripe";

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const provider = input.provider ?? "FIAT_ADAPTER";
    assertProviderConfigured(provider);

    if (provider === "FIAT_ADAPTER" && env.STRIPE_SECRET_KEY.trim()) {
      throw new AppError(
        500,
        ApiErrorCode.INTERNAL_ERROR,
        "MockStripeAdapter cannot be used for FIAT_ADAPTER when STRIPE_SECRET_KEY is configured",
      );
    }

    const numericAmount = Number(input.amountUsdc);
    const amountMinor = Math.round(numericAmount * 100);
    if (!Number.isFinite(numericAmount) || numericAmount < 0.5 || amountMinor < 50) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Minimum ${provider === "TELEGRAM_TRIBUTE" ? "Telegram Tribute" : "fiat"} checkout amount is 0.50 USDC`,
      );
    }
    const idPrefix = provider === "TELEGRAM_TRIBUTE" ? "tribute" : "mock_stripe";
    const externalPaymentId =
      input.externalPaymentId?.trim() ||
      `${idPrefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const checkoutUrl =
      input.customCheckoutUrl ||
      (provider === "TELEGRAM_TRIBUTE"
        ? `${env.TRIBUTE_APP_URL}?startapp=${input.kind === "SUBSCRIPTION" ? "s" : "d"}_${externalPaymentId}&external_id=${encodeURIComponent(externalPaymentId)}`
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
    const expectedProvider =
      expected?.provider ??
      (externalPaymentId.startsWith("tribute_") ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER");
    assertProviderConfigured(expectedProvider);

    const [existing] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    return evaluateStoredCheckoutSession(
      existing,
      externalPaymentId,
      expectedProvider,
      this.providerName,
      expected,
    );
  }

  async consumePayment(externalPaymentId: string, executor: DbExecutor = db): Promise<boolean> {
    return consumeStoredCheckoutSession(externalPaymentId, executor);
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

class RoutingPaymentAdapter implements PaymentProviderAdapter {
  public readonly providerName = "routing-payment-adapter";
  private readonly stripe = new StripePaymentAdapter();
  private readonly pgStore = new MockStripeAdapter();

  private useStripeForProvider(provider: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE"): boolean {
    return provider === "FIAT_ADAPTER" && env.STRIPE_SECRET_KEY.trim().length > 0;
  }

  private async resolveProvider(
    externalPaymentId: string,
    hint?: "FIAT_ADAPTER" | "TELEGRAM_TRIBUTE",
  ): Promise<"FIAT_ADAPTER" | "TELEGRAM_TRIBUTE"> {
    const [existing] = await db
      .select({ provider: checkoutSessions.provider })
      .from(checkoutSessions)
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    if (existing) {
      return existing.provider;
    }
    if (hint) {
      return hint;
    }
    return externalPaymentId.startsWith("tribute_") ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER";
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const provider = input.provider ?? "FIAT_ADAPTER";
    if (this.useStripeForProvider(provider)) {
      return this.stripe.createCheckoutSession(input);
    }
    return this.pgStore.createCheckoutSession(input);
  }

  async completeCheckoutSession(externalPaymentId: string): Promise<{
    externalPaymentId: string;
    status: "CONFIRMED";
    confirmed: boolean;
  }> {
    const provider = await this.resolveProvider(externalPaymentId);
    if (this.useStripeForProvider(provider)) {
      return this.stripe.completeCheckoutSession(externalPaymentId);
    }
    return this.pgStore.completeCheckoutSession(externalPaymentId);
  }

  async verifyPayment(
    externalPaymentId: string,
    expected?: ExpectedSessionBinding,
  ): Promise<VerifyPaymentResult> {
    const provider = await this.resolveProvider(externalPaymentId, expected?.provider);
    if (this.useStripeForProvider(provider)) {
      return this.stripe.verifyPayment(externalPaymentId, expected);
    }
    return this.pgStore.verifyPayment(externalPaymentId, expected);
  }

  async consumePayment(externalPaymentId: string, executor: DbExecutor = db): Promise<boolean> {
    return consumeStoredCheckoutSession(externalPaymentId, executor);
  }

  async refund(externalPaymentId: string): Promise<RefundPaymentResult> {
    const provider = await this.resolveProvider(externalPaymentId);
    if (this.useStripeForProvider(provider)) {
      return this.stripe.refund(externalPaymentId);
    }
    return this.pgStore.refund(externalPaymentId);
  }
}

export const defaultPaymentAdapter: PaymentProviderAdapter = new RoutingPaymentAdapter();

export async function recordSplitLedgerEntries(
  executor: DbExecutor,
  params: {
    paymentType: "SUBSCRIPTION" | "DONATION" | "CUSTODIAL_TRANSFER";
    paymentId: string;
    projectId: string;
    splitConfigId: string | null;
    fallbackRecipientAddress: string;
    amountUsdc: string;
    paymentRail: PaymentRail;
    curatorAddress?: string | null;
    curatorUserId?: string | null;
    curatorBps?: number;
    protocolFeeBaseUnits?: bigint | string | number | null;
    protocolFeeBps?: number | null;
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

  const totalBaseUnits = parseUsdcToBaseUnits(params.amountUsdc);
  const explicitFeeBaseUnits =
    params.protocolFeeBaseUnits !== undefined && params.protocolFeeBaseUnits !== null
      ? BigInt(params.protocolFeeBaseUnits)
      : null;

  if (explicitFeeBaseUnits !== null && totalBaseUnits <= explicitFeeBaseUnits) {
    return [];
  }

  const breakdown =
    explicitFeeBaseUnits !== null
      ? previewPaymentBreakdown({
          flattenedSplits,
          amountBaseUnits: totalBaseUnits - explicitFeeBaseUnits,
          curator: params.curatorAddress ?? null,
          curatorBps: params.curatorBps ?? 0,
          protocolFeeBps: 0,
          protocolTreasury: null,
        })
      : previewPaymentBreakdownUsdc({
          flattenedSplits,
          amountUsdc: params.amountUsdc,
          curator: params.curatorAddress ?? null,
          curatorBps: params.curatorBps ?? 0,
          protocolFeeBps: params.protocolFeeBps ?? env.PROTOCOL_FEE_BPS,
          protocolTreasury: env.PROTOCOL_TREASURY_ADDRESS || null,
        });

  const addresses = Array.from(
    new Set(breakdown.entries.map((entry) => entry.recipient.toLowerCase())),
  );
  const [matchingUsers, matchingProfiles] =
    addresses.length > 0
      ? await Promise.all([
          executor
            .select({ id: users.id, walletAddress: users.walletAddress })
            .from(users)
            .where(inArray(users.walletAddress, addresses)),
          executor
            .select({
              userId: creatorProfiles.userId,
              payoutAddress: creatorProfiles.payoutAddress,
            })
            .from(creatorProfiles)
            .where(inArray(creatorProfiles.payoutAddress, addresses)),
        ])
      : [[], []];

  const userIdByWallet = new Map<string, string>();
  for (const p of matchingProfiles) {
    if (p.payoutAddress) {
      userIdByWallet.set(p.payoutAddress.toLowerCase(), p.userId);
    }
  }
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
