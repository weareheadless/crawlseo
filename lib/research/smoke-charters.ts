import type { BuildResearchPlanInput } from "@/lib/research/plan";

/**
 * The three synthetic charters for the research-plan smoke.
 *
 * These are fixture businesses, not customers: `.example` domains, invented
 * names, and a frozen evidence packet so the same prompt is produced on every
 * run. Nothing here is read by the product code; the smoke script and its test
 * are the only consumers.
 *
 * The point of the smoke is to read three plans and ask whether each question
 * is specific to that business, states the decision and success measure, and
 * could produce something an owner would publish. A prompt change that loses
 * that specificity fails the smoke, and these fixtures are how it is noticed.
 *
 * The charters deliberately differ in shape: one city with emergency demand,
 * three seasonal leisure locations selling to other countries, and a national
 * B2B practice with a long sales cycle and no service area at all.
 */

export type ResearchSmokeCharter = {
  key: string;
  label: string;
  input: BuildResearchPlanInput;
};

/**
 * Frozen evidence: every fixture plans against the same "now", so a diff in the
 * smoke output is a diff in the prompt or the model, never in the clock.
 */
const FROZEN_NOW = new Date("2026-12-01T00:00:00.000Z");

export const RESEARCH_SMOKE_CHARTERS: ResearchSmokeCharter[] = [
  {
    key: "local-plumber",
    label: "Northline Plumbing — one city, emergency service, price-sensitive",
    input: {
      brief: {
        siteId: "smoke_local_plumber",
        projectId: null,
        domain: "northlineplumbing.example",
        language: "en",
        country: "US",
        market: "United States",
        audienceMarket: "Austin, Texas",
        audienceCountry: "US",
        audience:
          "Homeowners and small commercial property managers in Austin who need a licensed plumber, often in an emergency",
        topics: ["emergency plumbing", "water heater replacement", "slab leak repair"],
        goals: ["more booked calls", "fewer price shoppers"],
        facts: [
          {
            field: "business_name",
            value: "Northline Plumbing",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "service_area",
            value: "Austin, Texas only. One city, no surrounding metro or suburbs.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "services",
            value:
              "Emergency call-outs, residential and light commercial plumbing, water-heater repair and replacement, slab leak detection and repair.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "pricing",
            value:
              "Diagnostic visit is $95 and is waived when the customer books the repair. Water-heater installation runs $1,800 to $3,200 depending on tank size and venting.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "availability",
            value: "24/7 emergency call-outs with two service trucks; same-day arrival promised inside Austin.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "seasonality",
            value:
              "Freeze events in January and February produce a burst of burst-pipe and no-hot-water calls; demand is steady the rest of the year.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "differentiators",
            value: "A licensed master plumber on every job, not a helper sent alone; written price before work starts.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
        ],
        unconfirmedFacts: [],
        withheldFields: ["owner_contact_details"],
      },
      context: {
        location: "Austin, Texas",
        audienceCountries: ["US"],
        audienceLanguages: ["en"],
      },
      policy: {
        cadence: "weekly",
        goals: ["more booked calls", "fewer price shoppers"],
        exclusions: ["do not target surrounding metros or franchise expansion"],
        recencyDays: 90,
        monthlyBudget: 9,
      },
      signals: {
        topQueries: [
          { query: "emergency plumber austin", clicks: 148, impressions: 2_940, position: 6.2 },
          { query: "water heater replacement cost", clicks: 63, impressions: 1_780, position: 11.4 },
          { query: "slab leak repair", clicks: 41, impressions: 960, position: 9.8 },
          { query: "plumber near me austin tx", clicks: 88, impressions: 3_620, position: 8.1 },
          { query: "northline plumbing", clicks: 27, impressions: 61, position: 1.4 },
          { query: "emergency plumber open now", clicks: 19, impressions: 1_240, position: 18.6 },
        ],
        topQueryCount: 128,
        topPages: [
          { url: "https://northlineplumbing.example/services/emergency-plumbing", clicks: 172, impressions: 3_180 },
          { url: "https://northlineplumbing.example/services/water-heater", clicks: 96, impressions: 2_240 },
          { url: "https://northlineplumbing.example/pricing", clicks: 54, impressions: 1_410 },
        ],
        topPageCount: 9,
        crawl: {
          pagesFound: 34,
          issuesFound: 12,
          healthScore: 71,
          finishedAt: "2026-11-28T06:12:00.000Z",
        },
        competitors: ["Radiant Plumbing", "ABC Home & Commercial"],
        priorFindings: [
          {
            type: "knowledge_gap",
            theme: "emergency fee versus diagnostic fee",
            summary:
              "Owners cannot tell the emergency call-out fee from the $95 diagnostic fee; the pricing page shows numbers that read as two names for one charge.",
            createdAt: "2026-11-20T00:00:00.000Z",
          },
        ],
        now: FROZEN_NOW,
      },
    },
  },
  {
    key: "multi-location-hospitality",
    label: "Casa Marea — three seasonal boutique hotels selling to international guests",
    input: {
      brief: {
        siteId: "smoke_multi_location_hospitality",
        projectId: null,
        domain: "casamarea.example",
        language: "en",
        country: "MX",
        market: "Mexico",
        audienceMarket: "Mexican Caribbean and Bacalar, sold to US, Canadian and European travellers",
        audienceCountry: null,
        audience:
          "US, Canadian and European travellers booking boutique stays of two to five nights in Tulum, Playa del Carmen or Bacalar",
        topics: [
          "boutique hotels tulum",
          "adults only hotels playa del carmen",
          "bacalar lagoon hotels",
          "direct booking offers",
        ],
        goals: ["more direct bookings", "higher shoulder-season occupancy"],
        facts: [
          {
            field: "business_name",
            value: "Casa Marea",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "locations",
            value:
              "Three boutique hotels: Tulum, Playa del Carmen and Bacalar. Each property has its own page and its own front desk.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "audience_origin",
            value: "Mostly international guests from the United States, Canada, the United Kingdom, Germany and Spain.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "seasonality",
            value:
              "High season runs December to April. Shoulder months are May, June and November. September and October are the weakest months.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "rates",
            value: "Nightly rates are $220 to $480. A two-night minimum applies in high season.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "channel",
            value:
              "Direct bookings through the site compete with Booking.com and Expedia, which take 15 to 18 percent commission.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "offers",
            value:
              "An offers page carries shoulder-season packages and longer-stay rates; the owner will not discount December to April.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "differentiators",
            value:
              "The Playa del Carmen property is adults only and the Bacalar property sits on the lagoon; Tulum is the largest with a pool bar.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
        ],
        unconfirmedFacts: [],
        withheldFields: [],
      },
      context: {
        location: null,
        audienceCountries: ["US", "CA", "GB", "DE", "ES"],
        audienceLanguages: ["en", "es"],
      },
      policy: {
        cadence: "weekly",
        goals: ["grow direct bookings", "lift shoulder-season occupancy"],
        exclusions: ["do not discount high-season rates", "no OTA-only promotion"],
        recencyDays: 90,
        monthlyBudget: 9,
      },
      signals: {
        topQueries: [
          { query: "tulum boutique hotel", clicks: 412, impressions: 28_400, position: 14.6 },
          { query: "playa del carmen adults only", clicks: 226, impressions: 15_900, position: 9.3 },
          { query: "bacalar lagoon hotel", clicks: 181, impressions: 9_700, position: 7.8 },
          { query: "tulum hotels with private plunge pool", clicks: 74, impressions: 6_800, position: 22.1 },
          { query: "casa marea tulum", clicks: 133, impressions: 402, position: 1.6 },
          { query: "boutique hotels riviera maya", clicks: 96, impressions: 11_200, position: 26.4 },
        ],
        topQueryCount: 214,
        topPages: [
          { url: "https://casamarea.example/tulum", clicks: 386, impressions: 21_600 },
          { url: "https://casamarea.example/playa-del-carmen", clicks: 241, impressions: 13_800 },
          { url: "https://casamarea.example/bacalar", clicks: 198, impressions: 9_100 },
          { url: "https://casamarea.example/offers", clicks: 112, impressions: 4_300 },
        ],
        topPageCount: 18,
        crawl: {
          pagesFound: 58,
          issuesFound: 21,
          healthScore: 78,
          finishedAt: "2026-11-29T09:45:00.000Z",
        },
        competitors: ["Habitas", "Nomade", "Hotel Bardo"],
        priorFindings: [
          {
            type: "guest_question",
            theme: "direct booking versus OTA price parity",
            summary:
              "Guests keep asking whether booking direct is cheaper than the OTA rate, and no page answers the comparison or names the commission difference.",
            createdAt: "2026-11-18T00:00:00.000Z",
          },
        ],
        now: FROZEN_NOW,
      },
      requiredQuestions: [
        "Which shoulder-season month can Casa Marea fill without discounting high season?",
      ],
    },
  },
  {
    key: "b2b-consultancy",
    label: "Meridian Ops — national B2B consulting, long cycle, few high-value clients",
    input: {
      brief: {
        siteId: "smoke_b2b_consultancy",
        projectId: null,
        domain: "meridianops.example",
        language: "en",
        country: "US",
        market: "United States",
        audienceMarket: "United States, national",
        audienceCountry: "US",
        audience:
          "Operations directors and owners at logistics firms with 20 to 200 staff who are weighing a first or second operations consultant",
        topics: ["warehouse throughput", "fleet utilisation", "ERP selection"],
        goals: ["qualified discovery calls"],
        facts: [
          {
            field: "business_name",
            value: "Meridian Ops",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "service_model",
            value:
              "National practice working remotely and on site at client warehouses; there is no local service area and no walk-in business.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "engagement_size",
            value:
              "Engagements run $45,000 to $120,000. The owner takes four to six new clients a year and turns down smaller work.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "sales_cycle",
            value:
              "Three to six months from first contact to signed scope, with four to seven touches and a business case reviewed by the client's finance team.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "services",
            value:
              "Warehouse throughput improvement, fleet utilisation audits, and ERP or WMS selection support.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "audience_size",
            value:
              "Best fit is a logistics firm with 20 to 200 staff and an operations lead who owns the problem; below 20 staff the fee is out of reach.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
          {
            field: "differentiators",
            value:
              "Consultants who have run logistics operations themselves, fixed-fee phases, and a written business case before the engagement starts.",
            status: "owner_confirmed",
            kind: "owner_input",
            sourceUrl: null,
          },
        ],
        unconfirmedFacts: [],
        withheldFields: [],
      },
      context: {
        location: null,
        audienceCountries: ["US"],
        audienceLanguages: ["en"],
      },
      policy: {
        cadence: "monthly",
        goals: ["qualified discovery calls"],
        exclusions: ["no regional or city landing pages", "no small-business or software-vendor positioning"],
        recencyDays: 120,
        monthlyBudget: 9,
      },
      signals: {
        topQueries: [
          { query: "warehouse throughput consultant", clicks: 22, impressions: 1_480, position: 18.2 },
          { query: "fleet utilization audit", clicks: 14, impressions: 690, position: 12.7 },
          { query: "erp selection consultant", clicks: 31, impressions: 2_260, position: 24.5 },
          { query: "logistics operations consultant", clicks: 18, impressions: 3_940, position: 31.8 },
          { query: "wms implementation partner", clicks: 9, impressions: 1_120, position: 41.3 },
          { query: "meridian ops", clicks: 26, impressions: 44, position: 1.2 },
        ],
        topQueryCount: 61,
        topPages: [
          { url: "https://meridianops.example/services/warehouse-throughput", clicks: 38, impressions: 1_960 },
          { url: "https://meridianops.example/case-studies", clicks: 24, impressions: 880 },
          { url: "https://meridianops.example/insights/erp-selection", clicks: 17, impressions: 1_240 },
        ],
        topPageCount: 12,
        crawl: {
          pagesFound: 22,
          issuesFound: 6,
          healthScore: 83,
          finishedAt: "2026-11-30T04:20:00.000Z",
        },
        competitors: [
          "Accenture",
          "Deloitte Supply Chain",
          "LeanCor",
          "Transformance Advisors",
        ],
        priorFindings: [
          {
            type: "content_gap",
            theme: "case-study proof",
            summary:
              "Case studies report percentage improvements with no starting baseline or engagement scope, so a buyer cannot tell whether the result applies to a 60-staff firm.",
            createdAt: "2026-11-16T00:00:00.000Z",
          },
        ],
        now: FROZEN_NOW,
      },
    },
  },
];
