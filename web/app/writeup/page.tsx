import type { Metadata } from "next";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { marked } from "marked";

export const metadata: Metadata = { title: "Writeup" };

// Rendered once at build time from the repo's docs/WRITEUP.md.
export default async function Writeup() {
  const md = await readFile(join(process.cwd(), "..", "docs", "WRITEUP.md"), "utf8");
  const html = await marked.parse(md);
  return <article className="prose" dangerouslySetInnerHTML={{ __html: html }} />;
}
