import { describe, expect, it, vi } from "vitest";

import { decidePlanItem } from "@/lib/plan/decide";

function fakeDb(status: string) {
  const update = vi.fn(async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => ({
    id: "item-1",
    key: "not_ranking:job:buy-alpha",
    status: String(data.status),
    decidedBy: (data.decidedBy as string | null) ?? null,
    decidedAt: (data.decidedAt as Date | null) ?? null,
  }));
  return {
    db: {
      planItem: {
        findFirst: vi.fn(async () => ({ id: "item-1", key: "not_ranking:job:buy-alpha", status,
          projectId: "p", updatedAt: new Date(0) })),
        update,
      },
    } as never,
    update,
  };
}

describe("plan item decisions", () => {
  it("accepts a proposed item, recording the person and time only", async () => {
    const fake = fakeDb("proposed");
    const now = new Date("2026-12-24T10:00:00Z");
    const result = await decidePlanItem(fake.db, {
      siteId: "site-1",
      itemId: "item-1",
      decision: "accepted",
      decidedBy: "Alice",
      now,
    });
    expect(result).toMatchObject({
      id: "item-1",
      status: "accepted",
      decidedBy: "Alice",
      decidedAt: now,
    });
    expect(fake.update).toHaveBeenCalledWith({
      where: { id: "item-1", siteId: "site-1", projectId: "p", status: "proposed", updatedAt: new Date(0),
        site: { projectId: "p", retiredAt: null }, project: { retiredAt: null } },
      data: { status: "accepted", decidedBy: "Alice", decidedAt: now },
      select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
    });
  });

  it("dismisses proposed and accepted items, but never re-accepts an accepted one or changes a done one", async () => {
    for (const status of ["proposed", "accepted"]) {
      const fake = fakeDb(status);
      const result = await decidePlanItem(fake.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "dismissed",
        decidedBy: "Bob",
      });
      expect(result.status).toBe("dismissed");
      expect(result.decidedBy).toBe("Bob");
    }
    for (const status of ["done", "dismissed"]) {
      const fake = fakeDb(status);
      await expect(
        decidePlanItem(fake.db, {
          siteId: "site-1",
          itemId: "item-1",
          decision: status === "done" ? "accepted" : "accepted",
          decidedBy: "Bob",
        })
      ).rejects.toThrow(/cannot accepted a plan item/);
      expect(fake.update).not.toHaveBeenCalled();
    }
    const accepted = fakeDb("accepted");
    await expect(
      decidePlanItem(accepted.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "accepted",
        decidedBy: "Bob",
      })
    ).rejects.toThrow(/cannot accepted a plan item/);
  });

  it("requires a signed-in decider and an item on this site", async () => {
    const fake = fakeDb("proposed");
    await expect(
      decidePlanItem(fake.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "accepted",
        decidedBy: "  ",
      })
    ).rejects.toThrow(/decidedBy is required/);
    const missing = {
      planItem: { findFirst: vi.fn(async () => null), update: vi.fn() },
    } as never;
    await expect(
      decidePlanItem(missing, {
        siteId: "site-1",
        itemId: "missing",
        decision: "dismissed",
        decidedBy: "Alice",
      })
    ).rejects.toThrow(/Plan item not found/);
  });
});
