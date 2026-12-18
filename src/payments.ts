// Dual-rail x402 v2 paywall — USDC on Base (EVM) *and* USDC on Solana (SVM).
//
// Identical in shape across every repo in the x402 Suite. One middleware,
// `paywall(routePrices)`, that:
//
//   1. Answers an unpaid request with `402`: the x402 v2 `PaymentRequired`
//      object goes out base64-encoded in the `PAYMENT-REQUIRED` header and as
//      the JSON body. Its `accepts` array holds BOTH rails (CAIP-2 networks), so
//      the client picks whichever wallet it has.
//   2. On a retry carrying `PAYMENT-SIGNATURE`, matches the payload's
//      `accepted` requirement and verifies it with the facilitator.
//   3. By default runs the route first and settles only if it answered below
//      400 (the v2 "authorization" flow), so a buyer is never charged for an
//      error. The settlement receipt (`SettleResponse`: success, transaction,
//      network, payer) goes back in `PAYMENT-RESPONSE`. A route can instead
//      settle before its handler runs (`{ price, settleFirst: true }`) when the
//      handler needs the transaction hash or must know funds moved before acting.
//
// Protocol details (headers, CAIP-2, asset addresses, the Solana fee payer, the
// Bazaar extension, one facilitator for both rails) live in `./x402.ts`, built
// on the official `@x402/*` packages.
//
// If a rail is misconfigured (no payTo) or the facilitator cannot settle it, it
// is omitted from `accepts` and logged, rather than crashing the server.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO, facilitatorUrl } from "./x402.js";

export interface PaywallOptions {
  /** Human name of this service, used in the 402 `resource.description`. */
  service: string;
  /** Absolute base URL used to build the `resource` field. */
  baseUrl?: string;
  /** Per-route human description shown in the 402 challenge, keyed like `routePrices`. */
  descriptions?: Record<string, string>;
  /**
   * Per-route input/output schemas, keyed exactly like `routePrices`. Each is
   * published in the 402 challenge as the x402 v2 Bazaar discovery extension
   * (`extensions.bazaar`).
   */
  schemas?: Record<string, RouteSchema>;
  /**
   * Per-route request checks, keyed exactly like `routePrices`. Run once a
   * payment header is present and before it is verified or settled; return a
   * response to reject a request that could never be served, so the buyer is
   * not charged for it. An unpaid request still gets the 402 challenge.
   */
  validators?: Record<string, (req: Request) => { status: number; body: unknown } | null>;
}

/** Payment attached to the request once it verifies. */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  /** CAIP-2 network id, e.g. `eip155:84532`. */
  network: string;
  /**
   * Base tx hash or Solana transaction signature. Set before the handler runs
   * only on settle-first routes; on the default flow the payment settles after
   * the handler answers, so this is `null` inside the handler and the hash is
   * returned in the `PAYMENT-RESPONSE` header.
   */
  transaction: string | null;
  payer: string | null;
  /** Amount charged, in USDC atomic units (6 decimals). */
  amount: string;
  /** USDC contract address (Base) or SPL mint (Solana). */
  asset: string;
  resource: string;
}

/** Read the payment for the current request inside a paid handler. */
export function paymentReceipt(res: Response): PaymentReceipt | null {
  return (res.locals?.x402 as PaymentReceipt | undefined) ?? null;
}

export interface RailInfo {
  rail: "evm" | "solana";
  /** CAIP-2 network id. */
  network: string;
  payTo: string;
  facilitator: string;
}

/** A priced route. `settleFirst` settles before the handler runs (see top of file). */
export interface PricedRoute {
  price: string;
  settleFirst?: boolean;
}

/**
 * `"GET /products"` → `"$0.002"`. Keys are `<METHOD> <path>`; the path may use
 * `:param` for a single segment, `*` for a single segment, or a trailing `**`
 * for the rest — so `"GET /receipt/:txHash"` prices every receipt lookup.
 */
export type RoutePrices = Record<string, string | PricedRoute>;

/**
 * The x402 Bazaar schema for one paid route: how to call it, and what the 200
 * body looks like. Published in the 402 challenge (`extensions.bazaar`) so an
 * agent can construct a valid request straight from it, without fetching
 * `openapi.json` first. Generated into `schemas.ts` from the OpenAPI document
 * so spec and runtime cannot drift.
 */
