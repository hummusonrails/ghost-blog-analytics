import { mkdir } from "fs/promises";
import ExcelJS from "exceljs";
import { GHOST_URL, ghostGet, ghostGetAll, ghostCount, ghostEvents, tinybirdPipe } from "./lib/ghost.js";

const TIMEZONE = process.env.TIMEZONE || "Etc/UTC";
const DAY = 24 * 60 * 60 * 1000;

const isoDay = (date) => date.toISOString().slice(0, 10);
const addDays = (day, n) => isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY));
const monthOf = (day) => day.slice(0, 7);
const ratio = (num, den) => (den ? num / den : null);

function parseArgs() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("="))
  );
  const today = isoDay(new Date());
  let from = args.from;
  let to = args.to;
  if (!from || !to) {
    // Default to the current half year.
    const year = today.slice(0, 4);
    const firstHalf = Number(today.slice(5, 7)) <= 6;
    from = from || (firstHalf ? `${year}-01-01` : `${year}-07-01`);
    to = to || (firstHalf ? `${year}-06-30` : `${year}-12-31`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    throw new Error("Use --from=YYYY-MM-DD --to=YYYY-MM-DD with from on or before to");
  }
  if (from > today) throw new Error(`--from ${from} is in the future`);
  return { from, to, through: to < today ? to : today, today };
}

function daysBetween(from, to) {
  const days = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

// Turns sparse { date: value } points into one value per day, carrying the last known value forward.
function fillDaily(days, points, before) {
  const byDay = new Map(points.map((point) => [point.date, point.value]));
  let last = before;
  return days.map((day) => {
    if (byDay.has(day)) last = byDay.get(day);
    return last;
  });
}

async function memberHistory(from, through) {
  const baseline = addDays(from, -1);
  const { stats } = await ghostGet("/stats/member_count/", { date_from: baseline });
  const points = stats.map((row) => ({
    date: row.date,
    value: (row.free || 0) + (row.paid || 0) + (row.comped || 0) + (row.gift || 0)
  }));
  const start = points.filter((point) => point.date <= baseline).at(-1)?.value ?? points[0]?.value ?? 0;
  return { start, daily: fillDaily(daysBetween(from, through), points, start) };
}

async function subscriberHistory(newsletterId, from, through, today) {
  // Ghost rebuilds this series backwards from today's total, so the range has to end today.
  const baseline = addDays(from, -1);
  const { stats } = await ghostGet("/stats/subscriber-count/", {
    newsletter_id: newsletterId,
    date_from: baseline,
    date_to: today,
    timezone: TIMEZONE
  });
  const points = stats[0]?.values || [];
  const start = points.find((point) => point.date === baseline)?.value ?? points[0]?.value ?? 0;
  return { start, daily: fillDaily(daysBetween(from, through), points, start) };
}

async function newsletterSends(newsletter, from, through) {
  const { stats } = await ghostGet("/stats/newsletter-stats/", {
    newsletter_id: newsletter.id,
    date_from: from,
    date_to: through,
    timezone: TIMEZONE,
    order: "date asc",
    limit: 1000
  });
  return stats.map((row) => ({ ...row, newsletter: newsletter.name, newsletter_id: newsletter.id }));
}

async function emailDetails(postIds) {
  const byPost = new Map();
  for (let i = 0; i < postIds.length; i += 50) {
    const ids = postIds.slice(i, i + 50);
    const emails = await ghostGetAll("/emails/", "emails", {
      filter: `post_id:[${ids.join(",")}]`,
      fields: "id,post_id,subject,status,recipient_filter,email_count,delivered_count,opened_count,failed_count,submitted_at"
    });
    for (const email of emails) byPost.set(email.post_id, email);
  }
  return byPost;
}

async function subscriptionEvents(from, through) {
  const events = await ghostEvents(
    `type:newsletter_event+data.created_at:>='${from} 00:00:00'+data.created_at:<='${through} 23:59:59'`
  );
  return events.map((event) => ({
    day: event.data.created_at.slice(0, 10),
    newsletter_id: event.data.newsletter_id,
    subscribed: event.data.subscribed,
    source: event.data.source
  }));
}

async function monthlySignups(months, from, through) {
  const counts = {};
  for (const month of months) {
    const start = month === monthOf(from) ? from : `${month}-01`;
    const nextMonth = addDays(`${month}-28`, 4).slice(0, 7);
    const end = nextMonth > monthOf(through) ? addDays(through, 1) : `${nextMonth}-01`;
    counts[month] = await ghostCount(
      "/members/",
      `created_at:>='${start} 00:00:00'+created_at:<'${end} 00:00:00'`
    );
  }
  return counts;
}

function styleSheet(sheet) {
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.columns.forEach((column) => {
    let width = 10;
    column.eachCell({ includeEmpty: false }, (cell) => {
      const text = cell.value === null || cell.value === undefined ? "" : String(cell.value);
      width = Math.max(width, Math.min(text.length + 2, 70));
    });
    column.width = width;
  });
}

function addTable(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name);
  sheet.columns = columns.map(({ header, key, format }) => ({ header, key, style: format ? { numFmt: format } : {} }));
  sheet.addRows(rows);
  styleSheet(sheet);
  return sheet;
}

