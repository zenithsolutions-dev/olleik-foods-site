"use server";

import { redirect } from "next/navigation";
import { getAdminClient } from "@/lib/supabase/admin";
import { formText, isFlooded } from "@/lib/public-form";

// The footer's "Subscribe": kept with the contact messages, the owner reads them on /admin/leads.
export async function subscribe(formData: FormData) {
  const email = formText(formData, "newsletter");
  const admin = getAdminClient();
  if (!email || !admin || (await isFlooded(admin, "contact_messages", "received_at"))) redirect("/contact?error=1");
  const { error } = await admin.from("contact_messages").insert({ name: email, email, topic: "Newsletter sign-up" });
  if (error) console.error("[newsletter] supabase insert failed:", error.message);
  redirect(error ? "/contact?error=1" : "/contact?sent=news");
}