export interface RouteSchema {
  /** `{ type: "http", method, queryParams | bodyType + bodyFields, pathParams? }`. */
  input: Record<string, unknown>;
  /** JSON Schema of the 200 response body. */
  output: Record<string, unknown>;
}

/**
 * Match a `<METHOD> <path>` route key against a live request.
 * `:param` and `*` each match exactly one segment; `**` matches the remainder.
 */
export function routeMatches(pattern: string, method: string, path: string): boolean {
  const [patternMethod, ...rest] = pattern.trim().split(/\s+/);
  if (patternMethod !== "*" && patternMethod.toUpperCase() !== method.toUpperCase()) return false;
  const want = (rest.join(" ") || "/").split("/").filter(Boolean);
  const got = path.split("/").filter(Boolean);
  for (let i = 0; i < want.length; i++) {
    const segment = want[i];
    if (segment === "**") return true;
    if (i >= got.length) return false;
    if (segment === "*" || segment.startsWith(":")) continue;
    if (segment !== got[i]) return false;
  }
  return want.length === got.length;
}

/** Which rails this process advertises (configured, and settled by the facilitator once it answered). */
export function activeRails(): RailInfo[] {
  return x402.rails().map((r) => ({
    rail: r.rail,
    network: r.network,
    payTo: r.payTo,
    facilitator: x402.facilitatorUrl(),
  }));
}

/** True when either rail still pays the suite's default receive address. */
export function usingSuiteDefaultPayTo(): boolean {
  return x402
    .configuredRailList()
    .some((r) => r.payTo === (r.rail === "evm" ? x402.DEFAULT_EVM_PAY_TO : x402.DEFAULT_SOLANA_PAY_TO));
}

