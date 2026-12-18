import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";

/**
 * A paid /policy-check the handler would refuse with a 400 must never reach the
 * facilitator's /settle. The daemon runs as a child process against a local
 * x402 v2 facilitator that approves every payment and counts settlements.
 */

let facilitator: Server;
let child: ChildProcess;
let base = "";
let settled = 0;
let scratch = "";

const PAYER = "0x1111111111111111111111111111111111111111";
const SOLANA_FEE_PAYER = "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5";
/** Built in `before` from the daemon's own 402: x402 v2 echoes the accepted requirement. */
let PAYMENT = "";
const PAYLOAD = {
  signature: `0x${"11".repeat(65)}`,
  authorization: {
    from: PAYER,
    to: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
    value: "1000",
    validAfter: "0",
    validBefore: "99999999999",
    nonce: `0x${"22".repeat(32)}`,
  },
};

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "x402-agent-wallet-test-"));
  facilitator = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/supported")) {
        res.end(
          JSON.stringify({
            kinds: [
              { x402Version: 2, scheme: "exact", network: "eip155:84532" },
              {
                x402Version: 2,
                scheme: "exact",
                network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
                extra: { feePayer: SOLANA_FEE_PAYER },
              },
            ],
            extensions: [],
            signers: {},
          }),
        );
      } else if (req.url?.endsWith("/verify")) {
        res.end(JSON.stringify({ isValid: true, payer: PAYER }));
      } else if (req.url?.endsWith("/settle")) {
        settled++;
        res.end(
          JSON.stringify({ success: true, network: "eip155:84532", transaction: `0x${"33".repeat(32)}`, payer: PAYER }),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise<void>((r) => facilitator.listen(0, "127.0.0.1", r));
  const facilitatorUrl = `http://127.0.0.1:${(facilitator.address() as AddressInfo).port}`;

  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      FACILITATOR_URL: facilitatorUrl,
      NETWORK: "base-sepolia",
      PAY_TO_ADDRESS: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
      LEDGER_FILE: join(scratch, "ledger.json"),
    },
    stdio: "ignore",
  });
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    try {
      up = (await fetch(`${base}/health`)).ok;
    } catch {
      // server not listening yet
    }
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) throw new Error("server did not start");

  const challenge = await fetch(`${base}/policy-check`, { method: "POST" });
  const required = decodePaymentRequiredHeader(challenge.headers.get("PAYMENT-REQUIRED") ?? "");
  const accepted = required.accepts.find((a) => a.network === "eip155:84532");
  assert.ok(accepted, "the 402 offers Base Sepolia");
  PAYMENT = Buffer.from(
    JSON.stringify({ x402Version: 2, resource: required.resource, accepted, payload: PAYLOAD }),
  ).toString("base64");
});

after(async () => {
  child.kill();
  await new Promise<void>((r) => facilitator.close(() => r()));
  rmSync(scratch, { recursive: true, force: true });
});

async function paidCheck(body: unknown) {
  settled = 0;
  const res = await fetch(`${base}/policy-check`, {
    method: "POST",
    headers: { "payment-signature": PAYMENT, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test("an unpaid /policy-check with no body still gets the 402 challenge", async () => {
  const res = await fetch(`${base}/policy-check`, { method: "POST" });
  assert.equal(res.status, 402);
  const required = decodePaymentRequiredHeader(res.headers.get("PAYMENT-REQUIRED") ?? "");
  assert.equal(required.x402Version, 2);
});

test("an x402 v1 X-PAYMENT header gets a 402 asking for PAYMENT-SIGNATURE, and nothing settles", async () => {
  settled = 0;
  const res = await fetch(`${base}/policy-check`, {
    method: "POST",
    headers: { "x-payment": "e30=", "content-type": "application/json" },
    body: JSON.stringify({ merchant: "api.example.com", amountUsd: 0.01 }),
  });
  assert.equal(res.status, 402);
  assert.match(((await res.json()) as { error: string }).error, /PAYMENT-SIGNATURE/);
  assert.equal(settled, 0);
});

const bad: Array<[string, unknown]> = [
  ["no merchant", { amountUsd: 0.01 }],
  ["a non-string merchant", { merchant: 5, amountUsd: 0.01 }],
  ["an empty merchant", { merchant: "  ", amountUsd: 0.01 }],
  ["a string amount", { merchant: "api.example.com", amountUsd: "0.01" }],
  ["a negative amount", { merchant: "api.example.com", amountUsd: -1 }],
  ["an unknown rail", { merchant: "api.example.com", amountUsd: 0.01, rail: "bitcoin" }],
  ["a non-string network", { merchant: "api.example.com", amountUsd: 0.01, network: 7 }],
  ["a non-string approvalRef", { merchant: "api.example.com", amountUsd: 0.01, approvalRef: { ok: true } }],
];

for (const [name, body] of bad) {
  test(`a paid /policy-check with ${name} is answered 400 and never settled`, async () => {
    const { status, body: out } = await paidCheck(body);
    assert.equal(status, 400);
    assert.equal(out.error, "BAD_REQUEST");
    assert.equal(settled, 0, "the payment was settled for a request that could not be served");
  });
}

test("a valid paid /policy-check settles and returns a signed verdict", async () => {
  const { status, body } = await paidCheck({ merchant: "api.example.com", amountUsd: 0.01 });
  assert.equal(status, 200);
  assert.equal(settled, 1);
  assert.equal(body.verdict.payload.allowed, true);
  assert.equal(body.verdict.algorithm, "HMAC-SHA256");
});

test("a denied verdict is still a paid 200", async () => {
  const { status, body } = await paidCheck({ merchant: "evil.example", amountUsd: 0.01 });
  assert.equal(status, 200);
  assert.equal(settled, 1);
  assert.equal(body.verdict.payload.allowed, false);
});
