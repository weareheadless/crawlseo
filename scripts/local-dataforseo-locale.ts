import { DATAFORSEO_LOCATION_CODES } from "@/lib/dataforseo/locale";

/**
 * Resolve the monthly bundle's local locale for a preview without consulting
 * DataForSEO credentials or its live locale catalog.
 */
export function localDataForSeoLocale(language: string, country: string): {
  languageCode: string;
  locationCode: number;
} {
  const normalizedCountry = country.trim().toUpperCase();
  const locationCode = DATAFORSEO_LOCATION_CODES[normalizedCountry];
  if (!locationCode) {
    throw new Error(`no local DataForSEO location code is known for ${normalizedCountry || country}; preview locale is unresolved`);
  }
  const languageCode = language.trim().toLowerCase().split("-", 1)[0];
  if (!languageCode) throw new Error("no local DataForSEO language is known; preview locale is unresolved");
  return { languageCode, locationCode };
}
