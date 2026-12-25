import "server-only";
import { after } from "next/server";
import { notifyNewOrder } from "@/lib/email/notify";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getAdminClient } from "@/lib/supabase/admin";
import {
  effectivePriceCents,
  applyOffersToPrice,
  offerAppliesToProduct,
} from "@/lib/pricing";
import type { OfferDiscountKind, ProductUnit } from "@/lib/admin/types";
import { pickSpecialForLine, remainingQty, specialState, type SpecialRow } from "@/lib/specials";

// CP-3a PRIVILEGED ORDERS ZONE (approved D-O0). This module is the ONLY place
// portal-triggered code may touch the service-role client, and portal files may
// import ONLY this file from src/lib/orders (guard:portal + ESLint enforce it).
//
// Security model — "session reads, privileged atomic write":
//   * Identity comes from requireCustomer() upstream; the caller passes the
//     session-derived customer id. The client NEVER sends prices or a customer
//     id — only {productId, qty} lines.
//   * Every read here uses the SESSION client, so RLS itself is the oracle:
//     - visibility: products .in(ids) returns only rows visible under the
//       customer's CP-2 mode; anything missing is rejected by name/id.
//     - pricing: own customer_products + own active customer_offers, priced by
//       the SAME pure functions the catalog display uses -> display = charge.
//   * The ONLY privileged call is submit_order_atomic() via the service-role
//     client — a SECURITY DEFINER function revoked from authenticated/anon, so
//     no customer JWT can reach it directly. Customers have zero write policies
//     on orders/order_items; this RPC is the single write path in the system.

export type CartLineInput = { productId: string; qty: number };

export type SubmitOrderInput = {
  lines: CartLineInput[];
  fulfillment: "pickup" | "delivery";
  notes?: string;
  clientToken: string;
  // What the cart UI displayed. A server-side mismatch (price/offer changed
  // since render) REJECTS with fresh prices — we never silently charge a
  // different amount than the customer saw.
  expectedTotalCents: number;
};

export type PricedCartLine = {
  productId: string;
  name: string;
  sku: string;
  unit: ProductUnit;
  unitSize: string;
  imageUrl: string | null;
  qty: number;
  assigned: boolean;
  // CP-3b (D-O6): the boolean availability signal — never a quantity. An
  // unavailable line blocks submission (checked server-side below).
  available: boolean;
  basePriceCents: number; // pre-offer effective (assigned price or list)
  unitPriceCents: number; // charged (post-offer; offers apply to assigned only, D-O2)
  appliedOfferTitle: string | null;
  lineTotalCents: number;
  // Public specials (0019): the special this line is priced by, if any. `notice` explains a line that
  // cannot be ordered as it stands (e.g. more than is left at the special price).
  specialId: string | null;
  notice: string | null;
};

export type CartPricing = {
  lines: PricedCartLine[];
  totalCents: number;
  // productIds requested but NOT visible to this customer (hidden/out-of-mode/
  // inactive/nonexistent — indistinguishable by design; RLS filters them all).
  missingProductIds: string[];
};

export type SubmitOrderResult =
  | { ok: true; orderId: string; repeated?: true }
  | {
      ok: false;
      code:
        | "empty-cart"
        | "invalid-input"
        | "not-visible"
        | "unavailable"
        | "prices-changed"
        | "rate-limited"
        | "already-sent"
        | "not-configured"
        | "error";
      message: string;
      // On "prices-changed": the fresh server-priced cart so the UI can rerender.
      pricing?: CartPricing;
      orderId?: string; // on "already-sent"
    };

export const MAX_LINES = 100;
export const MAX_QTY = 999;
export const MAX_NOTES = 1000;
export const MAX_ORDERS_PER_HOUR = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ProductRow = {
  id: string;
  name: string;
  sku: string;
  unit: ProductUnit;
  unit_size: string;
  list_price_cents: number;
  image_url: string | null;
};

type OfferRow = {
  title: string;
  product_id: string | null;
  discount_kind: OfferDiscountKind | null;
  discount_value: number | null;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
};

// Validate the raw line shape. Returns an error message or null.
export function validateCartLines(lines: CartLineInput[]): string | null {
  if (lines.length === 0) return "Your cart is empty.";
  if (lines.length > MAX_LINES) return `Orders are limited to ${MAX_LINES} lines.`;
  const seen = new Set<string>();
  for (const l of lines) {
    if (!UUID_RE.test(l.productId)) return "Invalid product in cart.";
    if (seen.has(l.productId)) return "Duplicate product in cart — combine the quantities.";
    seen.add(l.productId);
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_QTY)
      return `Quantities must be whole numbers between 1 and ${MAX_QTY}.`;
  }
  return null;
}

