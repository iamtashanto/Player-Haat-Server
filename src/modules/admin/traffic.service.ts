import { JWT } from "google-auth-library";
import { cachedReport } from "../../lib/cached-report.js";

type Days = 7 | 30 | 90;
type Report = {
  rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }>;
  metadata?: { subjectToThresholding?: boolean; timeZone?: string };
};
const metrics = ["activeUsers", "sessions", "screenPageViews"].map((name) => ({ name }));
const groups = {
  totals: [],
  daily: ["date"],
  pages: ["pagePath"],
  acquisition: ["sessionSource", "sessionMedium", "sessionDefaultChannelGroup"],
  countries: ["country"],
  bangladesh: ["region", "city"],
  devices: ["deviceCategory"],
  channels: ["sessionDefaultChannelGroup"],
  referrals: ["sessionSource"],
  landing: ["landingPage"],
  campaigns: ["sessionCampaignName"],
  mediums: ["sessionMedium"],
  browsers: ["browser"],
  systems: ["operatingSystem"],
};

export const trafficReport = cachedReport(async (days: Days) => {
  const property = process.env.GA4_PROPERTY_ID;
  const email = process.env.GA4_CLIENT_EMAIL;
  const key = process.env.GA4_PRIVATE_KEY?.replaceAll("\\n", "\n");
  if (!property || !/^\d+$/.test(property) || !email || !key) {
    return { configured: false as const };
  }

  const client = new JWT({ email, key, scopes: ["https://www.googleapis.com/auth/analytics.readonly"] });
  const reports = Object.entries(groups);
  const requests = reports.map(([group, dimensions]) => ({
    dateRanges: [{ startDate: `${days - 1}daysAgo`, endDate: "today" }],
    dimensions: dimensions.map((name) => ({ name })),
    metrics,
    dimensionFilter: group === "bangladesh" ? {
      filter: { fieldName: "countryId", stringFilter: { matchType: "EXACT", value: "BD" } },
    } : group === "referrals" ? {
      filter: { fieldName: "sessionMedium", stringFilter: { matchType: "EXACT", value: "referral" } },
    } : undefined,
    orderBys: group === "daily" ? [{ dimension: { dimensionName: "date" } }]
      : dimensions.length ? [{ metric: { metricName: group === "pages" ? "screenPageViews" : "activeUsers" }, desc: true }]
      : [],
    limit: group === "daily" ? days : dimensions.length ? 25 : 1,
  }));
  const chunks = Array.from({ length: Math.ceil(requests.length / 5) }, (_, i) => requests.slice(i * 5, (i + 1) * 5));
  const tokens = await client.getRequestHeaders();
  const batches = await Promise.all(chunks.map((batch) =>
    fetch(
      `https://analyticsdata.googleapis.com/v1beta/properties/${property}:batchRunReports`, {
      method: "POST",
      headers: { Authorization: tokens.get("Authorization") ?? "", "Content-Type": "application/json" },
      body: JSON.stringify({ requests: batch }),
      signal: AbortSignal.timeout(8000),
    }).then(async (response) => {
      if (!response.ok) throw new Error("Analytics report request failed");
      return response.json() as Promise<{ reports: Report[] }>;
    }),
  ));
  const results = batches.flatMap(({ reports: rows }) => rows);
  if (results.length !== reports.length) throw new Error("Incomplete analytics response");
  const data = Object.fromEntries(reports.map(([name], i) => [name, results[i]?.rows?.map((row) => ({
    labels: row.dimensionValues?.map((item) => item.value || "(unknown)") ?? [],
    visitors: Number(row.metricValues?.[0]?.value ?? 0),
    sessions: Number(row.metricValues?.[1]?.value ?? 0),
    views: Number(row.metricValues?.[2]?.value ?? 0),
  })) ?? []]));
  return { configured: true as const, data, timeZone: results[0]?.metadata?.timeZone, limited: results.some((r) => r.metadata?.subjectToThresholding), updatedAt: new Date().toISOString() };
}, 300_000);