const PCT = "0.0%";
const INT = "#,##0";

(async () => {
  const { from, to, through, today } = parseArgs();
  console.log(`Ghost stats for ${from} to ${to} (data through ${through}) from ${GHOST_URL}`);

  const days = daysBetween(from, through);
  const months = [...new Set(days.map(monthOf))];

  const { site } = await ghostGet("/site/");
  const { newsletters } = await ghostGet("/newsletters/", { limit: 100, fields: "id,name,slug,status" });

  console.log("Members and subscribers...");
  const members = await memberHistory(from, through);
  const subscribers = {};
  for (const newsletter of newsletters) {
    subscribers[newsletter.id] = await subscriberHistory(newsletter.id, from, through, today);
  }

  console.log("Newsletter sends...");
  const sends = [];
  for (const newsletter of newsletters) sends.push(...(await newsletterSends(newsletter, from, through)));
  sends.sort((a, b) => a.send_date.localeCompare(b.send_date));
  const emails = await emailDetails(sends.map((send) => send.post_id));

  console.log("Subscribe and unsubscribe events...");
  const events = await subscriptionEvents(from, through);
  const complaints = await ghostCount(
    "/members/events/",
    `type:email_complained_event+data.created_at:>='${from} 00:00:00'+data.created_at:<='${through} 23:59:59'`
  );

  console.log("Signups...");
  const signupsByMonth = await monthlySignups(months, from, through);
  const signupSources = (await ghostGet("/stats/top-sources-growth/", {
    date_from: from,
    date_to: through,
    timezone: TIMEZONE,
    limit: 1000
  })).stats;

  console.log("Site traffic...");
  const kpis = await tinybirdPipe("api_kpis_v2", { date_from: from, date_to: through, timezone: TIMEZONE });
  const trafficSources = await tinybirdPipe("api_top_sources_v2", {
    date_from: from,
    date_to: through,
    timezone: TIMEZONE,
    limit: 100
  });
  const topPosts = (await ghostGet("/stats/top-posts-views/", {
    date_from: from,
    date_to: through,
    timezone: TIMEZONE,
    limit: 50
  })).stats;

  // Per send rows
  const sendRows = sends.map((send) => {
    const email = emails.get(send.post_id) || {};
    const sent = email.email_count ?? send.sent_to;
    return {
      date: send.send_date.slice(0, 10),
      newsletter: send.newsletter,
      newsletter_id: send.newsletter_id,
      title: send.post_title,
      subject: email.subject || send.post_title,
      sent,
      delivered: email.delivered_count ?? null,
      failed: email.failed_count ?? null,
      delivery_rate: ratio(email.delivered_count, sent),
      opens: send.total_opens,
      open_rate: ratio(send.total_opens, sent),
      clicks: send.total_clicks,
      click_rate: ratio(send.total_clicks, sent)
    };
  });

  const sumBy = (rows, key) => rows.reduce((total, row) => total + (row[key] || 0), 0);
  const eventCounts = (filter) => ({
    subscribed: events.filter((e) => filter(e) && e.subscribed).length,
    unsubscribed: events.filter((e) => filter(e) && !e.subscribed).length
  });

  // Monthly sheet
  const lastIndexOfMonth = (month) => days.map(monthOf).lastIndexOf(month);
  const monthRows = months.map((month) => {
    const end = lastIndexOfMonth(month);
    const first = days.map(monthOf).indexOf(month);
    const prevMembers = first === 0 ? members.start : members.daily[first - 1];
    const monthSends = sendRows.filter((row) => monthOf(row.date) === month);
    const monthKpis = kpis.filter((row) => monthOf(row.date) === month);
    const row = {
      month,
      members_end: members.daily[end],
      members_net: members.daily[end] - prevMembers,
      signups: signupsByMonth[month],
      emails_sent: monthSends.length,
      recipients: sumBy(monthSends, "sent"),
      open_rate: ratio(sumBy(monthSends, "opens"), sumBy(monthSends, "sent")),
      click_rate: ratio(sumBy(monthSends, "clicks"), sumBy(monthSends, "sent")),
      visits: sumBy(monthKpis, "visits"),
      pageviews: sumBy(monthKpis, "pageviews")
    };
    for (const newsletter of newsletters) {
      const counts = eventCounts((e) => e.newsletter_id === newsletter.id && monthOf(e.day) === month);
      row[`subs_${newsletter.id}`] = subscribers[newsletter.id].daily[end];
      row[`in_${newsletter.id}`] = counts.subscribed;
      row[`out_${newsletter.id}`] = counts.unsubscribed;
    }
    return row;
  });

  // Summary sheet
  const membersEnd = members.daily.at(-1);
  const summary = [
    ["Site", site.url],
    ["Period", `${from} to ${to}`],
    ["Data through", through],
    [],
    ["Members at start", members.start, INT],
    ["Members at end", membersEnd, INT],
    ["Net member growth", membersEnd - members.start, INT],
    ["Member growth", ratio(membersEnd - members.start, members.start), PCT],
    ["New signups", Object.values(signupsByMonth).reduce((a, b) => a + b, 0), INT],
    ["Spam complaints", complaints, INT],
    []
  ];
  for (const newsletter of newsletters) {
    const series = subscribers[newsletter.id];
    const end = series.daily.at(-1);
    const counts = eventCounts((e) => e.newsletter_id === newsletter.id);
    const rows = sendRows.filter((row) => row.newsletter_id === newsletter.id);
    const sent = sumBy(rows, "sent");
    summary.push(
      [newsletter.name],
      ["Subscribers at start", series.start, INT],
      ["Subscribers at end", end, INT],
      ["Net subscriber growth", end - series.start, INT],
      ["Subscriber growth", ratio(end - series.start, series.start), PCT],
      ["Subscribed", counts.subscribed, INT],
      ["Unsubscribed", counts.unsubscribed, INT],
      ["Emails sent", rows.length, INT],
      ["Total recipients", sent, INT],
      ["Delivery rate", ratio(sumBy(rows, "delivered"), sent), PCT],
      ["Open rate", ratio(sumBy(rows, "opens"), sent), PCT],
      ["Click rate", ratio(sumBy(rows, "clicks"), sent), PCT],
      []
    );
  }
  summary.push(
    ["Site visits", sumBy(kpis, "visits"), INT],
    ["Site pageviews", sumBy(kpis, "pageviews"), INT]
  );

  const workbook = new ExcelJS.Workbook();

  const summarySheet = workbook.addWorksheet("Summary");
  for (const [label, value, format] of summary) {
    const row = summarySheet.addRow(label === undefined ? [] : [label, value]);
    if (format) row.getCell(2).numFmt = format;
    if (label && value === undefined) row.font = { bold: true };
  }
  summarySheet.getColumn(1).width = 26;
  summarySheet.getColumn(2).width = 40;

  addTable(workbook, "Monthly", [
    { header: "Month", key: "month" },
    { header: "Members (end)", key: "members_end", format: INT },
    { header: "Net member growth", key: "members_net", format: INT },
    { header: "New signups", key: "signups", format: INT },
    ...newsletters.flatMap((newsletter) => [
      { header: `${newsletter.name}: subscribers (end)`, key: `subs_${newsletter.id}`, format: INT },
      { header: `${newsletter.name}: subscribed`, key: `in_${newsletter.id}`, format: INT },
      { header: `${newsletter.name}: unsubscribed`, key: `out_${newsletter.id}`, format: INT }
    ]),
    { header: "Emails sent", key: "emails_sent", format: INT },
    { header: "Recipients", key: "recipients", format: INT },
    { header: "Open rate", key: "open_rate", format: PCT },
    { header: "Click rate", key: "click_rate", format: PCT },
    { header: "Site visits", key: "visits", format: INT },
    { header: "Site pageviews", key: "pageviews", format: INT }
  ], monthRows);

  addTable(workbook, "Emails", [
    { header: "Send date", key: "date" },
    { header: "Newsletter", key: "newsletter" },
    { header: "Subject", key: "subject" },
    { header: "Sent", key: "sent", format: INT },
    { header: "Delivered", key: "delivered", format: INT },
    { header: "Failed", key: "failed", format: INT },
    { header: "Delivery rate", key: "delivery_rate", format: PCT },
    { header: "Opens", key: "opens", format: INT },
    { header: "Open rate", key: "open_rate", format: PCT },
    { header: "Clicks", key: "clicks", format: INT },
    { header: "Click rate", key: "click_rate", format: PCT }
  ], sendRows);

  const kpiByDay = new Map(kpis.map((row) => [row.date, row]));
  addTable(workbook, "Daily", [
    { header: "Date", key: "date" },
    { header: "Members", key: "members", format: INT },
    ...newsletters.map((newsletter) => ({ header: `${newsletter.name} subscribers`, key: newsletter.id, format: INT })),
    { header: "Subscribed", key: "subscribed", format: INT },
    { header: "Unsubscribed", key: "unsubscribed", format: INT },
    { header: "Site visits", key: "visits", format: INT },
    { header: "Site pageviews", key: "pageviews", format: INT }
  ], days.map((day, i) => {
    const counts = eventCounts((e) => e.day === day);
    return {
      date: day,
      members: members.daily[i],
      ...Object.fromEntries(newsletters.map((newsletter) => [newsletter.id, subscribers[newsletter.id].daily[i]])),
      subscribed: counts.subscribed,
      unsubscribed: counts.unsubscribed,
      visits: kpiByDay.get(day)?.visits ?? 0,
      pageviews: kpiByDay.get(day)?.pageviews ?? 0
    };
  }));

  addTable(workbook, "Signup sources", [
    { header: "Source", key: "source" },
    { header: "Signups", key: "signups", format: INT }
  ], signupSources);

  const unsubscribeSources = Object.entries(
    events.filter((e) => !e.subscribed).reduce((acc, e) => ({ ...acc, [e.source]: (acc[e.source] || 0) + 1 }), {})
  ).map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count);
  addTable(workbook, "Unsubscribe sources", [
    { header: "Source", key: "source" },
    { header: "Unsubscribes", key: "count", format: INT }
  ], unsubscribeSources);

  addTable(workbook, "Traffic sources", [
    { header: "Source", key: "source" },
    { header: "Visits", key: "visits", format: INT }
  ], trafficSources.map((row) => ({ source: row.source || "Direct", visits: row.visits })));

  addTable(workbook, "Top posts", [
    { header: "Title", key: "title" },
    { header: "Published", key: "published" },
    { header: "Views in period", key: "views", format: INT },
    { header: "Email recipients", key: "sent_count", format: INT },
    { header: "Email open rate", key: "open_rate", format: PCT },
    { header: "Signups from post", key: "members", format: INT }
  ], topPosts.map((post) => ({
    title: post.title,
    published: post.published_at?.slice(0, 10),
    views: post.views,
    sent_count: post.sent_count,
    open_rate: post.open_rate === null ? null : post.open_rate / 100,
    members: post.members
  })));

  await mkdir("exports", { recursive: true });
  const filename = `exports/ghost-stats-${from}-to-${through}.xlsx`;
  await workbook.xlsx.writeFile(filename);

  console.table(summary.filter((row) => row.length >= 2).map(([label, value, format]) => ({
    metric: label,
    value: format === PCT && value !== null ? `${(value * 100).toFixed(1)}%` : value
  })));
  console.log(`Saved ${filename}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
