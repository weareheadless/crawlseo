import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { looksClientRendered, looksUnmeasuredText, renderPageHtml } from "@/lib/crawler/engine";

/**
 * A page whose body is built in the browser: a full navigation and footer, and
 * a large script payload, in a document that is mostly markup.
 */
function shellHtml(): string {
  const nav = `<nav>${Array.from({ length: 40 }, (_, index) => `<a href="/p${index}">Link ${index}</a>`).join(" ")}</nav>`;
  const footer = `<footer>${Array.from({ length: 30 }, (_, index) => `<a href="/f${index}">Footer ${index}</a>`).join(" ")}</footer>`;
  const script = `<script>${"var x=1;".repeat(6000)}</script>`;
  return `<html><head><title>Tulum homes</title></head><body>${nav}<main id="root"></main>${footer}${script}</body></html>`;
}

/** A server-rendered article: the text is in the document. */
function articleHtml(): string {
  const paragraph = "Tulum houses and villas sit between the town and the beach. ";
  return `<html><head><title>Houses in Tulum</title></head><body><main><h1>Houses in Tulum</h1><p>${paragraph.repeat(150)}</p></main></body></html>`;
}

describe("client-rendered page detection", () => {
  it("flags a page whose body is a browser-built shell", () => {
    expect(looksClientRendered(shellHtml(), 251)).toBe(true);
  });

  it("does not flag a server-rendered page", () => {
    expect(looksClientRendered(articleHtml(), 1200)).toBe(false);
  });

  it("does not flag a genuinely short page with little markup", () => {
    const short = `<html><body><h1>Contact</h1><p>Call us.</p></body></html>`;
    expect(looksClientRendered(short, 12)).toBe(false);
  });

  it("does not flag a long page even when it is mostly markup", () => {
    expect(looksClientRendered(shellHtml(), 900)).toBe(false);
  });

  it("marks a stored short body in a large document as a floor, not a length", () => {
    expect(looksUnmeasuredText(1500, 90_000, 250)).toBe(true);
    expect(looksUnmeasuredText(7000, 37_000, 1169)).toBe(false);
  });
});

describe("rendering a sparse page", () => {
  const directories: string[] = [];

  afterAll(async () => {
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
    delete process.env.CRAWL_CHROMIUM_PATH;
  });

  it("returns the DOM the browser produced", async () => {
    // The fake binary must be executable: /tmp is mounted noexec on the worker,
    // so the fixture lives under the repository instead.
    const directory = await mkdtemp(join(process.cwd(), ".tmp-render-"));
    directories.push(directory);
    const binary = join(directory, "fake-chrome");
    await writeFile(binary, "#!/bin/sh\necho '<html><body><h1>Rendered</h1><p>Body from the browser.</p></body></html>'\n", "utf8");
    await chmod(binary, 0o755);
    process.env.CRAWL_CHROMIUM_PATH = binary;

    const html = await renderPageHtml("https://example.com/page");
    expect(html).toContain("Rendered");
    expect(html).toContain("Body from the browser.");
  });
});
