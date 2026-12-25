import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";

// Supabase returns at most 1,000 rows per read and says nothing about the rest, so a read that needs
// every row has to ask page by page. The query must sort by a unique key, or rows can repeat or go missing.
// shortcut: a page shorter than PAGE is taken as the last one; if "Max rows" in the Supabase API settings
// is ever set below 1,000, lower PAGE to match.
const PAGE = 1000;

export async function fetchAllRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: PostgrestError | null }>,
): Promise<{ data: T[] | null; error: PostgrestError | null }> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE - 1);
    if (error) return { data: null, error };
    const got = (data as T[] | null) ?? [];
    rows.push(...got);
    if (got.length < PAGE) return { data: rows, error: null };
  }
}

// Every line of these orders. The ids travel in the address, so they go 200 at a time.
export async function fetchOrderRows<T>(
  admin: SupabaseClient,
  table: "order_items" | "order_item_costs",
  columns: string,
  orderIds: string[],
): Promise<{ data: T[] | null; error: PostgrestError | null }> {
  const rows: T[] = [];
  for (let i = 0; i < orderIds.length; i += 200) {
    const ids = orderIds.slice(i, i + 200);
    const { data, error } = await fetchAllRows<T>((from, to) =>
      admin.from(table).select(columns).in("order_id", ids).order("order_id").order("product_id").range(from, to),
    );
    if (error) return { data: null, error };
    rows.push(...(data ?? []));
  }
  return { data: rows, error: null };
}

// A table or column that is not there yet (migration not applied; PostgREST has an older and a newer code) reads
// as empty, and so does an id cut off in the address (22P02). Every other failure must reach the error page: zeros
// and empty lists would be taken for real.
const NOT_THERE = ["42P01", "42703", "PGRST205", "22P02"];
export function throwUnlessMissing(error: PostgrestError | null | undefined) {
  if (error && !NOT_THERE.includes(error.code)) throw new Error(error.message);
}
