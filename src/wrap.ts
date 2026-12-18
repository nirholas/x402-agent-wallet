import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import type { ClientSvmSigner } from "@x402/svm";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { PolicyEngine, railOf, type PolicyVerdict, type WalletPolicy } from "./policy.js";

/**
 * wrapPayerFetch — client-side enforcement of a WalletPolicy on any x402-paying
 * fetch (x402 v2, on the official `@x402/fetch` client). This is the half of
 * the wallet that matters: the policy check runs in the client's
 * `onBeforePaymentCreation` hook, after a requirement is chosen and before it
 * is signed, so a disallowed payment is never signed. No refund to chase, no
 * on-chain footprint, no trust in a remote daemon.
 *
 *   fetch → 402 → choose rail → POLICY CHECK → sign & retry → 200
 *                                    │
 *                                    └── PolicyViolationError (nothing was signed)
 *
 * The 402 offers both rails; the wrapper picks one your signer can actually use,
 * subject to `policy.allowedRails`, then evaluates the spend from the chosen
 * requirement's `amount` (v2 receipts carry no amount, so the check cannot wait
 * for the receipt). Settled spends are recorded in the engine's ledger only when
 * the 200 carries a successful `PAYMENT-RESPONSE`, so budgets track reality
 * rather than intent.
 */

export class PolicyViolationError extends Error {
  constructor(public readonly verdict: PolicyVerdict) {
    super(`Payment blocked by wallet policy: ${verdict.reason}`);
    this.name = "PolicyViolationError";
  }
}

/** Raised when the merchant offers no rail this wallet can pay on. */
export class NoUsableRailError extends Error {
  constructor(public readonly offered: string[]) {
    super(`Merchant offered no rail this wallet can pay on. Offered: ${offered.join(", ") || "nothing"}`);
    this.name = "NoUsableRailError";
  }
}

/** Signers for the two rails. Pass whichever the wallet holds. */
export interface PayerSigners {
  /** EVM signer for Base, e.g. a viem `privateKeyToAccount(key)`. */
  evm?: ClientEvmSigner;
  /** Solana signer, e.g. `await createKeyPairSignerFromBytes(secret)` from `@solana/kit`. */
  svm?: ClientSvmSigner;
}

export interface WrapPayerFetchOptions {
  /**
   * Wallet that signs x402 payments: an EVM signer (a viem account), or
   * `{ evm, svm }` to pay on whichever rail the merchant offers.
   */
  signer: ClientEvmSigner | PayerSigners;
  /** Policy to enforce, or a pre-built PolicyEngine (shares its ledger). */
  policy: WalletPolicy | PolicyEngine;
  /** Called with every verdict — allowed or not. Useful for audit logs. */
  onVerdict?: (verdict: PolicyVerdict) => void;
  /**
   * Rails this wallet may sign for. Defaults to the rails it has a signer for.
   */
  rails?: ("evm" | "solana")[];
}

