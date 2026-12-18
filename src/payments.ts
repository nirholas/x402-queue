/**
 * Dual-rail x402 v2 paywall — USDC on Base (EVM) **and** Solana (SVM).
 *
 * A 402 challenge from this middleware advertises BOTH rails in `accepts`;
 * the client picks whichever it can pay with. One facilitator verifies and
 * settles both rails (x402.org on testnets, PayAI on mainnet, or
 * `FACILITATOR_URL`); a rail it cannot settle is left out of the challenge.
 * The protocol details (headers, CAIP-2 networks, USDC addresses, the Solana
 * fee payer, the Bazaar extension) live in `./x402.ts`, built on the official
 * `@x402/*` packages.
 *
 * Flow:
 *   1. No `PAYMENT-SIGNATURE` header -> 402 with the x402 v2 `PaymentRequired`
 *      object in `PAYMENT-REQUIRED` (base64) and as the JSON body
 *   2. `PAYMENT-SIGNATURE` present   -> decode, match the requirement it
 *      accepted, verify with the facilitator (no funds move)
 *   3. verified                      -> run the route handler
 *   4. handler answers < 400         -> settle, attach `PAYMENT-RESPONSE`, send body
 *      handler answers >= 400        -> never settle (the payer is not charged)
 *
 * Why settle after the handler, and how the hold stays safe
 * ---------------------------------------------------------
 * The paid handler commits state (a held place, seat or slot) and returns the
 * artifact in the 200 body. It does not need the settled transaction hash, and
 * settling first would charge buyers for requests the handler rejects (bad
 * body, unknown id, nothing left to hold). So this paywall uses the x402 v2
 * default order: verify → handler → settle. The handler registers
 * `res.locals.x402Rollback` right after it commits; that rollback is wired to
 * `onNotSettled`, so if settlement fails (or the handler ends up answering
 * >= 400 after committing) the hold is released before the buyer gets the 402,
 * and nothing is left half-done.
 */

import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

export {
  DEFAULT_EVM_PAY_TO,
  DEFAULT_SOLANA_PAY_TO,
  facilitatorUrl,
  rails,
  type Rail,
} from "./x402.js";

/** True when the operator has not set their own receive addresses. */
export const USING_DEFAULT_PAY_TO = x402.usingDefaultPayTo();

/**
 * Solana **mainnet** RPC for the browser checkout helper (it builds the SPL
 * transfer the buyer signs). The helper picks the RPC by the accepted network:
 * a Devnet payment uses `SOLANA_DEVNET_RPC_URL` (public Devnet RPC by default).
 */
export const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

/** One paid route: its price and what the buyer gets back. */
export interface PaidRoute {
  /** Human price string, e.g. "$0.01". Converted to USDC atomic units (6dp). */
  price: string;
  /** Shown in the 402 challenge and in discovery listings. */
  description: string;
  /**
   * Optional `{ input, output }` route schema (see `src/schemas.ts`), published
   * as the x402 v2 Bazaar discovery extension (`extensions.bazaar`).
   */
  outputSchema?: Record<string, unknown>;
}

/** Route map keyed by `"<METHOD> <path>"`; `:params` are supported. */
export type RouteMap = Record<string, PaidRoute>;

export interface PaywallOptions {
  /** Absolute base URL used to build the `resource` field of a challenge. */
  baseUrl?: string;
  /** Seconds a client has to produce a payment for a challenge. */
  maxTimeoutSeconds?: number;
}

/** Payment details handed to the route handler via `res.locals.x402`. */
export interface PaymentContext {
  rail: "evm" | "solana";
  /** CAIP-2 network id, e.g. `eip155:84532`. */
  network: string;
  /** Known after verify, before the handler runs. */
  payer?: string;
  /** USDC atomic units. */
  amount: string;
  /** USDC contract address / mint on `network`. */
  asset: string;
  /** Empty while the handler runs; filled in once the payment settles. */
  transaction?: string;
}

/**
 * Read the buyer's payment. x402 v2 clients send it in `PAYMENT-SIGNATURE`.
 *
 * The browser checkout on `public/index.html` uses
 * `@three-ws/x402-payment-modal` 1.2.x, which builds an x402 v2
 * `PaymentPayload` but still sends it in the old `X-PAYMENT` header (and reads
 * the receipt from `X-PAYMENT-RESPONSE`). So an `X-PAYMENT` header is accepted
 * only when it carries a v2 payload; a real v1 payload still gets the upgrade
 * error from `readPayment`.
 */
function readBuyerPayment(req: Request): x402.ReadPaymentResult & { legacyHeader?: boolean } {
  const legacy = req.header("x-payment");
  if (legacy && !req.header("payment-signature")) {
    try {
      const payload = decodePaymentSignatureHeader(legacy);
      if (payload?.x402Version === x402.X402_VERSION && payload.accepted && payload.payload) {
        return { status: "ok", payload, legacyHeader: true };
      }
    } catch {
      // not base64 JSON: fall through to the standard error
    }
  }
  return x402.readPayment(req);
}

interface CompiledRoute {
  method: string;
  regex: RegExp;
  route: PaidRoute;
}

function compile(key: string): Omit<CompiledRoute, "route"> {
  const [rawMethod, rawPath = "/"] = key.trim().split(/\s+/);
  const pattern = rawPath
    .split("/")
    .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return { method: rawMethod.toUpperCase(), regex: new RegExp(`^${pattern}/?$`) };
}

