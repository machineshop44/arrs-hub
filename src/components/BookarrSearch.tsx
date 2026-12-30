import { useEffect, useState } from "react";

export type BookMedium = "ebook" | "audio" | "comic" | "any";

type BookHit = {
  key: string;
  title: string;
  authors: string[];
  year: string;
  olid: string | null;
  coverUrl: string | null;
  available: BookMedium[];
  wanted: BookMedium[];
};

type Draft = {
  key: string | null;
  title: string;
  authors: string;
  olid: string | null;
  medium: BookMedium;
  downloadNow: boolean;
};

type ApiError = { error?: string; code?: string };

const MEDIA: { id: BookMedium; label: string }[] = [
  { id: "ebook", label: "Ebook" },
  { id: "audio", label: "Audiobook" },
  { id: "comic", label: "Comic / Manga" },
  { id: "any", label: "Any format" },
];

const mediumLabel = (m: BookMedium) => MEDIA.find((x) => x.id === m)?.label ?? m;

function statusFor(hit: BookHit, medium: BookMedium): "available" | "wanted" | null {
  if (medium === "any" ? hit.available.length > 0 : hit.available.includes(medium)) {
    return "available";
  }
  if (hit.wanted.includes(medium) || hit.wanted.includes("any")) return "wanted";
  return null;
}

function libraryLine(hit: BookHit): string {
  const parts: string[] = [];
  if (hit.available.length) {
    parts.push(`In library: ${hit.available.map(mediumLabel).join(", ")}`);
  }
  if (hit.wanted.length) {
    parts.push(`Wanted: ${hit.wanted.map(mediumLabel).join(", ")}`);
  }
  return parts.join(" · ");
}