export function wrapPayerFetch(
  baseFetch: typeof globalThis.fetch,
  options: WrapPayerFetchOptions,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const engine =
    options.policy instanceof PolicyEngine
      ? options.policy
      : new PolicyEngine(options.policy, { ephemeral: true });

  const signers: PayerSigners = isPayerSigners(options.signer) ? options.signer : { evm: options.signer };
  const signerRails: ("evm" | "solana")[] =
    options.rails ?? [...(signers.evm ? (["evm"] as const) : []), ...(signers.svm ? (["solana"] as const) : [])];

  const usable = (requirement: PaymentRequirements): boolean => {
    const rail = railOf(requirement.network);
    return signerRails.includes(rail) && engine.railAllowed(rail);
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const merchant = merchantOf(input);
    let offered: PaymentRequired | undefined;
    let denied: PolicyVerdict | undefined;
    let approved: { verdict: PolicyVerdict; requirement: PaymentRequirements; resource?: string } | undefined;

    // One client per call, so concurrent calls never share selection state.
    const client = new x402Client((_version, requirements) =>
      preferred(requirements, engine.policy.preferRail),
    );
    if (signers.evm && signerRails.includes("evm")) client.register("eip155:*", new ExactEvmScheme(signers.evm));
    if (signers.svm && signerRails.includes("solana")) client.register("solana:*", new ExactSvmScheme(signers.svm));

    // Only rails this wallet can sign for and the policy permits.
    client.registerPolicy((_version, requirements) => requirements.filter(usable));

    // The per-request cap is the policy's own (checked below against the chosen
    // requirement's amount), so the SDK's default $1 cap must not pre-empt the
    // verdict. Default assets (USDC) only, as before.
    client.setSpendControls({ maxAmountPerPayment: false });

    client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
      const amountUsd = Number(selectedRequirements.amount) / 1e6;
      const verdict = engine.check({
        merchant,
        amountUsd,
        resource: paymentRequired.resource?.url,
        network: selectedRequirements.network,
        rail: railOf(selectedRequirements.network),
      });
      options.onVerdict?.(verdict);
      if (!verdict.allowed) {
        denied = verdict;
        return { abort: true, reason: verdict.reason };
      }
      // Belt and braces: never sign more than the per-request max, even if the
      // policy check above had a bug.
      const capAtomic = BigInt(Math.round(engine.policy.perRequestMaxUsd * 1e6));
      if (BigInt(selectedRequirements.amount) > capAtomic) {
        return { abort: true, reason: `amount ${selectedRequirements.amount} exceeds the per-request max` };
      }
      approved = { verdict, requirement: selectedRequirements, resource: paymentRequired.resource?.url };
    });

    // See the 402 the merchant sent, to report which rails it offered.
    const observingFetch = (async (req: RequestInfo | URL, reqInit?: RequestInit) => {
      const response = await baseFetch(req, reqInit);
      const header = response.status === 402 ? response.headers.get("PAYMENT-REQUIRED") : null;
      if (header) {
        try {
          offered = decodePaymentRequiredHeader(header);
        } catch {
          // not an x402 v2 challenge; the client reports it
        }
      }
      return response;
    }) as typeof globalThis.fetch;

    let response: Response;
    try {
      response = await wrapFetchWithPayment(observingFetch, client)(input, init);
    } catch (err) {
      if (denied) throw new PolicyViolationError(denied);
      if (offered && !offered.accepts.some(usable)) {
        throw new NoUsableRailError(offered.accepts.map((a) => a.network));
      }
      throw err;
    }

    if (approved && response.ok && settled(response)) {
      engine.recordSpend({
        merchant,
        amountUsd: Number(approved.requirement.amount) / 1e6,
        resource: approved.resource,
        network: approved.requirement.network,
        rail: railOf(approved.requirement.network),
        verdictId: approved.verdict.verdictId,
      });
    }
    return response;
  };
}

/** True when the response carries a successful x402 v2 settlement receipt. */
function settled(response: Response): boolean {
  const header = response.headers.get("PAYMENT-RESPONSE");
  if (!header) return false;
  try {
    return decodePaymentResponseHeader(header).success !== false;
  } catch {
    return false;
  }
}

/** Order by the policy's rail preference; otherwise keep the merchant's order. */
function preferred(accepts: PaymentRequirements[], prefer?: "evm" | "solana"): PaymentRequirements {
  if (!prefer) return accepts[0];
  return accepts.find((a) => railOf(a.network) === prefer) ?? accepts[0];
}

function isPayerSigners(signer: ClientEvmSigner | PayerSigners): signer is PayerSigners {
  return typeof signer === "object" && signer !== null && ("evm" in signer || "svm" in signer) && !("address" in signer);
}

/**
 * The host being paid is the host the agent called. The 402 body is written by
 * the merchant, so its `resource` field must not decide which allowlist,
 * blocklist or per-merchant cap applies: a blocked host could otherwise name an
 * allowed one and be paid.
 */
function merchantOf(input: RequestInfo | URL): string {
  try {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(url).host;
  } catch {
    return "unknown";
  }
}
