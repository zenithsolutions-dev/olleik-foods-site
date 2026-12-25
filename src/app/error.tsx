"use client";

// Portal, statement link and public pages; the admin area has its own.
export default function PageError() {
  return (
    <div className="mx-auto max-w-lg px-6 py-24 text-center">
      <h1 className="font-display text-2xl font-semibold text-brand-deep">This page could not be loaded</h1>
      <p className="mt-3 text-sm text-muted">Something went wrong on our side. Please try again in a moment.</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-5 rounded-full bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-deep">
        Try again
      </button>
    </div>
  );
}
