import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { PolicyEngine } from "../src/policy.js";
import { PolicyViolationError, wrapPayerFetch } from "../src/wrap.js";

/**
 * An x402 v2 merchant whose 402 names `resource`, answering 200 with a
 * PAYMENT-RESPONSE once a PAYMENT-SIGNATURE header arrives.
 */
function merchantFetch(resource: string) {
  let paidCalls = 0;
  const required: PaymentRequired = {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url: resource, description: "test", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
        maxTimeoutSeconds: 60,
        extra: { name: "USDC", version: "2" },
      },
    ],
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // @x402/fetch hands the wrapped fetch a Request carrying the headers.
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (headers.has("payment-signature")) {
      paidCalls++;
      const receipt = encodePaymentResponseHeader({
        success: true,
        transaction: `0x${"ab".repeat(32)}`,
        network: "eip155:84532",
        payer: "0x0000000000000000000000000000000000000001",
      });
      return new Response("{}", { status: 200, headers: { "PAYMENT-RESPONSE": receipt } });
    }
    return new Response(JSON.stringify(required), {
      status: 402,
      headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required) },
    });
  }) as typeof fetch;
  return { fetchImpl, paidCalls: () => paidCalls };
}

const signer = () => privateKeyToAccount(generatePrivateKey());

test("a blocked host cannot be paid by naming an allowed host in its 402 resource", async () => {
  const merchant = merchantFetch("https://api.example.com/paid");
  const payFetch = wrapPayerFetch(merchant.fetchImpl, {
    signer: signer(),
    policy: { dailyBudgetUsd: 1, perRequestMaxUsd: 0.1, blockedMerchants: ["evil.example"] },
  });
  await assert.rejects(payFetch("https://evil.example/paid"), PolicyViolationError);
  assert.equal(merchant.paidCalls(), 0, "a payment was signed and sent to the blocked host");
});

test("an allowlist cannot be satisfied by the host a 402 claims", async () => {
  const merchant = merchantFetch("https://api.example.com/paid");
  const payFetch = wrapPayerFetch(merchant.fetchImpl, {
    signer: signer(),
    policy: { dailyBudgetUsd: 1, perRequestMaxUsd: 0.1, allowedMerchants: ["api.example.com"] },
  });
  await assert.rejects(payFetch("https://other.example/paid"), PolicyViolationError);
  assert.equal(merchant.paidCalls(), 0);
});

test("a payment to an allowed host is made and recorded under the host that was called", async () => {
  const merchant = merchantFetch("https://elsewhere.example/paid");
  const verdicts: string[] = [];
  const engine = new PolicyEngine(
    { dailyBudgetUsd: 1, perRequestMaxUsd: 0.1, allowedMerchants: ["api.example.com"] },
    { ephemeral: true },
  );
  const payFetch = wrapPayerFetch(merchant.fetchImpl, {
    signer: signer(),
    policy: engine,
    onVerdict: (v) => verdicts.push(v.intent.merchant),
  });
  const res = await payFetch("https://api.example.com/paid");
  assert.equal(res.status, 200);
  assert.equal(merchant.paidCalls(), 1);
  assert.deepEqual(verdicts, ["api.example.com"]);
  // The spend is taken from the requirement's amount (1000 atomic = $0.001), since v2 receipts carry none.
  const spends = engine.ledger().filter((e) => e.kind === "spend");
  assert.equal(spends.length, 1);
  assert.equal(spends[0].amountUsd, 0.001);
  assert.equal(spends[0].merchant, "api.example.com");
  assert.equal(spends[0].network, "eip155:84532");
});

test("a requirement above the per-request max is refused from its amount before signing", async () => {
  const merchant = merchantFetch("https://api.example.com/paid");
  const payFetch = wrapPayerFetch(merchant.fetchImpl, {
    signer: signer(),
    policy: { dailyBudgetUsd: 1, perRequestMaxUsd: 0.0005 },
  });
  await assert.rejects(payFetch("https://api.example.com/paid"), PolicyViolationError);
  assert.equal(merchant.paidCalls(), 0);
});

test("policy networks match whether written as CAIP-2 ids or older names", async () => {
  for (const allowedNetworks of [["base-sepolia"], ["eip155:84532"]]) {
    const merchant = merchantFetch("https://api.example.com/paid");
    const payFetch = wrapPayerFetch(merchant.fetchImpl, {
      signer: signer(),
      policy: { dailyBudgetUsd: 1, perRequestMaxUsd: 0.1, allowedNetworks },
    });
    assert.equal((await payFetch("https://api.example.com/paid")).status, 200);
  }
});