/** Build the `accepts` array for one route — one entry per active rail. */
export function buildAccepts(
  route: PaidRoute,
  opts: PaywallOptions = {},
): Promise<x402.PaymentRequirements[]> {
  return x402.buildAccepts({ price: route.price, maxTimeoutSeconds: opts.maxTimeoutSeconds ?? 300 });
}

/**
 * `src/schemas.ts` lists required body fields as `input.required`; the Bazaar
 * extension builder reads `bodyFieldsRequired` / `queryParamsRequired`.
 */
function bazaarFor(route: PaidRoute): Record<string, unknown> | undefined {
  const schema = route.outputSchema as
    | { input?: Record<string, unknown>; output?: Record<string, unknown> }
    | undefined;
  if (!schema) return undefined;
  const input = { ...(schema.input ?? {}) };
  if (Array.isArray(input.required)) {
    const isBody = ["POST", "PUT", "PATCH"].includes(String(input.method ?? "GET").toUpperCase());
    input[isBody ? "bodyFieldsRequired" : "queryParamsRequired"] ??= input.required;
  }
  // Returns `{ bazaar: … }`, ready to pass as the challenge's `extensions`.
  return x402.bazaarExtension({ input, output: schema.output });
}

/**
 * Express middleware enforcing dual-rail x402 payment on the given routes.
 * Routes not in the map pass straight through (free routes stay free).
 */
export function paywall(routes: RouteMap, opts: PaywallOptions = {}): RequestHandler {
  const compiled: CompiledRoute[] = Object.entries(routes).map(([key, route]) => ({
    ...compile(key),
    route,
  }));

  return async function x402Paywall(req: Request, res: Response, next: NextFunction) {
    const path = req.path;
    const match = compiled.find((c) => c.method === req.method.toUpperCase() && c.regex.test(path));
    if (!match) return next();

    // Let browser clients read the x402 v2 challenge and receipt headers.
    res.setHeader(
      "Access-Control-Expose-Headers",
      [...x402.X402_CORS.exposeHeaders, "X-PAYMENT-RESPONSE"].join(", "),
    );

    const base = opts.baseUrl || `${req.protocol}://${req.get("host") ?? "localhost"}`;
    const resource: x402.ResourceDescription = {
      url: `${base}${req.originalUrl.split("?")[0]}`,
      description: match.route.description,
      mimeType: "application/json",
    };

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await buildAccepts(match.route, opts);
    } catch (err) {
      res.status(503).json({
        error: "FACILITATOR_UNAVAILABLE",
        message: `x402 facilitator ${x402.facilitatorUrl()} unreachable: ${(err as Error).message}`,
      });
      return;
    }
    if (accepts.length === 0) {
      res.status(500).json({
        error: "NO_PAYMENT_RAIL",
        message:
          "No payment rail is available. Set PAY_TO_ADDRESS or SOLANA_PAY_TO_ADDRESS, and use a facilitator that settles the configured networks.",
      });
      return;
    }

    const extensions = bazaarFor(match.route);
    const challenge = async (error: string) =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    const payment = readBuyerPayment(req);
    if (payment.status === "none") return challenge("PAYMENT-SIGNATURE header is required");
    if (payment.status === "invalid") return challenge(payment.error);

    const selected = x402.matchRequirement(accepts, payment.payload);
    if (!selected) {
      return challenge(
        `payment targets network "${payment.payload.accepted.network}" with terms this resource does not accept; see accepts[]`,
      );
    }

    // ---- verify (does not move funds) -----------------------------------
    let context: PaymentContext;
    try {
      const result = await x402.verifyPayment(payment.payload, selected);
      if (!result.isValid) {
        return challenge(result.invalidReason ?? "payment verification failed");
      }
      context = {
        rail: x402.isSolana(selected.network) ? "solana" : "evm",
        network: selected.network,
        payer: result.payer,
        amount: selected.amount,
        asset: selected.asset,
        transaction: "",
      };
      res.locals.x402 = context;
    } catch (err) {
      return challenge(`facilitator error: ${(err as Error).message}`);
    }

    // ---- settle only if the handler actually produced the artifact ------
    x402.settleOnSuccess(res, payment.payload, selected, {
      onSettled: (settlement) => {
        context.transaction = settlement.transaction;
        context.payer = settlement.payer ?? context.payer;
        // The browser modal reads its receipt from the old header name.
        const receipt = res.getHeader("PAYMENT-RESPONSE");
        if (payment.legacyHeader && receipt) res.setHeader("X-PAYMENT-RESPONSE", receipt);
      },
      // Payment did not settle (or the handler failed after committing):
      // undo whatever the handler holds for this buyer.
      onNotSettled: (reason) => {
        const rollback = res.locals.x402Rollback as (() => void) | undefined;
        if (!rollback) return;
        try {
          rollback();
        } catch (rollbackErr) {
          console.error(`[x402] rollback after "${reason}" failed`, rollbackErr);
        }
      },
    });

    next();
  };
}

/** Startup summary of the configured rails and the facilitator. */
export function railSummary(): string[] {
  return [
    ...x402
      .rails()
      .map(
        (r) =>
          `${r.rail === "evm" ? "EVM   " : "Solana"}  ${r.network.padEnd(40)} -> ${r.payTo}  (${x402.networkLabel(r.network)})`,
      ),
    `facilitator ${x402.facilitatorUrl()} (both rails)`,
  ];
}
