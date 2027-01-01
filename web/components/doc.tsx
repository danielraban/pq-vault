import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { marked } from "marked";

const slug = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .toLowerCase()
    .replace(/&[a-z]+;/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** One of the repo's markdown files (`path` from the repo root), rendered at
 * build time. Each `##` heading gets an id, and the same headings make the
 * table of contents. */
export async function Doc({ path, children }: { path: string; children?: React.ReactNode }) {
  const md = await readFile(join(process.cwd(), "..", path), "utf8");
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
      <div className="doc-body">
        {children}
        <article className="prose" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </div>
  );
}
