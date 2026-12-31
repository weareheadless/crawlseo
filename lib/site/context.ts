import type { PrismaClient } from "@prisma/client";
import { isTrustedKnowledgeFact } from "@/lib/projects/business-knowledge-facts";

/**
 * The site's own facts, resolved once.
 *
 * Before this module every consumer answered "what language / country / market /
 * location is this site?" for itself, and each answer was a `?? "en"` or a
 * hardcoded list of places. That is why the same bug kept reappearing in a new
 * file every week: asking was optional.
 *
 * Now the question has one answer, computed in one place, with the provenance of
 * each field recorded. A caller that needs a locale takes a `SiteContext`; it
 * cannot invent one.
 */

export type ContextSource =
  | "business_knowledge"
  | "site_profile"
  | "domain_tld"
  | "language"
  | "unknown";

export type SiteContext = {
  siteId: string;
  projectId: string | null;
  domain: string;
  /** BCP-47 primary subtag, lower-case: "fr", "en", "de". */
  language: string;
  /** ISO-3166 alpha-2 upper-case, or null when the site genuinely has no market. */
  country: string | null;
  /** The market as the owner wrote it ("France", "Normandie", "United States"). */
  market: string | null;
  /**
   * Where the audience searches, which is not where the business sits.
   *
   * A Tulum agency selling to US buyers competes in google.com/en-US, and its
   * keyword data has to come from there. Measuring the business's own country
   * instead answers a question nobody asked — and for Mexico it fails outright,
   * because DataForSEO has no English keyword data for that market.
   */
  audienceMarket: string | null;
  audienceCountry: string | null;
  /**
   * Every market the owner sells into, primary first.
   *
   * Susi Macdonald sells to US and Canadian buyers. One monthly bundle cannot
   * measure both without doubling its cost, so the primary market is measured
   * and the rest are reported as not measured that month — never silently
   * assumed to behave like the primary.
   */
  audienceCountries: string[];
  /**
   * The language(s) the audience searches in, lower-case primary subtags.
   * Empty when the owner has not said; the site language is not a substitute.
   */
  audienceLanguages: string[];
  /** A place to name in generated assets: town, region or service area. */
  location: string | null;
  topics: string[];
  audience: string | null;
  source: {
    language: ContextSource;
    country: ContextSource;
    location: ContextSource;
    audienceCountry: ContextSource;
  };
};

/**
 * The country a provider call should measure: where the audience searches,
 * falling back to where the business sits.
 *
 * Susi Macdonald sells Playa del Carmen property to US and Canadian buyers.
 * Keyword data, SERPs and AI answers have to come from the buyers' market, not
 * from Mexico: an English query measured against MX returns nothing, and a
 * Spanish-market SERP describes a different competition. Every consumer that
 * asks "which country?" takes this, so the answer cannot drift per module.
 */
export function providerCountry(context: SiteContext): string | null {
  return context.audienceCountry ?? context.country;
}

export class MissingSiteContextError extends Error {
  readonly siteId: string;
  readonly field: "language";
  constructor(siteId: string, message: string) {
    super(message);
    this.name = "MissingSiteContextError";
    this.siteId = siteId;
    this.field = "language";
  }
}

const TLD_COUNTRY: Record<string, string> = {
  uk: "GB", fr: "FR", de: "DE", es: "ES", it: "IT", pt: "PT", nl: "NL", be: "BE", ch: "CH",
  at: "AT", ca: "CA", mx: "MX", br: "BR", us: "US", co: "US", ie: "IE", au: "AU",
  nz: "NZ", jp: "JP", pl: "PL", se: "SE", dk: "DK", no: "NO", fi: "FI",
};

const TLD_LANGUAGE: Record<string, string> = {
  uk: "en", fr: "fr", de: "de", es: "es", it: "it", pt: "pt", nl: "nl", be: "nl", ch: "de",
  at: "de", ca: "en", mx: "es", br: "pt", us: "en", co: "en", ie: "en", au: "en",
  nz: "en", jp: "ja", pl: "pl", se: "sv", dk: "da", no: "no", fi: "fi",
};

/** Languages that name one market strongly enough to be a country signal. */
const LANGUAGE_COUNTRY: Record<string, string> = {
  fr: "FR", de: "DE", es: "ES", it: "IT", pt: "PT", nl: "NL", ja: "JP", pl: "PL",
  sv: "SE", da: "DK", no: "NO", fi: "FI",
};

