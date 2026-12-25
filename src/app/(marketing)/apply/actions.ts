"use server";

import { getAdminClient } from "@/lib/supabase/admin";
import { formText, isFlooded } from "@/lib/public-form";
import { duplicateMessageFor } from "@/lib/duplicates/load-accounts";

export type ApplyState = {
  status: "idle" | "ok" | "error";
  message: string;
  values?: Record<string, string>; // after a refusal: what was typed (React empties a form after its action)
};

export async function submitApplication(
  _prev: ApplyState,
  formData: FormData,
): Promise<ApplyState> {
  const data = {
    businessName: formText(formData, "businessName"),
    contactName: formText(formData, "contactName"),
    email: formText(formData, "email"),
    phone: formText(formData, "phone"),
    address: formText(formData, "address"),
    businessType: formText(formData, "businessType"),
    monthlyVolume: formText(formData, "monthlyVolume"),
    notes: formText(formData, "notes", 5000),
  };

  if (!data.businessName || !data.contactName || !data.email || !data.phone) {
    return {
      status: "error",
      message: "Please fill in business name, contact name, email, and phone.",
      values: data,
    };
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    return { status: "error", message: "Please enter a valid email address.", values: data };
  }

  const admin = getAdminClient();
  if (admin) {
    if (await isFlooded(admin, "leads", "submitted_at")) {
      return { status: "error", message: "We are receiving a lot of applications right now. Please try again in an hour, or call us." };
    }
    // Block a second application or account for the same email, phone or
    // business name. Checked against customers and open applications.
    const duplicate = await duplicateMessageFor(
      admin,
      { email: data.email, phone: data.phone, businessName: data.businessName },
      { includeOpenLeads: true },
    );
    if (duplicate) return { status: "error", message: duplicate, values: data };

    const { error } = await admin.from("leads").insert({
      business_name: data.businessName,
      contact_name: data.contactName,
      email: data.email,
      phone: data.phone,
      address: data.address || null,
      business_type: data.businessType || null,
      monthly_volume: data.monthlyVolume || null,
      message: data.notes || null,
    });
    if (error) {
      // The insert failed (e.g. RLS rejection, schema mismatch, wrong key).
      // Log it so the submission is recoverable, and surface a real failure to
      // the user instead of falsely reporting success.
      console.error("[olleik-apply] supabase insert failed:", error.message);
      console.log("[olleik-apply]", JSON.stringify(data));
      return {
        status: "error",
        message:
          "Sorry — we couldn't submit your application just now. Please try again in a moment, or email us and we'll set you up.",
        values: data,
      };
    }
  } else {
    // Supabase not configured yet — log so submissions are captured meanwhile.
    console.log("[olleik-apply]", JSON.stringify(data));
  }

  return {
    status: "ok",
    message:
      "Thanks — your application is in. A rep will reach out within one business day.",
  };
}
