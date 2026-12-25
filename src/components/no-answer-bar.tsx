"use client";

import { useEffect, useState } from "react";

// A button whose server call never came back (connection lost, server error, site updated) would stay on "Saving…"
// without a word. One place for all of them: a failed call that nobody handles ends up here.
export function NoAnswerBar() {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const onFailure = (e: PromiseRejectionEvent) => {
      const { digest, message = "" } = (e.reason ?? {}) as { digest?: string; message?: string };
      if (digest?.startsWith("NEXT_")) return; // a redirect, handled by Next.js
      if (digest || /fetch|network|load failed|unexpected response|server action/i.test(message)) setFailed(true);
    };
    window.addEventListener("unhandledrejection", onFailure);
    return () => window.removeEventListener("unhandledrejection", onFailure);
  }, []);
  if (!failed) return null;
  return (
    <div role="alert" className="sticky top-0 z-[60] flex flex-wrap items-center justify-center gap-3 bg-red-700 px-4 py-3 text-sm font-medium text-white print:hidden">
      <span>No answer from the server. It may have been saved: reload and check before you do it again.</span>
      <button type="button" onClick={() => window.location.reload()} className="rounded-full bg-white px-4 py-1.5 font-semibold text-red-700">
        Reload
      </button>
    </div>
  );
}