const COUNTRY_WORDS: Array<[RegExp, string]> = [
  [/mexi|méxi|mexique/, "MX"],
  [/france|français|francais|french|normandie|bretagne|provence|occitanie/, "FR"],
  [/spain|españa|espagne|spanish|español/, "ES"],
  [/united kingdom|\buk\b|royaume-uni|angleterre|england|scotland|wales/, "GB"],
  [/canada|québec|quebec/, "CA"],
  [/belgi|belgique|belgië/, "BE"],
  [/suisse|switzerland|schweiz/, "CH"],
  [/ital|italia|italie/, "IT"],
  [/german|deutschland|allemagne/, "DE"],
  [/portug|português|portugais/, "PT"],
  [/netherlands|nederland|pays-bas|holland/, "NL"],
  [/united states|\busa\b|\bu\.s\.|\bamerica\b/, "US"],
];

/**
 * ISO-3166 alpha-2 codes we accept verbatim. Owners write "US", not
 * "United States", and a market stated as "US" was being ignored — which is how a
 * US-audience site ended up measured against Mexico.
 */
const ISO_COUNTRY_CODES = new Set([
  "US", "GB", "CA", "MX", "FR", "ES", "IT", "DE", "PT", "NL", "BE", "CH", "AT",
  "IE", "SE", "NO", "DK", "FI", "PL", "CZ", "GR", "TR", "RU", "UA", "RO", "HU",
  "AU", "NZ", "JP", "KR", "CN", "HK", "TW", "SG", "MY", "TH", "VN", "PH", "ID",
  "IN", "PK", "AE", "SA", "IL", "ZA", "NG", "KE", "EG", "MA", "BR", "AR", "CL",
  "CO", "PE", "UY", "EC", "VE", "CR", "PA", "GT", "DO", "PR",
]);

/** Country named by free text, or null. It never guesses. */
export function countryFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (/^[a-z]{2}$/i.test(trimmed) && ISO_COUNTRY_CODES.has(trimmed.toUpperCase())) {
    return trimmed.toUpperCase();
  }
  const value = text.toLowerCase();
  for (const [pattern, code] of COUNTRY_WORDS) if (pattern.test(value)) return code;
  return null;
}

/** Country and language implied by the registrable domain's TLD, or null. */
export function tldSignals(domain: string | null | undefined): { country: string | null; language: string | null } {
  const host = (domain ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].trim();
  if (!host || !host.includes(".")) return { country: null, language: null };
  const parts = host.split(".");
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2] ?? "";
  // co.uk, com.au, co.nz: the country is the last label, the registrable part
  // sits one level up.
  const tld = ["co", "com", "org", "net", "ac", "gov"].includes(secondLast) && last.length === 2 ? last : last;
  return { country: TLD_COUNTRY[tld] ?? null, language: TLD_LANGUAGE[tld] ?? null };
}

function firstString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const found = value.find((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    if (found) return found.trim();
  }
  return null;
}

