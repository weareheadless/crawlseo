import { REMEDIATION } from "./remediation";

const TITLE = "DUPLICATE_TITLE";
const DESCRIPTION = "DUPLICATE_DESCRIPTION";

type MetadataPage = {
  url: string;
  title: string | null;
  titles: string[];
  description: string | null;
};

function groupReference(groupFirstUrl: string, groupSize: number) {
  return { groupFirstUrl, groupSize };
}

/** One issue per affected page, with the complete membership on the first URL only. */
export function buildDuplicateMetadataIssues(pages: MetadataPage[]) {
  const byTitle = new Map<string, string[]>();
  const byDescription = new Map<string, string[]>();
  const add = (groups: Map<string, string[]>, value: string, url: string) => {
    const urls = groups.get(value);
    if (urls) urls.push(url);
    else groups.set(value, [url]);
  };

  for (const page of pages) {
    // Multiple title tags are already a distinct page-level finding.
    if (page.title && page.titles.length <= 1) add(byTitle, page.title, page.url);
    if (page.description) add(byDescription, page.description, page.url);
  }

  return ([TITLE, DESCRIPTION] as const).flatMap((type) => {
    const isTitle = type === TITLE;
    const groups = isTitle ? byTitle : byDescription;
    return Array.from(groups).flatMap(([value, urls]) => {
      if (urls.length < 2) return [];
      const message = isTitle
        ? `Duplicate title shared by ${urls.length} pages`
        : `Duplicate meta description on ${urls.length} pages`;
      const reference = groupReference(urls[0], urls.length);
      const metadata = isTitle ? { title: value } : { description: value };
      return urls.map((url, index) => ({
        url,
        type,
        severity: isTitle ? "WARNING" as const : "INFO" as const,
        message,
        details: {
          ...metadata,
          ...(index === 0 ? { urls } : reference),
          howToFix: REMEDIATION[type]?.howToFix,
        },
      }));
    });
  });
}

/** Old cross-page issues all carry the same ordered membership, even across read batches. */
export function compactLegacyDuplicateDetails(type: string, url: string, details: unknown): unknown {
  const field = type === TITLE ? "title" : type === DESCRIPTION ? "description" : null;
  if (!field || !details || typeof details !== "object" || Array.isArray(details)) return details;

  const record = details as Record<string, unknown>;
  const { urls } = record;
  if (
    typeof record[field] !== "string" ||
    !Array.isArray(urls) ||
    urls.length < 2 ||
    typeof urls[0] !== "string" ||
    url === urls[0]
  ) return details;

  const compact: Record<string, unknown> = { ...record, ...groupReference(urls[0], urls.length) };
  delete compact.urls;
  return compact;
}
