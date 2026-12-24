/**
 * Every crawl covers the whole site. This ceiling only stops an endless URL
 * space (calendars, faceted filters); a crawl that reaches it counts as capped
 * (`pagesFound >= maxPages`) and the monthly review says so. There is no
 * per-trigger page budget: every trigger crawls to this ceiling, and the crawl
 * row records it as `maxPages`.
 */
export const CRAWL_PAGE_CEILING = 2000;
