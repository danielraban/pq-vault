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
      {icon ? (done ? "✓" : "⧉") : done ? "Copied" : label}
    </button>
  );
}
