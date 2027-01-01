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
        The package is <b>not on npm yet</b>, so the install command below does not work today. Until the beta is published, build it from{" "}
        <a href="https://github.com/danielraban/pq-vault/tree/main/sdk">the source</a>.
      </p>
    </Doc>
  );
}