// Price a cart from the customer's own session-visible rows. Used by BOTH the
// cart/checkout preview and the submission path, so what the customer sees is
// computed by the exact code that charges them.
export async function resolveCartPricing(lines: CartLineInput[]): Promise<CartPricing> {
  const supabase = await createSupabaseServerClient();
  const ids = lines.map((l) => l.productId);

  const [{ data: prodRows, error: prodErr }, { data: cpRows, error: cpErr }, { data: offerRows, error: offerErr }] =
    await Promise.all([
      // RLS: only products visible under the caller's CP-2 mode come back.
      supabase
        .from("products")
        .select("id, name, sku, unit, unit_size, list_price_cents, image_url")
        .in("id", ids)
        .eq("is_active", true),
      supabase.from("customer_products").select("product_id, price_cents").in("product_id", ids),
      supabase
        .from("customer_offers")
        .select("title, product_id, discount_kind, discount_value, starts_at, ends_at, is_active")
        .eq("is_active", true),
    ]);
  if (prodErr) throw new Error(`cart product read failed: ${prodErr.message}`);
  // Without this the customer would be charged list price for their special-priced products.
  if (cpErr) throw new Error(`cart price read failed: ${cpErr.message}`);
  if (offerErr) throw new Error(`cart offer read failed: ${offerErr.message}`);

  // CP-3b availability — a SEPARATE tolerant query (pre-0010 the products
  // table has no is_available column; 42703 there just means everything is
  // available). Same session client, so RLS-visible rows only.
  const unavailable = new Set<string>();
  {
    const { data: availRows, error: availErr } = await supabase
      .from("products")
      .select("id, is_available")
      .in("id", ids);
    if (availErr) {
      if (availErr.code !== "42703") throw new Error(`cart availability read failed: ${availErr.message}`);
    } else {
      for (const r of (availRows as { id: string; is_available: boolean }[]) ?? [])
        if (!r.is_available) unavailable.add(r.id);
    }
  }

  const products = new Map(((prodRows as ProductRow[]) ?? []).map((p) => [p.id, p]));
  const myPrices = new Map(
    (((cpRows as { product_id: string; price_cents: number | null }[]) ?? [])).map((r) => [
      r.product_id,
      r.price_cents,
    ]),
  );
  const offers = ((offerRows as OfferRow[]) ?? []).map((o) => ({
    title: o.title,
    productId: o.product_id,
    discountKind: o.discount_kind,
    discountValue: o.discount_value,
    isActive: o.is_active,
    startsAt: o.starts_at,
    endsAt: o.ends_at,
  }));
  const now = new Date();

  // Public specials (0019) for the products in this cart. Read with the service role on purpose: a special
  // is open to EVERY customer, including for a product that is not in their own catalog — so its product
  // row may be invisible to the session client above. `visible` remembers which products the customer can
  // buy at their normal price; a product known only through a special can be bought ONLY at the special.
  const visible = new Set(products.keys());
  const specialsByProduct = new Map<string, SpecialRow>();
  const admin = getAdminClient();
  if (admin) {
    const { data: specialRows, error: specialErr } = await admin
      .from("specials")
      .select("*")
      .in("product_id", ids)
      .eq("is_published", true);
    // Before migration 0019 the table does not exist: no specials, ordering works as before.
    if (specialErr && specialErr.code !== "42P01" && specialErr.code !== "PGRST205")
      throw new Error(`cart specials read failed: ${specialErr.message}`);
    for (const s of (specialRows as SpecialRow[]) ?? []) specialsByProduct.set(s.product_id, s);

    const hiddenIds = [...specialsByProduct.keys()].filter((id) => !visible.has(id));
    if (hiddenIds.length > 0) {
      const { data: hiddenRows } = await admin
        .from("products")
        .select("id, name, sku, unit, unit_size, list_price_cents, is_available, image_url")
        .in("id", hiddenIds)
        .eq("is_active", true);
      for (const p of (hiddenRows as (ProductRow & { is_available: boolean })[]) ?? []) {
        products.set(p.id, p);
        if (!p.is_available) unavailable.add(p.id);
      }
    }
  }

  const priced: PricedCartLine[] = [];
  const missing: string[] = [];
  for (const l of lines) {
    const p = products.get(l.productId);
    if (!p) {
      missing.push(l.productId);
      continue;
    }
    const assigned = myPrices.has(p.id);
    const base = assigned
      ? effectivePriceCents(myPrices.get(p.id) ?? null, p.list_price_cents)
      : p.list_price_cents;
    // D-O2: offers keep display=charge parity — assigned products only.
    const applicable = assigned
      ? offers
          .filter((o) => offerAppliesToProduct(o, p.id, now))
          .map((o) => ({
            title: o.title,
            discountKind: o.discountKind as OfferDiscountKind,
            discountValue: o.discountValue as number,
          }))
      : [];
    const res = applyOffersToPrice(base, applicable);
    const special = specialsByProduct.get(p.id) ?? null;
    const pick = pickSpecialForLine({
      special,
      qty: l.qty,
      normalUnitPriceCents: visible.has(p.id) ? res.finalCents : null,
      now,
    });
    if (pick.kind === "unavailable") {
      missing.push(l.productId);
      continue;
    }
    // "short" still shows the special price, so the customer sees what they would pay for a smaller quantity.
    const unitPriceCents =
      pick.kind === "special"
        ? pick.unitPriceCents
        : pick.kind === "short" && special
          ? special.special_price_cents
          : res.finalCents;
    const viaSpecial = pick.kind === "special" || pick.kind === "short";
    priced.push({
      productId: p.id,
      name: p.name,
      sku: p.sku,
      unit: p.unit,
      unitSize: p.unit_size,
      imageUrl: p.image_url,
      qty: l.qty,
      assigned,
      available: !unavailable.has(p.id) && pick.kind !== "short",
      // A product this customer can only buy through the special has no "normal" price for them: its list
      // price belongs to a catalog they cannot see, so it must not leave the server (it would be shown as
      // "was $…" and stored on their order line).
      basePriceCents: visible.has(p.id) ? base : unitPriceCents,
      unitPriceCents,
      appliedOfferTitle: viaSpecial ? `Special: ${pick.title}` : (res.appliedOffer?.title ?? null),
      lineTotalCents: l.qty * unitPriceCents,
      specialId: pick.kind === "special" ? pick.specialId : null,
      notice:
        pick.kind === "normal" && special && res.finalCents > special.special_price_cents && specialState(special, now) === "live"
          ? `Only ${remainingQty(special)} left at the special price: your own price applies to this quantity`
          : pick.kind === "short"
          ? pick.remaining > 0
            ? `Only ${pick.remaining} left at the special price`
            : "This special is sold out"
          : null,
    });
  }

  return {
    lines: priced,
    totalCents: priced.reduce((n, l) => n + l.lineTotalCents, 0),
    missingProductIds: missing,
  };
}

