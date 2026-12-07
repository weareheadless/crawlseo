import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as jobs } from "@/app/api/internal/platform/jobs/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});

const mockDb = vi.hoisted(() => ({ $queryRawUnsafe: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token?: string, query = ""): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/jobs${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const row = {
  id: "job_1",
  projectId: "p1",
  siteId: "s1",
  kind: "BUNDLE",
  status: "COMPLETED",
  lastErrorCode: null,
  attempts: 1,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:10:00Z"),
};

describe("platform jobs endpoint", () => {
  it("refuses a request without the platform token", async () => {
    const response = await jobs(request());
    expect(response.status).toBe(401);
    expect(mockDb.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", async () => {
    const response = await jobs(request("nope"));
    expect(response.status).toBe(401);
  });

  it("returns every job kind as text, including one the client's enum does not know", async () => {
    mockDb.$queryRawUnsafe.mockResolvedValue([row]);
    const response = await jobs(request("platform-secret"));
    const body = (await response.json()) as { items: { kind: string }[]; nextCursor: string | null };
    expect(response.status).toBe(200);
    expect(body.items[0]?.kind).toBe("BUNDLE");
    expect(body.nextCursor).toBeNull();
  });

  it("pages with the cursor it issued", async () => {
    mockDb.$queryRawUnsafe.mockResolvedValueOnce([{ ...row }, { ...row, id: "job_2" }]);
    const first = await jobs(request("platform-secret", "?limit=1"));
    const firstBody = (await first.json()) as { nextCursor: string };
    expect(firstBody.nextCursor).toBe("2026-12-01T00:10:00.000Z|job_1");

    mockDb.$queryRawUnsafe.mockResolvedValueOnce([{ ...row, id: "job_2" }]);
    const second = await jobs(request("platform-secret", `?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor)}`));
    const secondBody = (await second.json()) as { items: { id: string }[] };
    expect(secondBody.items[0]?.id).toBe("job_2");
  });

  it("rejects a cursor it did not issue", async () => {
    const response = await jobs(request("platform-secret", "?cursor=garbage"));
    expect(response.status).toBe(400);
  });

  it("rejects a since that is not a date", async () => {
    const response = await jobs(request("platform-secret", "?since=yesterday"));
    expect(response.status).toBe(400);
  });
});

afterAll(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = original;
});
