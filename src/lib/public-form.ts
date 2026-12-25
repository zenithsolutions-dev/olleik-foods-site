import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

// The forms any visitor can send (apply, contact, suppliers) write with the service role, so their limits live here.
// The form fields carry the same numbers as maxLength: a person is stopped while typing, only a hand-made request is cut.
const MAX_PER_HOUR = 30;

export function formText(data: FormData, name: string, max = 200): string {
  return String(data.get(name) ?? "").trim().slice(0, max);
}

// shortcut: one count for all visitors together, count per visitor (or use a firewall rule) once real traffic comes near it.
export async function isFlooded(admin: SupabaseClient, table: string, timeColumn: string): Promise<boolean> {
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await admin.from(table).select("id", { count: "exact", head: true }).gte(timeColumn, hourAgo);
  return (count ?? 0) >= MAX_PER_HOUR;
}