// Submit an order for the given (session-derived) customer. The caller MUST
// have obtained customerId + paymentTerms from requireCustomer() — never from
// client input.
export async function submitOrderForCustomer(
  customer: { id: string; paymentTerms: string },
  input: SubmitOrderInput,
): Promise<SubmitOrderResult> {
  // ---- input validation (caps approved as D-O8) ----
  const lineErr = validateCartLines(input.lines);
  if (lineErr) {
    return {
      ok: false,
      code: input.lines.length === 0 ? "empty-cart" : "invalid-input",
      message: lineErr,
    };
  }
  if (input.fulfillment !== "pickup" && input.fulfillment !== "delivery") {
    return { ok: false, code: "invalid-input", message: "Choose pickup or delivery." };
  }
  const notes = input.notes?.trim() || null;
  if (notes && notes.length > MAX_NOTES) {
    return { ok: false, code: "invalid-input", message: `Notes are limited to ${MAX_NOTES} characters.` };
  }
  if (!UUID_RE.test(input.clientToken)) {
    return { ok: false, code: "invalid-input", message: "Invalid submission token — refresh and retry." };
  }
  if (!Number.isInteger(input.expectedTotalCents) || input.expectedTotalCents < 0) {
    return { ok: false, code: "invalid-input", message: "Invalid cart total — refresh and retry." };
  }

  // ---- rate cap: own-orders count via the SESSION client (RLS-scoped) ----
  const supabase = await createSupabaseServerClient();
  // This cart was already received (its answer got lost, or another tab sent it). Same content: that order.
  // Other content: say so, instead of answering with the old order and losing the new lines.
  const { data: prior, error: priorErr } = await supabase
    .from("orders")
    .select("id, created_at, status, fulfillment, notes, order_items(product_id, qty)")
    .eq("client_token", input.clientToken)
    .maybeSingle();
  if (priorErr) {
    console.error("[orders] token read failed:", priorErr.message);
    return { ok: false, code: "error", message: "Could not submit right now. Please try again." };
  }
  if (prior) {
    const sent = new Map((prior.order_items as { product_id: string; qty: number }[]).map((i) => [i.product_id, i.qty]));
    const same =
      Date.now() - new Date(prior.created_at as string).getTime() < 60 * 60 * 1000 && // the same cart next week is a new order
      prior.status !== "cancelled" &&
      prior.fulfillment === input.fulfillment &&
      (prior.notes ?? null) === notes &&
      sent.size === input.lines.length &&
      input.lines.every((l) => sent.get(l.productId) === l.qty);
    if (same) return { ok: true, orderId: prior.id as string, repeated: true };
    return {
      ok: false,
      code: "already-sent",
      orderId: prior.id as string,
      message: `Order #${(prior.id as string).slice(0, 8)} was already received from this cart. Check the items below: submitting again sends them as a new order.`,
    };
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count: recent, error: rateErr } = await supabase
    .from("orders")
    .select("id", { count: "exact", head: true })
    .gte("created_at", hourAgo);
  if (rateErr) {
    console.error("[orders] rate-cap read failed:", rateErr.message);
    return { ok: false, code: "error", message: "Could not submit right now. Please try again." };
  }
  if ((recent ?? 0) >= MAX_ORDERS_PER_HOUR) {
    return {
      ok: false,
      code: "rate-limited",
      message: "You've reached the hourly order limit. Please try again later or call your sales rep.",
    };
  }

  // ---- visibility + pricing, from the customer's own session-visible rows ----
  let pricing: CartPricing;
  try {
    pricing = await resolveCartPricing(input.lines);
  } catch (e) {
    console.error("[orders] cart pricing failed:", e instanceof Error ? e.message : e);
    return { ok: false, code: "error", message: "Could not price your cart. Please try again." };
  }
  if (pricing.missingProductIds.length > 0) {
    return {
      ok: false,
      code: "not-visible",
      message:
        "Some items in your cart are no longer available to your account. Remove them and try again.",
      pricing,
    };
  }
  // CP-3b (D-O6): unavailable products can't be ordered — enforced here even
  // if a stale/forged client skipped the disabled add-to-cart control.
  const unavailableLines = pricing.lines.filter((l) => !l.available);
  if (unavailableLines.length > 0) {
    return {
      ok: false,
      code: "unavailable",
      message: unavailableLines.some((l) => l.notice)
        ? `${unavailableLines.map((l) => (l.notice ? `${l.name}: ${l.notice.toLowerCase()}` : `${l.name} is unavailable`)).join(". ")}. Change the quantity or remove ${unavailableLines.length === 1 ? "it" : "them"}, then try again.`
        : `Currently unavailable: ${unavailableLines
            .map((l) => l.name)
            .join(", ")}. Remove ${unavailableLines.length === 1 ? "it" : "them"} and try again.`,
      pricing,
    };
  }
  if (pricing.totalCents !== input.expectedTotalCents) {
    return {
      ok: false,
      code: "prices-changed",
      message: "Prices changed since you loaded your cart. Review the updated total and submit again.",
      pricing,
    };
  }

  // ---- privileged: cost snapshots + the atomic write ----
  const admin = getAdminClient();
  if (!admin) {
    return { ok: false, code: "not-configured", message: "Ordering is not available right now." };
  }
  const { data: costRows, error: costErr } = await admin
    .from("product_costs")
    .select("product_id, cost_cents")
    .in("product_id", pricing.lines.map((l) => l.productId));
  if (costErr) {
    // Written once and never again: an order without it has no profit in any report.
    console.error("[orders] cost snapshot read failed:", costErr.message);
    return { ok: false, code: "error", message: "Could not submit right now. Please try again." };
  }
  const costs = new Map(
    (((costRows as { product_id: string; cost_cents: number }[]) ?? [])).map((r) => [
      r.product_id,
      r.cost_cents,
    ]),
  );

  const { data: orderId, error: rpcErr } = await admin.rpc("submit_order_atomic", {
    p_customer_id: customer.id,
    p_fulfillment: input.fulfillment,
    p_notes: notes,
    p_payment_terms: customer.paymentTerms,
    p_total_cents: pricing.totalCents,
    p_client_token: input.clientToken,
    p_lines: pricing.lines.map((l) => ({
      product_id: l.productId,
      name: l.name,
      sku: l.sku,
      unit: l.unit,
      unit_size: l.unitSize,
      qty: l.qty,
      base_price_cents: l.basePriceCents,
      unit_price_cents: l.unitPriceCents,
      applied_offer_title: l.appliedOfferTitle,
      was_assigned: l.assigned,
      cost_cents: costs.get(l.productId) ?? null,
      special_id: l.specialId,
    })),
  });
  if (rpcErr || !orderId) {
    console.error("[orders] submit_order_atomic failed:", rpcErr?.message);
    // The database refused to take the special's quantity: someone else got the last units, or the special
    // changed, between pricing this cart and writing the order. Nothing was written.
    if (rpcErr?.message?.includes("SPECIAL_SOLD_OUT")) {
      return {
        ok: false,
        code: "unavailable",
        message: "A special in your cart just sold out or changed. Review your cart and try again.",
      };
    }
    if (rpcErr?.message?.includes("does not exist")) {
      return { ok: false, code: "not-configured", message: "Ordering is not enabled yet (migration 0009)." };
    }
    return { ok: false, code: "error", message: "Could not submit your order. Please try again." };
  }

  // After the response: a slow or failing email must never delay or fail the customer's order.
  after(() => notifyNewOrder(orderId as string));
  return { ok: true, orderId: orderId as string };
}