function factValue(fields: Record<string, unknown>, key: string): unknown {
  const entry = fields[key];
  if (entry && typeof entry === "object" && "value" in (entry as Record<string, unknown>)) {
    return (entry as Record<string, unknown>).value;
  }
  return entry;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

export type ContextDb = Pick<PrismaClient, "site" | "siteProfile" | "businessKnowledgeDocument"> &
  // `keyword` is optional so a caller that does not pass it still works: a
  // profile-only context is valid, and the measured countries are additive.
  Partial<Pick<PrismaClient, "keyword">>;

export type BusinessKnowledgeSplit = {
  documentId: string | null;
  revision: number | null;
  acceptedRevision: number | null;
  /** Facts a prompt may state: accepted, or the owner's own input. */
  trustedFields: Record<string, unknown>;
  /** AI observations and research proposals; never stated as fact. */
  unconfirmedFields: Record<string, unknown>;
};

function sameFact(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => sameFact(entry, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => key in rightRecord && sameFact(leftRecord[key], rightRecord[key]));
}

/**
 * Read a project's business knowledge split into trusted and unconfirmed facts.
 *
 * A fact is trusted when it is in the accepted revision, or when it was written
 * by the owner (`owner_input` / `owner_confirmed`) even in a working revision.
 * Working-revision AI observations and research proposals stay unconfirmed so no
 * prompt treats them as a business fact.
 */
export async function readBusinessKnowledgeSplit(
  db: Pick<PrismaClient, "businessKnowledgeDocument">,
  projectId: string | null | undefined
): Promise<BusinessKnowledgeSplit | null> {
  if (!projectId || !db?.businessKnowledgeDocument?.findUnique) return null;
  const document = await db.businessKnowledgeDocument.findUnique({
    where: { projectId },
    select: {
      id: true,
      logicalId: true,
      revision: true,
      acceptedRevision: true,
      revisions: { orderBy: { revision: "desc" }, select: { revision: true, fields: true } },
    },
  });
  if (!document) return null;
  const snapshot = (revision: number, kind: string): Record<string, unknown> => {
    const fields = document.revisions?.find((row) => row.revision === revision)?.fields;
    if (!Number.isInteger(revision) || revision < 1 || revision > document.revision ||
      !fields || typeof fields !== "object" || Array.isArray(fields)) {
      throw new Error(`The ${kind} business knowledge revision is missing or malformed`);
    }
    return fields;
  };
  const latestFields = snapshot(document.revision, "working");
  const acceptedFields = document.acceptedRevision == null ? {} : snapshot(document.acceptedRevision, "accepted");
  const acceptedIsLatest = document.acceptedRevision === document.revision;
  const trustedFields: Record<string, unknown> = {};
  const unconfirmedFields: Record<string, unknown> = {};

  for (const [field, value] of Object.entries(latestFields)) {
    // Measurement coordinates have their own site-scoped, accepted-only reader.
    if (field === "mapsPoints") continue;
    const acceptedValue = field in acceptedFields ? acceptedFields[field] : undefined;
    if (acceptedIsLatest || (acceptedValue !== undefined && sameFact(acceptedValue, value))) {
      trustedFields[field] = value;
    } else if (isTrustedKnowledgeFact(value)) {
      trustedFields[field] = value;
    } else if (acceptedValue !== undefined) {
      // The owner accepted one value; a later unconfirmed working value must not
      // replace it in the trusted view. It is still visible as unconfirmed.
      trustedFields[field] = acceptedValue;
      unconfirmedFields[field] = value;
    } else {
      unconfirmedFields[field] = value;
    }
  }
  for (const [field, value] of Object.entries(acceptedFields)) {
    if (field === "mapsPoints") continue;
    if (!(field in latestFields)) trustedFields[field] = value;
  }

  return {
    documentId: typeof document.logicalId === "string" ? document.logicalId : typeof document.id === "string" ? document.id : null,
    revision: typeof document.revision === "number" ? document.revision : null,
    acceptedRevision: typeof document.acceptedRevision === "number" ? document.acceptedRevision : null,
    trustedFields,
    unconfirmedFields,
  };
}

/**
 * The trusted business facts for a project: the accepted revision plus the
 * owner's own writes in the working revision. Prompts read this; unconfirmed
 * observations stay out.
 */
export async function businessKnowledgeFields(
  db: Pick<PrismaClient, "businessKnowledgeDocument">,
  projectId: string | null | undefined
): Promise<Record<string, unknown>> {
  const split = await readBusinessKnowledgeSplit(db, projectId);
  return split?.trustedFields ?? {};
}

/**
 * The countries this site was measured in, as alpha-2 codes, strongest first.
 *
 * Reads rows the GSC sync already wrote. Returns nothing when the measurement does not
 * support a market claim — a scattered audience names no country, which is the same rule
 * the bundle applies. A failure returns nothing rather than throwing: measured countries
 * are additive to a context that may already be complete.
 */
async function measuredAudienceCountries(
  keyword: Pick<PrismaClient, "keyword">["keyword"],
  site: { id: string; projectId: string | null; domain: string }
): Promise<string[]> {
  try {
    const rows = await keyword.findMany({
      where: { siteId: site.id, site: { projectId: site.projectId, domain: site.domain, retiredAt: null }, country: { not: "" } },
      select: { country: true, impressions: true },
    });
    // Both helpers live in the research layer; imported lazily here so the site-context
    // reader does not pull the research bundle into every consumer.
    const { countrySplit, measureMarket, alpha2ForGscCountry } = await import("@/lib/research/measured-market");
    const market = measureMarket(countrySplit(rows));
    return market.countries
      .map((country) => alpha2ForGscCountry(country))
      .filter((code): code is string => Boolean(code));
  } catch {
    return [];
  }
}

export async function resolveSiteContext(db: ContextDb, siteId: string): Promise<SiteContext> {
  const site = await db.site.findUnique({
    where: { id: siteId, retiredAt: null, OR: [{ projectId: null }, { project: { retiredAt: null } }] },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new Error(`Site ${siteId} not found`);

  const [profile, fields] = await Promise.all([
    db.siteProfile.findUnique({
      where: {
        siteId, OR: [{ projectId: null }, { projectId: site.projectId }],
        site: { projectId: site.projectId, domain: site.domain, retiredAt: null },
      },
      select: { projectId: true, language: true, topics: true, audience: true, constraints: true },
    }),
    businessKnowledgeFields(db, site.projectId),
  ]);
  if (profile?.projectId != null && profile.projectId !== site.projectId) {
    throw new Error("Site profile belongs to a different project");
  }

  const constraints = profile?.constraints && typeof profile.constraints === "object" && !Array.isArray(profile.constraints)
    ? profile.constraints as Record<string, unknown>
    : {};
  const tld = tldSignals(site.domain);

  // Language: the owner's knowledge, then the profile, then the domain. There is
  // no silent "en": a site that says nothing about itself is a configuration
  // error, not an English site.
  let language: string | null = null;
  let languageSource: ContextSource = "unknown";
  const knowledgeLanguage = firstString(factValue(fields, "language"));
  if (knowledgeLanguage) {
    language = knowledgeLanguage.toLowerCase().slice(0, 2);
    languageSource = "business_knowledge";
  } else if (typeof profile?.language === "string" && profile.language.trim()) {
    language = profile.language.trim().toLowerCase().slice(0, 2);
    languageSource = "site_profile";
  } else if (tld.language) {
    language = tld.language;
    languageSource = "domain_tld";
  }
  if (!language) {
    throw new MissingSiteContextError(
      siteId,
      `Site ${site.domain} has no language: set it in the site profile (or business knowledge) before running research.`
    );
  }

  // Market: the owner's words, then the profile's constraints.
  const market = firstString(factValue(fields, "market"))
    ?? (typeof constraints.market === "string" && constraints.market.trim() ? constraints.market.trim() : null);

  // Location: a place to name, not a country code.
  let location = firstString(factValue(fields, "location"));
  let locationSource: ContextSource = location ? "business_knowledge" : "unknown";
  if (!location) {
    const area = firstString(factValue(fields, "serviceArea"));
    if (area) {
      location = area;
      locationSource = "business_knowledge";
    } else if (market) {
      location = market;
      locationSource = "site_profile";
    }
  }

  // Audience market: stated by the owner, else named in the audience description.
  // A market the owner stated outranks a country inferred from the audience text.
  // Oceanic's audience reads "people considering training in Playa del Carmen",
  // which resolves to Mexico, while the owner had stated the market as US — the
  // audience's market is where they buy from, not where the course happens.
  const statedMarket = firstString(constraints.market) ?? firstString(factValue(fields, "market"));
  const audienceMarket = firstString(factValue(fields, "audienceMarket"))
    ?? firstString(factValue(fields, "targetMarket"))
    ?? firstString(constraints.audienceMarket)
    ?? firstString(constraints.targetMarket)
    ?? (statedMarket && countryFromText(statedMarket) ? statedMarket : null)
    ?? null;
  const audienceText = typeof profile?.audience === "string" ? profile.audience : null;
  const audienceCountry = countryFromText(audienceMarket) ?? countryFromText(audienceText);
  let audienceSource: ContextSource = audienceCountry ? "site_profile" : "unknown";
  if (audienceCountry && firstString(factValue(fields, "audienceMarket"))) audienceSource = "business_knowledge";

  const declaredMarkets = [
    ...stringList(factValue(fields, "audienceMarkets")),
    ...stringList(constraints.audienceMarkets),
  ]
    .map((entry) => countryFromText(entry))
    .filter((code): code is string => Boolean(code));
  // T3: the countries the audience was *measured* in, not only the ones it was declared
  // in. `audienceCountries` is what lets the topic map scope a cluster to a country
  // instead of collapsing everything to `international`, so it has to carry the measured
  // set — otherwise a site whose profile names no market still looks market-less to the
  // map even when its Search Console data names two.
  //
  // Additive and best-effort: a stated country still leads, and a read failure leaves the
  // declared set exactly as it was.
  const measuredCountries = db.keyword ? await measuredAudienceCountries(db.keyword, site) : [];
  const audienceCountries = [
    ...new Set([audienceCountry, ...declaredMarkets, ...measuredCountries].filter((code): code is string => Boolean(code))),
  ];
  const audienceLanguages = [
    ...stringList(factValue(fields, "audienceLanguages")),
    ...stringList(constraints.audienceLanguages),
  ]
    .map((entry) => entry.toLowerCase().slice(0, 2))
    .filter((entry) => entry.length >= 2);

  // Business country: where the business is, which is not the audience's market.
  // A site can sell into the US from Mexico; taking `market` (an audience signal)
  // as the business country made Oceanic report "business in US".
  let country = countryFromText(location)
    ?? countryFromText(firstString(factValue(fields, "serviceArea")))
    ?? countryFromText(firstString(factValue(fields, "market")));
  let countrySource: ContextSource = country ? "business_knowledge" : "unknown";
  if (!country && tld.country) {
    country = tld.country;
    countrySource = "domain_tld";
  }
  if (!country && LANGUAGE_COUNTRY[language]) {
    country = LANGUAGE_COUNTRY[language];
    countrySource = "language";
  }

  return {
    siteId: site.id,
    projectId: site.projectId,
    domain: site.domain,
    language,
    country,
    market,
    location,
    audienceMarket,
    audienceCountry,
    audienceCountries,
    audienceLanguages: [...new Set(audienceLanguages)],
    topics: stringList(profile?.topics),
    audience: typeof profile?.audience === "string" && profile.audience.trim() ? profile.audience.trim() : null,
    source: { language: languageSource, country: countrySource, location: locationSource, audienceCountry: audienceSource },
  };
}
