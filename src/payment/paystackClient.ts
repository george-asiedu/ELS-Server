import { env } from "../config/env.config";
import { ApiError } from "../middleware/apiError";
import { HttpCode } from "../models/status_codes";

const PAYSTACK_BASE = "https://api.paystack.co";

interface InitializeArgs {
  email: string;
  amountPesewas: number; // GHS subunit (amount * 100)
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
  // Split settlement: the studio's subaccount. When set, Paystack routes the
  // studio's share to it and keeps the platform's percentage_charge.
  subaccount?: string | null;
  // With a subaccount: who pays Paystack's fee ("subaccount" = the studio's
  // share) and the platform's exact cut in pesewas (overrides the split %).
  bearer?: "account" | "subaccount";
  transactionChargePesewas?: number;
}

interface InitializeResult {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export interface PaystackVerifyData {
  status: string; // "success" | "failed" | "abandoned" | ...
  reference: string;
  amount: number; // pesewas
  id: number;
  channel: string | null;
  currency: string;
  paid_at: string | null;
}

// POST /refund. Paystack queues the reversal and reports the outcome later via
// the refund.processed / refund.failed webhook, so `status` here is the state
// at creation time — usually "pending", never proof the money is back.
export interface PaystackRefundData {
  id: number;
  status: string; // "pending" | "processed" | "failed"
  amount: number; // pesewas actually being refunded
  currency: string;
  transaction: { id: number; reference: string };
}

// Mobile-money charge lifecycle status from POST /charge and /charge/submit_otp.
export interface PaystackChargeData {
  status: string; // "send_otp" | "pay_offline" | "pending" | "success" | "failed" | "timeout"
  reference: string;
  display_text?: string;
  message?: string;
}

export interface PaystackBank {
  name: string;
  code: string;
  currency: string;
  type: string;
}

export interface PaystackSettlement {
  id: number;
  status: string; // "success" | "processing" | "pending" | "failed"
  currency: string;
  total_amount: number;
  effective_amount?: number;
  total_fees?: number;
  settlement_date: string | null;
  createdAt: string;
}

const authHeaders = () => ({
  Authorization: `Bearer ${env.paystack.secretKey}`,
  "Content-Type": "application/json",
});

const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
  if (!env.paystack.configured) {
    throw new ApiError(
      "Online payments are not currently available.",
      HttpCode.SERVICE_UNAVAILABLE,
    );
  }

  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    ...init,
    headers: { ...authHeaders(), ...(init?.headers ?? {}) },
  });
  const json = (await res.json()) as {
    status: boolean;
    message: string;
    data: T;
  };
  if (!res.ok || !json.status) {
    throw new ApiError(json.message || "Paystack request failed", 502);
  }
  return json.data;
};

// The split fields Paystack takes on a transaction, only when there's a
// subaccount to split with.
const splitParams = (args: {
  subaccount?: string | null;
  bearer?: "account" | "subaccount";
  transactionChargePesewas?: number;
}) =>
  args.subaccount
    ? {
        subaccount: args.subaccount,
        ...(args.bearer ? { bearer: args.bearer } : {}),
        ...(args.transactionChargePesewas !== undefined
          ? { transaction_charge: args.transactionChargePesewas }
          : {}),
      }
    : {};

