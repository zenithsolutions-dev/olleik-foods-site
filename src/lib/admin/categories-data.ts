import "server-only";
import { throwUnlessMissing } from "@/lib/supabase/fetch-all";
import { getAdminClient } from "@/lib/supabase/admin";
import type { Category } from "./types";
import { SEED_DATA } from "./mock-data";

// Server-side read of `categories` via the service-role client, plus a
// per-category product-count map (used for the list + the delete guard's UX).
// `counts` is keyed by category id.

type CategoryRow = {
  id: string;
  name: string;
  description: string | null;
  parent_id: string | null;
};

export type AdminCategories = {
  categories: Category[];
  counts: Record<string, number>;
  live: boolean;
};

function tally(rows: { category_id: string | null }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rows) {
    if (r.category_id) counts[r.category_id] = (counts[r.category_id] ?? 0) + 1;
  }
  return counts;
}

export async function fetchAdminCategories(): Promise<AdminCategories> {
  const admin = getAdminClient();
  if (!admin) {
    const counts = tally(
      SEED_DATA.products.map((p) => ({ category_id: p.categoryId })),
    );
    return { categories: SEED_DATA.categories, counts, live: false };
  }

  // Counted by the database, not by reading every product row (see fetchAdminCustomers).
  const { data, error } = await admin
    .from("categories")
    .select("id, name, description, parent_id, products(count)")
    .order("name", { ascending: true });

  if (error) {
    throwUnlessMissing(error);
    return { categories: [], counts: {}, live: true };
  }

  const rows = data as unknown as (CategoryRow & { products: { count: number }[] })[];
  const counts = Object.fromEntries(rows.map((r) => [r.id, r.products[0]?.count ?? 0]));
  const categories: Category[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description ?? undefined,
    parentId: r.parent_id,
  }));

  return { categories, counts, live: true };
}
