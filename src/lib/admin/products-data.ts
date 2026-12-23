import "server-only";
import { getAdminClient } from "@/lib/supabase/admin";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import type { Product, ProductUnit } from "./types";
import { SEED_DATA } from "./mock-data";

// Server-side read of the `products` table via the service-role client (mirrors
// leads-data.ts). Returns all products (active + inactive) so the admin can
// reactivate; the client filters/searches. `live` distinguishes real rows from
// the demo seed used before Supabase is configured.

type ProductRow = {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  category_id: string | null;
  unit: ProductUnit;
  unit_size: string;
  list_price_cents: number;
  image_url: string | null;
  is_active: boolean;
  created_at: string;
};

export type AdminProducts = { products: Product[]; live: boolean };

export async function fetchAdminProducts(): Promise<AdminProducts> {
  const admin = getAdminClient();
  if (!admin) {
    return { products: SEED_DATA.products, live: false };
  }

  const { data, error } = await fetchAllRows<ProductRow>((from, to) =>
    admin
      .from("products")
      .select(
        "id, sku, name, description, category_id, unit, unit_size, list_price_cents, image_url, is_active, created_at",
      )
      .order("name", { ascending: true })
      .order("id")
      .range(from, to),
  );

  if (error) {
    console.error("[admin] failed to load products:", error.message);
    return { products: [], live: true };
  }

  const products: Product[] = (data ?? []).map((r) => ({
    id: r.id,
    sku: r.sku,
    name: r.name,
    description: r.description ?? undefined,
    categoryId: r.category_id,
    unit: r.unit,
    unitSize: r.unit_size,
    listPriceCents: r.list_price_cents,
    imageUrl: r.image_url ?? undefined,
    isActive: r.is_active,
    createdAt: r.created_at,
  }));

  return { products, live: true };
}

// The dashboard's product figures, counted by the database so the page never loads the catalog.
export async function fetchProductCounts(): Promise<{
  total: number;
  active: number;
  activeWithoutCost: number; // no purchase cost: margin rules can't price them
}> {
  const admin = getAdminClient();
  if (!admin) {
    const active = SEED_DATA.products.filter((p) => p.isActive).length;
    return { total: SEED_DATA.products.length, active, activeWithoutCost: active };
  }

  const [total, active, withoutCost] = await Promise.all([
    admin.from("products").select("id", { count: "exact", head: true }),
    admin.from("products").select("id", { count: "exact", head: true }).eq("is_active", true),
    admin
      .from("products")
      .select("id, product_costs()", { count: "exact", head: true })
      .eq("is_active", true)
      .is("product_costs", null),
  ]);
  const error = total.error ?? active.error ?? withoutCost.error;
  if (error) console.error("[admin] failed to count products:", error.code, error.message);
  return {
    total: total.count ?? 0,
    active: active.count ?? 0,
    activeWithoutCost: withoutCost.count ?? 0,
  };
}
