import type { PostgrestError } from "@supabase/supabase-js";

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
