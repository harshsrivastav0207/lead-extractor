import { NextResponse } from "next/server";

function parseSearchQuery(query: string) {
  const cleaned = query.trim();

  const match = cleaned.match(/^(.+?)\s+in\s+(.+)$/i);

  if (match) {
    return {
      searchTerm: match[1].trim(),
      location: match[2].trim(),
    };
  }

  return {
    searchTerm: cleaned,
    location: "",
  };
}

type CacheEntry = {
  value: { count: number; queries: string[]; results: any[] };
  expires: number;
};

const cache = new Map<string, CacheEntry>();
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX = 20;

function cacheGet(key: string) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expires) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key: string, value: CacheEntry["value"]) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { value, expires: Date.now() + CACHE_TTL });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { queries, maxResults, includeEmails } = body;

    if (!Array.isArray(queries) || queries.length === 0) {
      return NextResponse.json(
        { error: "Please enter at least one search query." },
        { status: 400 }
      );
    }

    const cleanedQueries = queries
      .map((q: unknown) => (typeof q === "string" ? q.trim() : ""))
      .filter((q: string) => q.length > 0);

    if (cleanedQueries.length === 0) {
      return NextResponse.json(
        { error: "Please enter at least one valid search query." },
        { status: 400 }
      );
    }

    const allowedLimits = [10, 25, 50, 100];

    const requestedLimit = Number(maxResults);

    const selectedLimit = allowedLimits.includes(requestedLimit)
      ? requestedLimit
      : 10;

    const emailsOn = includeEmails === true;

    const cacheKey = JSON.stringify({
      queries: cleanedQueries,
      limit: selectedLimit,
      includeEmails: emailsOn,
    });

    const cached = cacheGet(cacheKey);
    if (cached) {
      return NextResponse.json(cached);
    }

    const apiToken = process.env.APIFY_API_TOKEN;

    if (!apiToken) {
      return NextResponse.json(
        { error: "Server configuration error: API token missing." },
        { status: 500 }
      );
    }

    const actorId = "compass~crawler-google-places";

    const apifyUrl =
      `https://api.apify.com/v2/acts/${actorId}` +
      `/run-sync-get-dataset-items?token=${apiToken}`;

    let allResults: any[] = [];

    try {
      const perQuery = await Promise.all(
        cleanedQueries.map(async (query: string) => {
          const { searchTerm, location } = parseSearchQuery(query);

          const apifyInput: Record<string, unknown> = {
            searchStringsArray: [searchTerm],

            maxCrawledPlacesPerSearch: selectedLimit,

            language: "en",

            scrapeContacts: emailsOn,
            maximumLeadsEnrichmentRecords: 0,

            maxReviews: 0,
            maxImages: 0,
            includeWebResults: false,
            scrapeDirectories: false,
            scrapePlaceDetailPage: false,
            enableCompetitorAnalysis: false,
          };

          if (location) {
            apifyInput.locationQuery = location;
          }

          const apifyResponse = await fetch(apifyUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(apifyInput),
          });

          if (!apifyResponse.ok) {
            const errorText = await apifyResponse.text();

            console.error("Apify error:", errorText);

            throw new Error(query);
          }

          const rawData = await apifyResponse.json();

          if (Array.isArray(rawData)) {
            return rawData;
          }
          return [];
        })
      );

      for (const r of perQuery) {
        allResults.push(...r);
      }
    } catch (err) {
      const query = err instanceof Error ? err.message : cleanedQueries[0];
      return NextResponse.json(
        { error: `Failed to fetch data for: ${query}` },
        { status: 502 }
      );
    }

    const seen = new Set<string>();
    const deduped: any[] = [];

    for (const item of allResults) {
      const name = (item.title || item.name || "")
        .toLowerCase()
        .trim();

      const phone = (
        item.phone ||
        item.phoneUnformatted ||
        ""
      ).trim();

      const address = (item.address || "")
        .toLowerCase()
        .trim();

      const key = `${name}|${phone || address}`;

      if (name && !seen.has(key)) {
        seen.add(key);
        deduped.push(item);
      }
    }

    const normalizedResults = deduped.map((item, index) => ({
      serial: index + 1,

      name: item.title || item.name || null,

      phone:
        item.phone ||
        item.phoneUnformatted ||
        null,

      email:
        item.email ||
        (Array.isArray(item.emails)
          ? item.emails[0]
          : null) ||
        null,

      address:
        item.address ||
        item.street ||
        null,

      city: item.city || null,

      state: item.state || null,

      country:
        item.country ||
        item.countryCode ||
        null,

      postalCode:
        item.postalCode ||
        null,

      latitude:
        item.location?.lat ??
        item.latitude ??
        null,

      longitude:
        item.location?.lng ??
        item.longitude ??
        null,

      website:
        item.website ||
        item.webSite ||
        item.web_site ||
        null,

      category:
        item.categoryName ||
        (Array.isArray(item.categories)
          ? item.categories[0]
          : item.category) ||
        null,

      source: "Google Maps via Apify",

      sourceUrl:
        item.url ||
        null,
    }));

    const payload = {
      count: normalizedResults.length,
      queries: cleanedQueries,
      results: normalizedResults,
    };

    cacheSet(cacheKey, payload);

    return NextResponse.json(payload);
  } catch (error) {
    console.error("Route error:", error);

    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 }
    );
  }
}
