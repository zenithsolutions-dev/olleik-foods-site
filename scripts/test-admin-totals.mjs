// The admin totals and lists must cover every row, not the first 1,000 the API returns at once.
// Runs the REAL readers. The local stack has no such cap: start its PostgREST with
// db-max-rows = 1000 to see the old code fail.
//   npm run test:local -- admin-totals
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
const { fetchAdminLeads } = await import("../src/lib/admin/leads-data.ts");
const { fetchAdminCustomers } = await import("../src/lib/admin/customers-data.ts");
const { fetchProductInventory, fetchLowStock } = await import("../src/lib/admin/inventory-data.ts");
const { fetchDashboardStats, fetchPendingNow } = await import("../src/lib/admin/dashboard-data.ts");
const { fetchProductSales, fetchCustomerSales } = await import("../src/lib/admin/analytics-data.ts");
const { fetchCustomerStatementOrdersWithCosts } = await import("../src/lib/admin/statement-data.ts");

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

// A day with no other orders, so the period figures are this run's alone.
const DAY = "2001-03-05T17:00:00.000Z";
const range = { startISO: "2001-03-05T00:00:00.000Z", endISO: "2001-03-07T00:00:00.000Z" };
const MANY = 1040;
const tag = `zz-${randomUUID().slice(0, 8)}`;
const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const customers = list(MANY, (i) => ({ id: randomUUID(), business_name: `${tag} ${i}`, contact_name: "t", email: `${tag}-${i}@example.com`, phone: "0" }));
const products = list(MANY, (i) => ({ id: randomUUID(), sku: `${tag}-${i}`, name: `${tag} ${i}`, is_active: true, unit: "case", unit_size: "1", list_price_cents: 100 }));
const order = (customer_id, status) => ({
  id: randomUUID(), customer_id, status, fulfillment: "pickup", payment_terms_snapshot: "t", total_cents: 100, client_token: randomUUID(), created_at: DAY,
});
// One order each, plus 50 orders of 30 lines for the first customer (a statement with 1,500 lines).
const single = customers.map((c) => order(c.id, "completed"));
const wide = list(50, () => order(customers[0].id, "completed"));
const waiting = customers.map((c) => order(c.id, "new"));
const line = (o, p) => ({ order_id: o.id, product_id: p.id, name: p.name, sku: p.sku, unit: "case", unit_size: "1", qty: 1, base_price_cents: 100, unit_price_cents: 100, was_assigned: false, line_total_cents: 100 });
const lines = [...single.map((o, i) => line(o, products[i])), ...wide.flatMap((o) => list(30, (i) => line(o, products[i])))];
const insert = async (table, rows) => {
  for (let i = 0; i < rows.length; i += 1000) must(await svc.from(table).insert(rows.slice(i, i + 1000)));
};

try {
  const before = await fetchPendingNow();
  await insert("customers", customers);
  await insert("products", products);
  await insert("product_inventory", products.map((p) => ({ product_id: p.id, stock_qty: 1, low_stock_threshold: 5 })));
  await insert("leads", customers.map((c) => ({ business_name: c.business_name, contact_name: "t", email: c.email, phone: "0" })));
  await insert("orders", [...single, ...wide, ...waiting]);
  await insert("order_items", lines);
  await insert("order_item_costs", lines.map((l) => ({ order_id: l.order_id, product_id: l.product_id, cost_cents: 60 })));

  const mine = (rows, key) => rows.filter((r) => String(r[key]).startsWith(tag)).length;
  check("leads listed", mine((await fetchAdminLeads()).leads, "businessName"), MANY);
  check("customers listed", mine((await fetchAdminCustomers()).customers, "businessName"), MANY);
  const { stock } = await fetchProductInventory();
  check("stock levels read", products.filter((p) => stock[p.id]).length, MANY);
  check("low-stock alerts", mine((await fetchLowStock()).items, "sku"), MANY);
  const now = await fetchPendingNow();
  check("orders waiting: count, cents", [now.count - before.count, now.cents - before.cents], [MANY, MANY * 100]);

  const stats = await fetchDashboardStats(new Date(), {
    preset: "custom", startUTC: new Date(range.startISO), endUTC: new Date(range.endISO), label: "test", notice: null,
  });
  check("dashboard period: orders, revenue", [stats.today.totalOrders, stats.today.revenueCents], [2 * MANY + 50, (MANY + 50) * 100]);
  check("dashboard period: profit, lines without cost", [stats.todayProfit.profitCents, stats.todayProfit.linesWithoutCost], [lines.length * 40, 0]);

  const sales = await fetchProductSales(range);
  check("report: products sold, units", [sales.rows.length, sales.rows.reduce((n, r) => n + r.units, 0)], [MANY, lines.length]);
  check("report: customers with sales", (await fetchCustomerSales(range)).rows.length, MANY);
  const statement = await fetchCustomerStatementOrdersWithCosts(customers[0].id);
  check("statement: lines without a cost", statement.orders.filter((o) => o.status === "completed").flatMap((o) => o.lines).filter((l) => l.costCents == null).length, 0);
} finally {
  // Only rows carrying this run's random tag.
  const ids = customers.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 200) await svc.from("orders").delete().in("customer_id", ids.slice(i, i + 200));
  await svc.from("leads").delete().like("business_name", `${tag} %`);
  await svc.from("customers").delete().like("business_name", `${tag} %`);
  await svc.from("products").delete().like("sku", `${tag}-%`);
}
process.exit(failed ? 1 : 0);
