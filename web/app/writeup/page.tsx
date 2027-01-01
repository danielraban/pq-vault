import type { Metadata } from "next";
import { Doc } from "@/components/doc";

export const metadata: Metadata = {
  title: "Writeup",
  description: "How Quantum Vault works: the threat, Winternitz signatures, vault design, measurements, security limits and every review fix.",
};

export default function Writeup() {
  return <Doc path="docs/WRITEUP.md" />;
}
