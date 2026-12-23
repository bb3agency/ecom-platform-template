"use client";

interface ErrorPageProps {
  error: Error & { digest?: string };
  /** Asks the server for the page again; `reset` would only draw the same failed answer. */
  retry: () => void;
}

export default function GlobalError({ error, retry }: ErrorPageProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-24">
      <h1 className="font-heading text-2xl font-semibold">
        Something went wrong
      </h1>
      <p className="max-w-md text-center text-sm text-muted-foreground">
        An unexpected error occurred. Please try again. If it keeps happening, contact support.
      </p>
      {error.digest ? (
        <p className="text-xs text-muted-foreground">Reference: {error.digest}</p>
      ) : null}
      <button
        type="button"
        onClick={() => retry()}
        className="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
        aria-label="Try again"
      >
        Try again
      </button>
    </div>
  );
}