function resourceUrl(req: Request, baseUrl?: string): string {
  if (baseUrl) return `${baseUrl.replace(/\/+$/, "")}${req.path}`;
  const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}${req.path}`;
}

function normalize(spec: string | PricedRoute): PricedRoute {
  return typeof spec === "string" ? { price: spec } : spec;
}

/**
 * Express middleware. Routes absent from `routePrices` stay free.
 *
 *   app.use(paywall({ "GET /products": "$0.002" }, { service: "x402-grocery" }));
 *
 * A handler that creates something before answering can undo it if the
 * payment then fails to settle: set `res.locals.x402Rollback = () => …`.
 */
export function paywall(routePrices: RoutePrices, opts: PaywallOptions): RequestHandler {
  const routes = Object.entries(routePrices).map(([key, spec]) => [key, normalize(spec)] as const);

  return async function paywallMiddleware(req: Request, res: Response, next: NextFunction) {
    const match = routes.find(([pattern]) => routeMatches(pattern, req.method, req.path));
    if (!match) return next(); // free route
    const [key, spec] = match;

    // Browsers may read the challenge and the receipt.
    res.setHeader("Access-Control-Expose-Headers", x402.X402_CORS.exposeHeaders.join(", "));

    const resource = resourceUrl(req, opts.baseUrl ?? process.env.PUBLIC_BASE_URL);

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await x402.buildAccepts({ price: spec.price, maxTimeoutSeconds: 60 });
    } catch (err) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: `could not reach the facilitator: ${(err as Error).message}`,
      });
      return;
    }
    if (accepts.length === 0) {
      res.status(500).json({
        error: "no_payment_rail",
        message:
          "No payment rail is configured or settled by the facilitator. Set PAY_TO_ADDRESS and/or SOLANA_PAY_TO_ADDRESS, and check FACILITATOR_URL.",
      });
      return;
    }

    const extensions = x402.bazaarExtension(opts.schemas?.[key]);
    const challenge = async (error: string) =>
      x402.sendPaymentRequired(
        res,
        await x402.paymentRequired(
          accepts,
          {
            url: resource,
            description: opts.descriptions?.[key] ?? `${opts.service} — ${key}`,
            serviceName: opts.service,
          },
          error,
          extensions,
        ),
      );

    const payment = x402.readPayment(req);
    if (payment.status === "none") return challenge("PAYMENT-SIGNATURE header is required");
    if (payment.status === "invalid") return challenge(payment.error);

    // ---- Pick the requirement matching the rail the client chose ----
    const requirement = x402.matchRequirement(accepts, payment.payload);
    if (!requirement) {
      const { scheme, network } = payment.payload.accepted;
      return challenge(`unsupported rail: this endpoint does not accept ${scheme} on ${network}; see accepts[]`);
    }

    // ---- Reject requests the handler would refuse, before the payment is even verified ----
    const rejection = opts.validators?.[key]?.(req);
    if (rejection) {
      res.status(rejection.status).json(rejection.body);
      return;
    }

    // ---- Verify ----
    let payer: string | null;
    try {
      const verification = await x402.verifyPayment(payment.payload, requirement);
      if (!verification.isValid) {
        return challenge(`payment rejected: ${verification.invalidReason ?? "unknown reason"}`);
      }
      payer = verification.payer ?? null;
    } catch (err) {
      res.status(502).json({
        error: "facilitator_unreachable",
        message: `could not verify payment: ${(err as Error).message}`,
      });
      return;
    }

    const receipt: PaymentReceipt = {
      success: true,
      rail: x402.isSolana(requirement.network) ? "solana" : "evm",
      network: requirement.network,
      transaction: null,
      payer,
      amount: requirement.amount,
      asset: requirement.asset,
      resource,
    };

    if (spec.settleFirst) {
      // ---- Settle, then hand off to the route ----
      try {
        const settlement = await x402.settlePayment(payment.payload, requirement);
        if (!settlement.success) {
          return challenge(`settlement failed: ${settlement.errorReason ?? "unknown reason"}`);
        }
        receipt.transaction = settlement.transaction || null;
        receipt.payer = settlement.payer ?? receipt.payer;
        x402.setPaymentResponse(res, settlement);
      } catch (err) {
        res.status(502).json({
          error: "settlement_error",
          message: `could not settle payment: ${(err as Error).message}`,
        });
        return;
      }
      res.locals.x402 = receipt;
      return next();
    }

    // ---- Run the route; settle only if it answered below 400 ----
    res.locals.x402 = receipt;
    x402.settleOnSuccess(res, payment.payload, requirement, {
      onSettled: (settlement) => {
        receipt.transaction = settlement.transaction || null;
        receipt.payer = settlement.payer ?? receipt.payer;
      },
      onNotSettled: async () => {
        const rollback = res.locals.x402Rollback as (() => unknown) | undefined;
        if (rollback) await rollback();
      },
    });
    next();
  };
}

/**
 * Mount the Solana checkout helpers at `/api/x402-checkout`.
 *
 * Phantom can only sign *serialized transactions*, so something has to build the
 * SPL transfer the buyer signs. These two actions do that:
 *
 *   POST /api/x402-checkout?action=prepare  → unsigned tx (base64) for the accept
 *   POST /api/x402-checkout?action=encode   → wraps the signed tx into the payment header
 *
 * EVM clients never need this — they sign EIP-3009 typed data locally.
 *
 * Provided by `@three-ws/x402-payment-modal/server/express`. If that package or
 * its optional `@solana/web3.js` peer is unavailable, the mount is skipped with a
 * log line and the Solana rail simply degrades to "bring your own transaction".
 */
export async function mountSolanaCheckout(app: {
  use: (path: string, handler: RequestHandler) => unknown;
}): Promise<boolean> {
  try {
    // Non-literal specifier: the import stays optional at type-check time too,
    // so the repo compiles even without the (JS-only) package installed.
    const specifier = "@three-ws/x402-payment-modal/server/express";
    const mod = (await import(specifier)) as {
      x402CheckoutRouter: (opts: Record<string, unknown>) => RequestHandler;
    };
    app.use(
      "/api/x402-checkout",
      mod.x402CheckoutRouter({
        rpcUrl: process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
        devnetRpcUrl: process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com",
      }),
    );
    return true;
  } catch (err) {
    console.warn(`[x402] Solana checkout helper not mounted: ${(err as Error).message}`);
    return false;
  }
}
