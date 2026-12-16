import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { decrypt, encrypt } from "@/lib/encryption";

const NAMES = ["AUTH_SECRET", "NEXTAUTH_SECRET", "APP_SECRET", "CREDENTIAL_ENCRYPTION_KEY"] as const;
const original = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

beforeEach(() => {
  for (const name of NAMES) delete process.env[name];
});

afterEach(() => {
  for (const name of NAMES) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

describe("session encryption secret", () => {
  it("requires AUTH_SECRET when no legacy name is set", () => {
    expect(() => encrypt("value")).toThrow("AUTH_SECRET is required for encryption");
  });

  it("falls back to NEXTAUTH_SECRET and APP_SECRET only while AUTH_SECRET is unset", () => {
    process.env.NEXTAUTH_SECRET = "legacy-nextauth-fake";
    const fromNextauth = encrypt("secret value");
    expect(decrypt(fromNextauth)).toBe("secret value");

    delete process.env.NEXTAUTH_SECRET;
    process.env.APP_SECRET = "legacy-app-fake";
    const fromApp = encrypt("secret value");
    expect(decrypt(fromApp)).toBe("secret value");
  });

  it("prefers AUTH_SECRET over the legacy names when both are set", () => {
    process.env.NEXTAUTH_SECRET = "legacy-nextauth-fake";
    const legacy = encrypt("secret value");

    process.env.AUTH_SECRET = "auth-secret-fake";
    expect(() => decrypt(legacy)).toThrow();
    const current = encrypt("secret value");
    expect(decrypt(current)).toBe("secret value");

    delete process.env.AUTH_SECRET;
    expect(decrypt(legacy)).toBe("secret value");
  });
});
