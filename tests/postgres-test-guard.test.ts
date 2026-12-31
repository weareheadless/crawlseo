import { describe, expect, it } from "vitest";

import { disposablePostgresTestsEnabled } from "./helpers/postgres-test-guard";

const flag = "RUN_MONTHLY_CYCLE_POSTGRES_TESTS";

describe("disposable PostgreSQL opt-in guard", () => {
  it("keeps integration tests disabled unless the explicit flag is 1", () => {
    expect(disposablePostgresTestsEnabled(undefined, undefined, flag)).toBe(false);
    expect(disposablePostgresTestsEnabled("0", "not a URL", flag)).toBe(false);
    expect(disposablePostgresTestsEnabled("true", "not a URL", flag)).toBe(false);
  });

  it("accepts local disposable mi_cycle PostgreSQL with an explicit port", () => {
    expect(disposablePostgresTestsEnabled(
      "1",
      "postgresql://postgres@127.0.0.1:32768/mi_cycle",
      flag,
    )).toBe(true);
    expect(disposablePostgresTestsEnabled(
      "1",
      "postgres://postgres@localhost:5432/mi_cycle",
      flag,
    )).toBe(true);
    expect(disposablePostgresTestsEnabled(
      "1",
      "postgresql://postgres@[::1]:43210/mi_cycle",
      flag,
    )).toBe(true);
  });

  it.each([
    ["no URL", undefined],
    ["missing port", "postgresql://postgres@127.0.0.1/mi_cycle"],
    ["remote host", "postgresql://postgres@db.example.test:5432/mi_cycle"],
    ["wrong user", "postgresql://other@127.0.0.1:5432/mi_cycle"],
    ["wrong database", "postgresql://postgres@127.0.0.1:5432/other"],
    ["query override", "postgresql://postgres@127.0.0.1:5432/mi_cycle?schema=public"],
    ["empty query", "postgresql://postgres@127.0.0.1:5432/mi_cycle?"],
    ["fragment", "postgresql://postgres@127.0.0.1:5432/mi_cycle#unsafe"],
    ["invalid port", "postgresql://postgres@127.0.0.1:70000/mi_cycle"],
    ["wrong protocol", "https://postgres@127.0.0.1:5432/mi_cycle"],
  ])("rejects %s when explicitly enabled", (_label, url) => {
    expect(() => disposablePostgresTestsEnabled("1", url, flag)).toThrow(
      `${flag}=1 requires DATABASE_URL`,
    );
  });
});