export const paystack = {
  async initialize(args: InitializeArgs): Promise<InitializeResult> {
    return call<InitializeResult>("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        email: args.email,
        amount: args.amountPesewas,
        currency: "GHS",
        reference: args.reference,
        callback_url: args.callbackUrl,
        metadata: args.metadata ?? {},
        ...splitParams(args),
      }),
    });
  },

  async verify(reference: string): Promise<PaystackVerifyData> {
    return call<PaystackVerifyData>(
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
  },

  /**
   * Reverse all or part of a settled transaction.
   *
   * `amountPesewas` omitted refunds the full amount. Paystack refuses an amount
   * greater than what remains refundable, so an over-refund fails at their end
   * as well as ours.
   */
  async refund(args: {
    transactionReference: string;
    amountPesewas?: number;
    reason?: string;
  }): Promise<PaystackRefundData> {
    return call<PaystackRefundData>("/refund", {
      method: "POST",
      body: JSON.stringify({
        transaction: args.transactionReference,
        ...(args.amountPesewas ? { amount: args.amountPesewas } : {}),
        ...(args.reason ? { merchant_note: args.reason } : {}),
      }),
    });
  },

  // Start a subscription payment: initializing a transaction with a `plan` code
  // makes Paystack create the customer + subscription and recur automatically on
  // the first successful charge. No amount — Paystack takes it from the plan.
  async initializeSubscription(args: {
    email: string;
    planCode: string;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  }): Promise<InitializeResult> {
    return call<InitializeResult>("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        email: args.email,
        plan: args.planCode,
        reference: args.reference,
        callback_url: args.callbackUrl,
        metadata: args.metadata ?? {},
      }),
    });
  },

  // ---- Mobile money direct charge (Ghana): prompts the user's phone ----

  async chargeMobileMoney(args: {
    email: string;
    amountPesewas: number;
    reference: string;
    phone: string;
    provider: string; // "mtn" | "vod" | "tgo"
    subaccount?: string | null;
    bearer?: "account" | "subaccount";
    transactionChargePesewas?: number;
    metadata?: Record<string, unknown>;
  }): Promise<PaystackChargeData> {
    return call<PaystackChargeData>("/charge", {
      method: "POST",
      body: JSON.stringify({
        email: args.email,
        amount: args.amountPesewas,
        currency: "GHS",
        reference: args.reference,
        mobile_money: { phone: args.phone, provider: args.provider },
        metadata: args.metadata ?? {},
        ...splitParams(args),
      }),
    });
  },

  async submitOtp(args: {
    reference: string;
    otp: string;
  }): Promise<PaystackChargeData> {
    return call<PaystackChargeData>("/charge/submit_otp", {
      method: "POST",
      body: JSON.stringify({ reference: args.reference, otp: args.otp }),
    });
  },

  async getSubscription(code: string): Promise<{
    subscription_code: string;
    email_token: string;
    status: string;
  }> {
    return call<{
      subscription_code: string;
      email_token: string;
      status: string;
    }>(`/subscription/${encodeURIComponent(code)}`);
  },

  // Cancel a subscription (used when a studio switches plan/cadence).
  async disableSubscription(args: {
    code: string;
    token: string;
  }): Promise<unknown> {
    return call<unknown>("/subscription/disable", {
      method: "POST",
      body: JSON.stringify({ code: args.code, token: args.token }),
    });
  },

  // ---- Subaccounts (per-studio split settlement) ----

  async listMobileMoneyBanks(): Promise<PaystackBank[]> {
    return call<PaystackBank[]>("/bank?currency=GHS&type=mobile_money");
  },

  // Regular banks for GHS settlement (excludes mobile money).
  async listBanks(): Promise<PaystackBank[]> {
    const banks = await call<PaystackBank[]>("/bank?currency=GHS");
    return banks.filter((b) => b.type !== "mobile_money");
  },

  // Resolve an account number to its registered name (bank or mobile money).
  async resolveAccount(args: {
    accountNumber: string;
    bankCode: string;
  }): Promise<{ account_number: string; account_name: string }> {
    return call<{ account_number: string; account_name: string }>(
      `/bank/resolve?account_number=${encodeURIComponent(
        args.accountNumber,
      )}&bank_code=${encodeURIComponent(args.bankCode)}`,
    );
  },

  /**
   * Payouts Paystack has made (or is about to make) from a subaccount to the
   * studio's own bank or Mobile Money account. Amounts are in pesewas, after
   * Paystack's fees.
   */
  async listSettlements(
    subaccount: string,
    perPage = 50,
  ): Promise<PaystackSettlement[]> {
    return call<PaystackSettlement[]>(
      `/settlement?subaccount=${encodeURIComponent(subaccount)}&perPage=${perPage}`,
    );
  },

  async createSubaccount(args: {
    businessName: string;
    settlementBank: string; // momo provider bank code
    accountNumber: string; // momo number
    percentageCharge: number; // platform's cut
    primaryContactEmail?: string;
  }): Promise<{ subaccount_code: string }> {
    return call<{ subaccount_code: string }>("/subaccount", {
      method: "POST",
      body: JSON.stringify({
        business_name: args.businessName,
        settlement_bank: args.settlementBank,
        account_number: args.accountNumber,
        percentage_charge: args.percentageCharge,
        ...(args.primaryContactEmail
          ? { primary_contact_email: args.primaryContactEmail }
          : {}),
      }),
    });
  },

  async updateSubaccount(
    code: string,
    args: {
      businessName?: string;
      settlementBank?: string;
      accountNumber?: string;
      percentageCharge?: number;
    },
  ): Promise<{ subaccount_code: string }> {
    return call<{ subaccount_code: string }>(
      `/subaccount/${encodeURIComponent(code)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          ...(args.businessName ? { business_name: args.businessName } : {}),
          ...(args.settlementBank
            ? { settlement_bank: args.settlementBank }
            : {}),
          ...(args.accountNumber ? { account_number: args.accountNumber } : {}),
          ...(args.percentageCharge !== undefined
            ? { percentage_charge: args.percentageCharge }
            : {}),
        }),
      },
    );
  },
};
