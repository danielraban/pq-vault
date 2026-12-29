import type { Metadata } from "next";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { marked } from "marked";

export const metadata: Metadata = {
  title: "Writeup",
  description: "How Quantum Vault works: the threat, Winternitz signatures, vault design, measurements, security limits and every review fix.",
};

const slug = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .toLowerCase()
    .replace(/&[a-z]+;/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// Rendered once at build time from the repo's docs/WRITEUP.md. Each `##`
// heading gets an id, and the same headings make the table of contents.
export default async function Writeup() {
  const md = await readFile(join(process.cwd(), "..", "docs", "WRITEUP.md"), "utf8");
  const toc: { id: string; text: string }[] = [];
  const html = (await marked.parse(md)).replace(/<h2>(.*?)<\/h2>/g, (_, inner: string) => {
    const id = slug(inner);
    toc.push({ id, text: inner.replace(/<[^>]+>/g, "") });
    return `<h2 id="${id}">${inner}</h2>`;
  });
  return (
    <div className="wrap doc">
      <nav className="toc" aria-label="Contents">
        <span className="eyebrow">Contents</span>
        <ol>
          {toc.map((t) => (
            <li key={t.id}>
              <a href={`#${t.id}`} dangerouslySetInnerHTML={{ __html: t.text }} />
            </li>
          ))}
        </ol>
      </nav>
      <article className="prose" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
