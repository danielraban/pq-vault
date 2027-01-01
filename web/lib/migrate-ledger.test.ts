import { parseRecord } from "@pq-vault/sdk";
import { expect, test } from "vitest";
import { migrateLedger } from "./migrate-ledger";

const to = "11111111111111111111111111111111";

test("old entries become the same request in lamports, and none are lost", () => {
  const old = JSON.stringify({
    a: JSON.stringify({ op: "split", amount: " 1.5 ", to, refund: 1 }),
    b: JSON.stringify({ op: "close", to }),
    c: JSON.stringify({ op: "split", lamports: "7", to, refund: 2 }),
  });
  const next = migrateLedger(old);
  const read = Object.fromEntries(Object.entries(JSON.parse(next) as Record<string, string>).map(([k, v]) => [k, parseRecord(v)]));
  expect(read).toEqual({
    a: { op: "split", lamports: "1500000000", to, refund: 1 },
    b: { op: "close", to },
    c: { op: "split", lamports: "7", to, refund: 2 },
  });
  expect(migrateLedger(next)).toBe(next);
});
