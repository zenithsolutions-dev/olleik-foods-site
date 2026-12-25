import type { AdminMessage } from "@/lib/admin/leads-data";
import { BUSINESS_TIME_ZONE } from "@/lib/dates";

// What visitors wrote on /contact and /suppliers, and addresses left in the footer.
export function MessagesList({ messages }: { messages: AdminMessage[] | null }) {
  return (
    <section className="mt-12">
      <h2 className="font-display text-2xl font-semibold tracking-tight text-brand-deep">Messages</h2>
      <p className="mt-1 mb-5 text-sm text-muted">
        From the contact and supplier forms, newest first (up to 100).
      </p>
      {!messages || messages.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-[var(--border)] bg-surface p-8 text-center text-sm text-muted">
          {messages ? "No messages yet." : "Messages could not be loaded. Please reload the page."}
        </p>
      ) : (
        <ul className="space-y-3">
          {messages.map((m) => (
            <li key={m.id} className="rounded-2xl border border-[var(--border)] bg-surface p-5 [overflow-wrap:anywhere]">
              <h3 className="font-display text-lg font-semibold leading-tight text-brand-deep">{m.from}</h3>
              <p className="mt-1 text-sm text-muted">
                {m.topic}
                {m.email && (
                  <>
                    {" · "}
                    <a href={`mailto:${m.email}`} className="underline-offset-2 hover:underline">
                      {m.email}
                    </a>
                  </>
                )}
                {m.phone && <span className="font-mono"> · {m.phone}</span>}
              </p>
              {m.text && (
                <p className="mt-3 whitespace-pre-line rounded-lg bg-brand-mist/40 p-3 text-sm text-foreground/85">
                  {m.text}
                </p>
              )}
              <p className="mt-3 text-[11px] text-muted-soft">
                Received{" "}
                {new Date(m.receivedAt).toLocaleString("en-CA", {
                  dateStyle: "medium",
                  timeStyle: "short",
                  timeZone: BUSINESS_TIME_ZONE,
                })}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
