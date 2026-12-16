import { writeFile } from "fs/promises";
import { ghostGetAll, tinybirdPipe } from "./lib/ghost.js";

const TIMEZONE = process.env.TIMEZONE || "Etc/UTC";

function getDateRangeMonthsBack(monthsBack) {
  const now = new Date();
  const end = now.toISOString().slice(0, 10); // YYYY-MM-DD

  const start = new Date(now);
  start.setMonth(start.getMonth() - monthsBack);
  const startStr = start.toISOString().slice(0, 10);

  return { startStr, endStr: end };
}

async function getPostsLast12Months() {
  const { startStr } = getDateRangeMonthsBack(12);

  return ghostGetAll("/posts/", "posts", {
    fields: "id,uuid,title,slug,published_at",
    filter: `published_at:>='${startStr}'`
  });
}

async function getPostKpisForPeriod(postUUID, startStr, endStr) {
  // rows of { date, visits, pageviews, ... }
  return tinybirdPipe("api_kpis_v2", {
    date_from: startStr,
    date_to: endStr,
    timezone: TIMEZONE,
    post_uuid: postUUID,
    from: "script"
  });
}

// a simplistic CSV escaping, not perfect but it'll do
function escapeCsv(val) {
  if (val === null || val === undefined) return "";
  const str = String(val);
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

(async () => {
  try {
    const { startStr, endStr } = getDateRangeMonthsBack(12);
    console.log(`Analyzing ${startStr} to ${endStr}`);

    const posts = await getPostsLast12Months();
    console.log(`Found ${posts.length} posts in last 12 months`);

    const aggregateResults = [];
    const dailyResults = [];

    const now = new Date();

    for (const post of posts) {
      if (!post.uuid) continue;

      const publishedAt = post.published_at ? new Date(post.published_at) : null;
      if (!publishedAt || Number.isNaN(publishedAt.getTime())) {
        console.warn(`Skipping post without valid published_at: ${post.slug || post.uuid}`);
        continue;
      }

      const baselineStart = new Date(`${startStr}T00:00:00Z`);
      const effectiveStart = new Date(Math.max(baselineStart.getTime(), publishedAt.getTime()));
      const effectiveStartStr = effectiveStart.toISOString().slice(0, 10);

      const rows = await getPostKpisForPeriod(
        post.uuid,
        effectiveStartStr,
        endStr
      );

      let totalPageviews = 0;
      let totalVisits = 0;

      let first7Pageviews = 0;
      let first7Visits = 0;

      // Ignore any rows before the post was published (the data likes to give back 0s for this for some reason)
      const filteredRows = rows.filter((row) => {
        if (!row.date) return true;
        return row.date >= effectiveStartStr;
      });

      for (const row of filteredRows) {
        const dayDate = new Date(row.date);

        const pv = Number(row.pageviews || 0);
        const vs = Number(row.visits || 0);

        totalPageviews += pv;
        totalVisits += vs;

        // Diff in days between this date and published_at
        const diffMs = dayDate.getTime() - publishedAt.getTime();
        const diffDays = diffMs / (1000 * 60 * 60 * 24);

        if (diffDays >= 0 && diffDays < 7) {
          first7Pageviews += pv;
          first7Visits += vs;
        }

        // Collect daily data row
        dailyResults.push({
          post_title: post.title,
          post_slug: post.slug,
          post_uuid: post.uuid,
          published_at: post.published_at,
          date: row.date,
          pageviews: pv,
          visits: vs
        });
      }

      const ageDaysRaw = (now.getTime() - publishedAt.getTime()) / (1000 * 60 * 60 * 24);
      const ageDays = Math.max(1, Math.floor(ageDaysRaw));

      const pageviewsAfter7d = Math.max(0, totalPageviews - first7Pageviews);
      const visitsAfter7d = Math.max(0, totalVisits - first7Visits);
      const tailDays = Math.max(1, ageDays - 7);

      const viewsPerDayTotal = totalPageviews / ageDays;
      const viewsPerDayFirst7 = first7Pageviews / Math.min(7, ageDays);
      const viewsPerDayAfter7 = pageviewsAfter7d / tailDays;

      aggregateResults.push({
        title: post.title,
        slug: post.slug,
        uuid: post.uuid,
        published_at: post.published_at,
        age_days: ageDays,
        pageviews_total: totalPageviews,
        visits_total: totalVisits,
        pageviews_7d: first7Pageviews,
        visits_7d: first7Visits,
        pageviews_after_7d: pageviewsAfter7d,
        visits_after_7d: visitsAfter7d,
        views_per_day_total: viewsPerDayTotal,
        views_per_day_7d: viewsPerDayFirst7,
        views_per_day_after_7d: viewsPerDayAfter7
      });
    }

    aggregateResults.sort((a, b) => b.pageviews_total - a.pageviews_total);

    console.table(
      aggregateResults,
      [
        "title",
        "published_at",
        "age_days",
        "pageviews_total",
        "pageviews_7d",
        "pageviews_after_7d",
        "views_per_day_total",
        "views_per_day_7d",
        "views_per_day_after_7d"
      ]
    );

    // Write aggregate CSV
    const aggregateHeaders = [
      "title",
      "slug",
      "uuid",
      "published_at",
      "age_days",
      "pageviews_total",
      "visits_total",
      "pageviews_7d",
      "visits_7d",
      "pageviews_after_7d",
      "visits_after_7d",
      "views_per_day_total",
      "views_per_day_7d",
      "views_per_day_after_7d"
    ];

    const aggregateLines = [
      aggregateHeaders.join(","),
      ...aggregateResults.map(row =>
        aggregateHeaders.map(h => escapeCsv(row[h])).join(",")
      )
    ];

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aggregateFilename = `analytics-aggregate-${timestamp}.csv`;
    await writeFile(aggregateFilename, aggregateLines.join("\n"), "utf8");
    console.log(`Saved aggregate CSV to ${aggregateFilename}`);

    // Write daily CSV
    const dailyHeaders = [
      "post_title",
      "post_slug",
      "post_uuid",
      "published_at",
      "date",
      "pageviews",
      "visits"
    ];

    const dailyLines = [
      dailyHeaders.join(","),
      ...dailyResults.map(row =>
        dailyHeaders.map(h => escapeCsv(row[h])).join(",")
      )
    ];

    const dailyFilename = `analytics-daily-${timestamp}.csv`;
    await writeFile(dailyFilename, dailyLines.join("\n"), "utf8");
    console.log(`Saved daily CSV to ${dailyFilename}`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
})();
