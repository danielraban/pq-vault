import type { Metadata } from "next";
import { Doc } from "@/components/doc";

export const metadata: Metadata = {
  title: "TypeScript SDK",
  description: "Open, send from and withdraw post-quantum SOL vaults in browsers and Node with @pq-vault/sdk.",
};

export default function Sdk() {
  return (
    <Doc path="sdk/README.md">
      <p className="doc-note">
        Published as a beta on <a href="https://www.npmjs.com/package/@pq-vault/sdk">npm</a>. The code is on{" "}
        <a href="https://github.com/danielraban/pq-vault/tree/main/sdk">GitHub</a>.
      </p>
    </Doc>
  );
}
