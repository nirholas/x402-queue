# For AI agents

x402-queue is built agent-first: no signup, no API key, no SMS loop. Seeing the
wait is free, so an agent can watch a line indefinitely for nothing; it spends
once, when it decides to hold a place — and checking that place afterwards is
free forever.

## Discovery

Two machine-readable entry points, both free:

1. **`GET /.well-known/x402`** — the x402 manifest: the paid resource, its price,
   both `accepts` rails, output schema, plus every free route. This is the format
   indexed by [x402scan.com](https://x402scan.com), the x402 Bazaar, and
   [agentic.market](https://agentic.market).
2. **[`skill.md`](https://github.com/nirholas/x402-queue/blob/main/skill.md)**
   (repo root) — a prose+schema skill file (the agentres.dev pattern) an LLM can
   read directly to learn endpoints, prices, request shapes, and error codes.

Recommended agent bootstrap: fetch `/.well-known/x402`, feed `skill.md` into
context, read `GET /queues` (free), then join.

## Protocol version

This service speaks **x402 v2**. An unpaid request returns 402 with the
`PaymentRequired` object `{ x402Version: 2, error, resource, accepts: [...], extensions }`
in the base64 `PAYMENT-REQUIRED` header and as the JSON body. Networks are
CAIP-2 ids (`eip155:84532`, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`), and
`extensions.bazaar` says how to call the route (`info.input`) and what comes
back (`info.output`), generated from `openapi.json` so the two can never drift.

v1 clients (`x402-fetch`, `x402-axios` 1.x) send an `X-PAYMENT` header with a
v1 payload; this server answers that with a 402 asking for `PAYMENT-SIGNATURE`.
Use a v2 client such as `@x402/fetch`.

## Why the artifact is a claim, not a promise

A queue is the classic "pay now, get served later" shape, which the x402 suite's
contract forbids: every paid route must return the thing you bought in the 200
body. This service resolves that by handing over **instruments**:

- a **signed position token** — proof of when you joined and what ETA you were
  quoted, tamper-evident in both directions;
- a **signed refund claim** — proof of what you are owed if that ETA is blown by
  more than the policy window, with its own `claimId` and `claimableAfter`.

Both are in your hands before the response closes. `POST /claim/:token` later is
just exercising an instrument you already hold, and it is free.

## Two payment rails

The paid route answers an unpaid request with a `402` whose `accepts` array holds
**both** rails. Your agent picks whichever it can settle:

| Rail | `network` | Asset | payTo | How the client signs |
|---|---|---|---|---|
| EVM | `eip155:84532` Base Sepolia (default) / `eip155:8453` Base | USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (Base Sepolia) | `0x40252CFDF8B20Ed757D61ff157719F33Ec332402` | EIP-3009 `transferWithAuthorization` — pure client-side signature |
| Solana | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` Devnet (default) / `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` mainnet | USDC `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (Devnet) | `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW` | SPL `transferChecked`, signed as a serialized transaction; `extra.feePayer` pays the SOL fee |

Solana follows the EVM side: Devnet next to Base Sepolia, mainnet next to Base
(`NETWORK=base`). One facilitator verifies and settles both rails:
`https://x402.org/facilitator` on testnets and `https://facilitator.payai.network`
on mainnet unless `FACILITATOR_URL` is set; a rail the facilitator cannot settle
is left out of `accepts`. The `PAYMENT-RESPONSE` receipt names the network the
payment actually settled on. Ignore the entry you can't pay; the server does not
care which one you choose.

Settlement is deferred until the handler returns `2xx`, so a join that fails
(`409 QUEUE_FULL`) costs your agent nothing.

## Paying

Any x402 v2 client works. With `@x402/fetch` (EVM rail):

```ts
import { decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(KEY)));
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch(`${BASE}/join`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ queue: "dining-room", name: "Agent Ada", party: 2 }),
});
const ticket = await res.json();                          // token + eta + refundClaim
const receipt = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!);

// everything after this is free
const pos = await fetch(ticket.positionUrl).then((r) => r.json());
```

The client handles the 402 → sign → retry loop automatically. Cap spend with
`client.onBeforePaymentCreation`, which sees `selectedRequirements.amount` before
anything is signed (see [`examples/mcp-tool.md`](https://github.com/nirholas/x402-queue/blob/main/examples/mcp-tool.md)).

On the **Solana rail**, register `ExactSvmScheme` from `@x402/svm/exact/client`
for `"solana:*"` on the same `x402Client`. By hand: pick the `accepts[]` entry
whose `network` starts with `solana:`, build an SPL `transferChecked` to its
`payTo` for `amount` atomic units of the `asset` mint (USDC, 6 decimals) with
`extra.feePayer` as fee payer, sign it, and send the base64 x402 v2
`PaymentPayload` in `PAYMENT-SIGNATURE`. Browser agents can reuse the checkout helper this
server mounts at `POST /api/x402-checkout?action=prepare` (build) and
`?action=encode` (wrap) — see
[`examples/agent-client.ts`](https://github.com/nirholas/x402-queue/blob/main/examples/agent-client.ts).

## What you get back (and should persist)

| Field | Why it matters |
|---|---|
| `token` | **the ticket** — a bearer credential; whoever holds it can check, claim, or leave |
| `ticketId` | canonical reference, and what the operator routes take |
| `eta.quotedAtJoin` | the promise the refund clock runs against |
| `refundClaim.claimableAfter` | when `POST /claim/:token` starts succeeding |
| `graceMinutes` | how long the holder has to appear once `status` turns `called` |
| `positionUrl` | a ready-made free status link, handy to hand to a human |
| `signature` | venue HMAC over the artifact — dispute evidence |
| `PAYMENT-RESPONSE` header | settlement receipt `{ success, transaction, network, payer }` — your proof of payment, on either rail |

Treat `token` like a ticket stub: it is a bearer credential, so keep it out of
shared transcripts.

## Polling policy

`GET /position/:token` is free and cheap. A sensible loop:

1. `GET /queues` → pick a queue where `acceptingJoins` and the ETA is acceptable.
2. `POST /join` → store `token`, `ticketId`, `graceMinutes`,
   `refundClaim.claimableAfter`.
3. `GET /position/:token` every 30–60 seconds, tightening as `eta.minutes`
   shrinks.
4. When `status` becomes `called`, surface it to the user **immediately** — the
   grace window is short and a no-show forfeits the hold.
5. If `refund.due` turns true, `POST /claim/:token`. It is idempotent, so retries
   are safe.

## Queue policy for agents

- On `409 QUEUE_FULL` or `409 QUEUE_CLOSED`, pick another queue from `/queues`
  rather than retrying.
- Joining is **not idempotent**: two `POST /join` calls take two places. Record
  `ticketId` before retrying a network failure.
- `POST /leave/:token` as soon as plans change — leaving before being called
  always returns the hold and shortens the line for everyone else.
- The refund rules are worth stating to a user before spending: served → refund,
  left → refund, venue missed the ETA → refund, called-and-absent → forfeit.

## MCP integration

Expose the service as Claude tools (`check_waits`, `join_queue`,
`check_position`, `claim_refund`, `leave_queue`) with the wrapper in
[`examples/mcp-tool.md`](https://github.com/nirholas/x402-queue/blob/main/examples/mcp-tool.md),
including a `claude_desktop_config.json` snippet and a polling loop that costs
nothing after the join.

## Listing your deployment

Running a public instance? Get discovered:

- **x402scan.com** — indexes services exposing `/.well-known/x402`; submit your
  base URL.
- **x402 Bazaar** — the facilitator-side discovery list; keep the manifest's
  resource description and output schema accurate so listings are useful.
- **agentic.market** — agent-service marketplace; list the base URL and point at
  `skill.md`.

Set `PUBLIC_BASE_URL` so `positionUrl` resolves to your public origin, and keep
the manifest served over HTTPS — indexers and agents will refuse plaintext
payment endpoints.

## Contact

**nichxbt@gmail.com**
