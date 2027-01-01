"use client";

import { useState } from "react";

/** Copy `text` to the clipboard; shows "Copied" for 1.5 s. */
export function Copy({ text, label, icon }: { text: string; label: string; icon?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <button type="button" className={icon ? "copy-icon" : "btn sm"} onClick={copy} aria-label={label} title={label}>
      {icon ? (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          {done ? <path d="M3 8.5 6.5 12 13 4.5" /> : <path d="M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3" />}
        </svg>
      ) : done ? (
        "Copied"
      ) : (
        label
      )}
    </button>
  );
}
