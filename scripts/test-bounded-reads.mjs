// Runs the REAL readers behind the public catalog tiles, a public category page, and the admin
// customer / category / product figures against more rows than the API returns at once (Supabase
// caps a read at 1,000 rows by default), so none of them may count or list by reading a whole table.
// The local stack has no such cap: start its PostgREST with db-max-rows = 1000 to see old code fail.
//   npm run test:local -- bounded-reads
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

for (const line of readFileSync(".env.local", "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) process.env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
// Next resolves these; plain Node needs telling.
const SRC = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "server-only") return { url: "data:text/javascript,", shortCircuit: true };
    if (spec.startsWith("@/")) return next(`${SRC}${spec.slice(2)}.ts`, ctx);
    if (/^\.\.?\//.test(spec) && ctx.parentURL?.startsWith(SRC) && !spec.endsWith(".ts")) return next(`${spec}.ts`, ctx);
    return next(spec, ctx);
  },
});
const { fetchCategoryTiles, fetchPublicCategory } = await import("../src/lib/catalog-data.ts");
const { fetchAdminCustomers } = await import("../src/lib/admin/customers-data.ts");
const { fetchAdminCategories } = await import("../src/lib/admin/categories-data.ts");
const { fetchProductCounts } = await import("../src/lib/admin/products-data.ts");

const svc = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});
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

const MANY = 1001;
const tag = `zz-${randomUUID().slice(0, 8)}`;
const cat = (name, parent_id = null) => ({ id: randomUUID(), name: `${tag} ${name}`, parent_id });
const parent = cat("parent");
const child = cat("child", parent.id);
const hidden = cat("hidden");
const customer = {
  id: randomUUID(), business_name: `${tag} customer`, contact_name: "t", email: `${tag}@example.com`, phone: "0",
};
const product = (name, category_id, is_active) => ({
  id: randomUUID(), sku: `${tag}-${name}`, name: `${tag} ${name}`, category_id, is_active, unit: "case", unit_size: "1", list_price_cents: 100,
});
const filler = Array.from({ length: MANY }, (_, i) => product(`f${i}`, hidden.id, false));
const costed = product("costed", child.id, true);
const uncosted = product("uncosted", child.id, true);

try {
  const before = await fetchProductCounts();
  must(await svc.from("categories").insert([parent, hidden]));
  must(await svc.from("categories").insert(child));
  must(await svc.from("products").insert([...filler, costed, uncosted]));
  must(await svc.from("product_costs").insert({ product_id: costed.id, cost_cents: 50 }));
  must(await svc.from("customers").insert(customer));
  must(await svc.from("customer_products").insert(filler.map((p) => ({ customer_id: customer.id, product_id: p.id }))));

  const tiles = (await fetchCategoryTiles()).filter((t) => t.name.startsWith(tag));
  check("tiles: a parent stocked only through its child shows; child and all-inactive do not", tiles.map((t) => t.id), [parent.id]);

  const page = await fetchPublicCategory(tiles[0]?.slug);
  check("category page: own + child products, active only", page?.products.map((p) => p.id), [costed.id, uncosted.id]);
  check("category page: unknown slug is undefined", await fetchPublicCategory(`${tag}-nope`), undefined);

  check("customer's assigned-product count", (await fetchAdminCustomers()).counts[customer.id], MANY);
  const { counts } = await fetchAdminCategories();
  check("category product counts", [counts[hidden.id], counts[child.id], counts[parent.id]], [MANY, 2, 0]);

  const after = await fetchProductCounts();
  check("product figures: total, active, active without cost",
    [after.total - before.total, after.active - before.active, after.activeWithoutCost - before.activeWithoutCost],
    [MANY + 2, 2, 1]);
} finally {
  // Only rows carrying this run's random tag.
  await svc.from("customer_products").delete().eq("customer_id", customer.id);
  await svc.from("customers").delete().eq("id", customer.id);
  await svc.from("products").delete().like("sku", `${tag}-%`);
  await svc.from("categories").delete().eq("id", child.id);
  await svc.from("categories").delete().like("name", `${tag} %`);
}
process.exit(failed ? 1 : 0);