function Cover({ url, medium }: { url: string | null; medium: BookMedium }) {
  const [broken, setBroken] = useState(false);
  if (url && !broken) {
    return (
      <img
        className="ombi-search-poster"
        src={url}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="ombi-search-poster placeholder" aria-hidden>
      {medium === "audio" ? "🎧" : medium === "comic" ? "💥" : "📖"}
    </span>
  );
}

export function BookarrSearch({
  urls,
  query,
  onQueryChange,
}: {
  urls: Record<string, string>;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [medium, setMedium] = useState<BookMedium>("ebook");
  const [results, setResults] = useState<BookHit[]>([]);
  const [searched, setSearched] = useState("");
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/arr/credentials");
        const json = (await res.json()) as {
          credentials?: Record<string, { apiKeySet?: boolean }>;
        };
        if (!cancelled) setConfigured(Boolean(json.credentials?.bookarr?.apiKeySet));
      } catch {
        if (!cancelled) setConfigured(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const post = async <T,>(path: string, body: object): Promise<T> => {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, urls }),
    });
    const json = (await res.json()) as T & ApiError;
    if (!res.ok) {
      if (json.code === "bookarr_key_missing" || json.code === "bookarr_key_invalid") {
        setConfigured(false);
        setDraft(null);
      }
      throw new Error(json.error || "Bookarr request failed");
    }
    return json;
  };

  const saveKey = async () => {
    const key = keyDraft.trim();
    if (!key) return;
    setSavingKey(true);
    setError(null);
    try {
      const res = await fetch("/api/arr/credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookarr: key }),
      });
      const json = (await res.json()) as ApiError;
      if (!res.ok) throw new Error(json.error || "Could not save the Bookarr API key");
      setKeyDraft("");
      setConfigured(true);
      setMessage("Bookarr API key saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const runSearch = async () => {
    const q = query.trim();
    setSearching(true);
    setError(null);
    setMessage(null);
    setSearched("");
    try {
      const json = await post<{ results?: BookHit[] }>("/api/activity/bookarr/search", {
        query: q,
      });
      setResults(Array.isArray(json.results) ? json.results : []);
      setSearched(q);
    } catch (err) {
      setResults([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  const openDraft = (hit: BookHit | null) => {
    setError(null);
    setMessage(null);
    setDraft({
      key: hit?.key ?? null,
      title: hit?.title ?? searched,
      authors: hit ? hit.authors.join(", ") : "",
      olid: hit?.olid ?? null,
      medium,
      downloadNow: true,
    });
  };

  const submit = async () => {
    if (!draft || busy) return;
    const hit = results.find((r) => r.key === draft.key);
    setBusy(true);
    setError(null);
    try {
      const json = await post<{
        message?: string;
        available?: BookMedium[];
        wanted?: BookMedium;
      }>("/api/activity/bookarr/request", {
        title: draft.title,
        authors: hit
          ? hit.authors
          : draft.authors.split(",").map((a) => a.trim()).filter(Boolean),
        olid: draft.olid,
        medium: draft.medium,
        downloadNow: draft.downloadNow,
      });
      setMessage(json.message || `Added “${draft.title}” to Bookarr.`);
      if (hit) {
        setResults((prev) =>
          prev.map((row) =>
            row.key === hit.key
              ? {
                  ...row,
                  available: json.available ?? row.available,
                  wanted: json.wanted
                    ? [...new Set([...row.wanted, json.wanted])]
                    : row.wanted,
                }
              : row,
          ),
        );
      }
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (configured === null) {
    return <p className="ombi-search-hint">Checking Bookarr…</p>;
  }

  if (!configured) {
    return (
      <>
        <div className="sync-alert sync-alert-err">
          {error || "Bookarr API key required."} Find it in Bookarr → Settings → General.
        </div>
        <form
          className="ombi-search-row"
          onSubmit={(e) => {
            e.preventDefault();
            void saveKey();
          }}
        >
          <input
            type="password"
            autoComplete="off"
            aria-label="Bookarr API key"
            placeholder="Paste Bookarr API key"
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
            disabled={savingKey}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={savingKey || !keyDraft.trim()}
          >
            {savingKey ? "Saving…" : "Save key"}
          </button>
        </form>
      </>
    );
  }

  return (
    <>
      {error && !draft && <div className="sync-alert sync-alert-err">{error}</div>}
      {message && !error && <div className="sync-alert sync-alert-ok">{message}</div>}

      <div className="ombi-toolbar bookarr-formats" role="group" aria-label="Book format">
        {MEDIA.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-pressed={medium === m.id}
            className={medium === m.id ? "btn btn-primary" : "btn btn-secondary"}
            onClick={() => setMedium(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>

      <form
        className="ombi-search-row"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <input
          type="search"
          maxLength={200}
          aria-label="Search books"
          placeholder={
            medium === "comic"
              ? "Search comics or manga…"
              : medium === "audio"
                ? "Search audiobooks by title or author…"
                : "Search books by title, author, or ISBN…"
          }
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          disabled={searching}
        />
        <button
          type="submit"
          className="btn btn-primary"
          disabled={searching || query.trim().length < 2}
        >
          {searching ? "Searching…" : "Search"}
        </button>
      </form>

      {searched && (
        <div className="bookarr-manual">
          <span className="ombi-search-hint">
            {results.length
              ? "Not seeing it?"
              : "Nothing came back from Open Library. It may be busy or not list this one."}
          </span>
          <button type="button" className="btn btn-ghost" onClick={() => openDraft(null)}>
            Add “{searched}” by hand
          </button>
        </div>
      )}

      <ul className="ombi-search-list">
        {results.map((hit) => {
          const status = statusFor(hit, medium);
          const library = libraryLine(hit);
          return (
            <li key={hit.key} className="ombi-search-item">
              <Cover url={hit.coverUrl} medium={medium} />
              <div className="ombi-search-body">
                <strong>
                  <span className="ombi-kind-badge bookarr-badge">{mediumLabel(medium)}</span>{" "}
                  {hit.title}
                  {hit.year ? ` (${hit.year})` : ""}
                </strong>
                <span className="ombi-search-meta">
                  {hit.authors.slice(0, 3).join(", ") || "Unknown author"}
                </span>
                {library && <span className="ombi-search-meta">{library}</span>}
                <div className="ombi-search-actions">
                  {status === "available" ? (
                    <span className="ombi-search-hint">Available</span>
                  ) : (
                    <button
                      type="button"
                      className={status === "wanted" ? "btn btn-secondary" : "btn btn-primary"}
                      disabled={busy || draft != null}
                      onClick={() => openDraft(hit)}
                    >
                      {status === "wanted" ? "Find again" : "Request"}
                    </button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {draft && (
        <div
          className="ombi-request-overlay bookarr-request-overlay"
          role="presentation"
          onClick={() => {
            if (!busy) setDraft(null);
          }}
        >
          <form
            className="ombi-request-dialog"
            role="dialog"
            aria-labelledby="bookarr-request-title"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <h3 id="bookarr-request-title">Request from Bookarr</h3>
            {draft.key ? (
              <p className="ombi-request-title-line">{draft.title}</p>
            ) : (
              <>
                <label className="ombi-request-folder-label" htmlFor="bookarr-title">
                  Title
                </label>
                <input
                  id="bookarr-title"
                  className="ombi-request-select"
                  maxLength={300}
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  disabled={busy}
                />
                <label className="ombi-request-folder-label" htmlFor="bookarr-authors">
                  Author (optional, separate several with commas)
                </label>
                <input
                  id="bookarr-authors"
                  className="ombi-request-select"
                  value={draft.authors}
                  onChange={(e) => setDraft({ ...draft, authors: e.target.value })}
                  disabled={busy}
                />
              </>
            )}
            <label className="ombi-request-folder-label" htmlFor="bookarr-medium">
              Format
            </label>
            <select
              id="bookarr-medium"
              className="ombi-request-select"
              value={draft.medium}
              onChange={(e) => setDraft({ ...draft, medium: e.target.value as BookMedium })}
              disabled={busy}
            >
              {MEDIA.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            <label className="ombi-request-choice">
              <input
                type="checkbox"
                checked={draft.downloadNow}
                onChange={(e) => setDraft({ ...draft, downloadNow: e.target.checked })}
                disabled={busy}
              />
              Download the best release now
            </label>
            <p className="ombi-request-hint bookarr-hint">
              {draft.downloadNow
                ? "Bookarr searches your indexers and sends the best match to your download client."
                : "The book goes on Bookarr’s Wanted list for later."}
            </p>
            {error && <div className="sync-alert sync-alert-err">{error}</div>}
            <div className="ombi-request-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setDraft(null);
                  setError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !draft.title.trim()}
              >
                {busy ? (draft.downloadNow ? "Finding release…" : "Adding…") : "Send request"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
