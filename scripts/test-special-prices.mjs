// A customer with more special prices than the API returns at once (Supabase caps a read at 1,000 rows
// by default) must see and be charged the special price on every one of them, and the admin price tools
// must work on all of them. Runs the REAL readers. The local stack has no such cap: start its PostgREST
// with db-max-rows = 1000 to see the old code fail.
//   npm run test:local -- special-prices
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

for (const line of readFileSync(".env.local", "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) process.env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
// Next resolves these; plain Node needs telling. The portal's session comes from cookies: use the client signed in below.
const SRC = new URL("../src/", import.meta.url).href;
const STUBS = {
  "server-only": "",
  "@/lib/supabase/server": "export const createSupabaseServerClient = async () => globalThis.signedIn;",
  "next/server": "export const after = () => {};",
};
registerHooks({
  resolve(spec, ctx, next) {
    if (spec in STUBS) return { url: `data:text/javascript,${encodeURIComponent(STUBS[spec])}`, shortCircuit: true };
    if (spec.startsWith("@/")) return next(`${SRC}${spec.slice(2)}.ts`, ctx);
    if (/^\.\.?\//.test(spec) && ctx.parentURL?.startsWith(SRC) && !spec.endsWith(".ts")) return next(`${spec}.ts`, ctx);
    return next(spec, ctx);
  },
});
const { fetchMyCatalogPage } = await import("../src/lib/portal/portal-data.ts");
const { resolveCartPricing, MAX_LINES } = await import("../src/lib/orders/submit.ts");
const { computeRecomputeRows } = await import("../src/lib/admin/recompute.ts");
const { fetchAdminCustomer } = await import("../src/lib/admin/customers-data.ts");
const { fetchProductCosts, fetchPricingMeta } = await import("../src/lib/admin/pricing-data.ts");
const { computeVisibleCount } = await import("../src/lib/admin/visibility-data.ts");
const { fetchBulkTargets } = await import("../src/lib/admin/bulk-offers-data.ts");

const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL;
const opts = { auth: { persistSession: false } };
const svc = createClient(URL_, process.env.SUPABASE_SERVICE_ROLE_KEY, opts);
globalThis.signedIn = createClient(URL_, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, opts);
const must = ({ data, error }) => {
  if (error) throw new Error(error.message);
  return data;
};
let failed = false;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  failed ||= !ok;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
};

const MANY = 1040;
const LIST = 1000;
const SPECIAL = 700;
const tag = `zz-${randomUUID().slice(0, 8)}`;
const login = { email: `${tag}@example.com`, password: `T-${randomUUID()}` };
const category = { id: randomUUID(), name: `${tag} category` };
const products = Array.from({ length: MANY }, (_, i) => ({
  id: randomUUID(), sku: `${tag}-${i}`, name: `${tag} ${i}`, category_id: category.id, is_active: true, unit: "case", unit_size: "1", list_price_cents: LIST,
}));
const customerId = randomUUID();
const own = (extra) => products.map((p) => ({ customer_id: customerId, product_id: p.id, ...extra }));
let userId;

try {
  userId = must(await svc.auth.admin.createUser({ ...login, email_confirm: true })).user.id;
  must(await svc.from("categories").insert(category));
  must(await svc.from("products").insert(products));
  must(await svc.from("product_costs").insert(products.map((p) => ({ product_id: p.id, cost_cents: 500 }))));
  must(await svc.from("customers").insert({
    id: customerId, business_name: `${tag} customer`, contact_name: "t", email: login.email, phone: "0", status: "active", user_id: userId,
  }));
  must(await svc.from("customer_products").insert(own({ price_cents: SPECIAL })));
  must(await svc.from("customer_product_pricing_meta").insert(own({ price_source: "computed" })));
  must(await globalThis.signedIn.auth.signInWithPassword(login));

  const cart = [];
  for (let i = 0; i < MANY; i += MAX_LINES)
    cart.push(...(await resolveCartPricing(products.slice(i, i + MAX_LINES).map((p) => ({ productId: p.id, qty: 1 })))).lines);
  check("checkout: products priced, and charged at list price by mistake",
    [cart.length, cart.filter((l) => l.unitPriceCents !== SPECIAL).length], [MANY, 0]);

  const seen = [];
  for (let page = 1, pageCount = 1; page <= pageCount; page++) {
    const res = await fetchMyCatalogPage({ page });
    pageCount = res.pageCount;
    seen.push(...res.items);
  }
  check("catalog: products shown, and shown at list price by mistake",
    [seen.length, seen.filter((p) => p.effectiveCents !== SPECIAL).length], [MANY, 0]);

  const scope = async (s) => {
    const { rows, error } = await computeRecomputeRows(svc, s, false);
    if (error) return error;
    const mine = rows.filter((r) => r.customerId === customerId);
    return [mine.length, mine.filter((r) => r.isManual).length, mine.filter((r) => r.costCents === null).length];
  };
  check("recompute one customer: rows, wrongly manual, cost missing", await scope({ kind: "customer", customerId }), [MANY, 0, 0]);
  check("recompute one category: rows, wrongly manual, cost missing", await scope({ kind: "category", categoryId: category.id }), [MANY, 0, 0]);
  check("recompute one product: rows, wrongly manual, cost missing", await scope({ kind: "product", productId: products[0].id }), [1, 0, 0]);

  check("admin customer page: assigned products", (await fetchAdminCustomer(customerId)).detail?.assigned.length, MANY);
  check("admin pricing: price sources read", Object.keys(await fetchPricingMeta(customerId)).length, MANY);
  const { costs } = await fetchProductCosts();
  check("admin pricing: costs read", products.filter((p) => costs[p.id] === 500).length, MANY);
  check("admin visibility: products the customer can see",
    await computeVisibleCount(svc, customerId, { mode: "assigned", categoryIds: [], hiddenProductIds: [] }), MANY);
  check("bulk offers: products checked for this customer",
    (await fetchBulkTargets()).customers.find((c) => c.id === customerId)?.products.length, MANY);
} finally {
  // Only rows carrying this run's random tag.
  await svc.from("customers").delete().eq("id", customerId);
  await svc.from("products").delete().like("sku", `${tag}-%`);
  await svc.from("categories").delete().eq("id", category.id);
  if (userId) await svc.auth.admin.deleteUser(userId);
}
process.exit(failed ? 1 : 0);
