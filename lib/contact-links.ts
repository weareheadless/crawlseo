/**
 * Direct contact links are a conversion step without a crawled action page.
 *
 * A phone, mail, SMS or messaging-app link reaches a person, so a page with one
 * has a next step even when the destination is not an HTML page in the crawl.
 * These are facts about the URL scheme or host, not about any tenant or industry.
 */

const CONTACT_SCHEMES = new Set(["tel:", "mailto:", "sms:", "whatsapp:"]);

const MESSAGING_HOSTS = [
  "wa.me",
  "whatsapp.com",
  "whatsapp.net",
  "t.me",
  "telegram.me",
  "telegram.dog",
  "m.me",
  "messenger.com",
  "signal.me",
  "signal.org",
  "vb.me",
  "viber.com",
  "line.me",
  "wechat.com",
];

function hostMatches(hostname: string, host: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.$/, "");
  return clean === host || clean.endsWith(`.${host}`);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** True when a target URL is a direct contact or messaging destination. */
export function isContactLinkTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  for (const scheme of CONTACT_SCHEMES) {
    if (lower.startsWith(scheme)) {
      const rest = safeDecode(lower.slice(scheme.length).replace(/^\/+/, "").replace(/\?.*$/, "").trim());
      return rest.length > 0;
    }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (MESSAGING_HOSTS.some((host) => hostMatches(parsed.hostname, host))) return true;
      if (parsed.protocol === "whatsapp:") return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Normalize an anchor href to a contact target. Non-http contact schemes keep
 * their scheme; http(s) messaging links keep their normalized URL.
 */
export function normalizeContactHref(raw: string, base: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const scheme of CONTACT_SCHEMES) {
    if (lower.startsWith(scheme)) {
      const rest = trimmed.slice(scheme.length).replace(/^\/+/, "").trim();
      if (!rest) return null;
      return `${scheme}${rest}`;
    }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed, base);
      if (!MESSAGING_HOSTS.some((host) => hostMatches(parsed.hostname, host))) return null;
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return null;
    }
  }
  const relative = new URL(trimmed, base);
  if (!MESSAGING_HOSTS.some((host) => hostMatches(relative.hostname, host))) return null;
  relative.hash = "";
  return relative.toString();
}

/** Prisma filter fragments for stored links that may be contact links. */
export function contactLinkWhere() {
  return [
    { targetUrl: { startsWith: "tel:" } },
    { targetUrl: { startsWith: "mailto:" } },
    { targetUrl: { startsWith: "sms:" } },
    { targetUrl: { startsWith: "whatsapp:" } },
    ...MESSAGING_HOSTS.map((host) => ({ targetUrl: { contains: host } as never })),
  ];
}
