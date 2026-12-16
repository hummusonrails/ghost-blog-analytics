import "dotenv/config";
import crypto from "crypto";

export const GHOST_URL = (process.env.GHOST_URL || process.env.GHOST_ADMIN_URL || "").replace(/\/$/, "");
const GHOST_ADMIN_KEY = process.env.GHOST_ADMIN_KEY;

if (!GHOST_URL || !GHOST_ADMIN_KEY) {
  console.error("Set GHOST_URL (or GHOST_ADMIN_URL) and GHOST_ADMIN_KEY env vars first");
  process.exit(1);
}

// Ghost 6 returns at most 100 items per page.
export const PAGE_LIMIT = 100;

function adminJwt() {
  const [id, secret] = GHOST_ADMIN_KEY.split(":");
  if (!id || !secret) {
    throw new Error("Invalid GHOST_ADMIN_KEY format, expected id:secret");
  }
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: "HS256", typ: "JWT", kid: id })}.${encode({ iat: now, exp: now + 5 * 60, aud: "/admin/" })}`;
  const signature = crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

export async function ghostGet(endpoint, params = {}) {
  const url = new URL(`${GHOST_URL}/ghost/api/admin${endpoint}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  const res = await fetch(url, {
    headers: {
      Authorization: `Ghost ${adminJwt()}`,
      Accept: "application/json",
      "Accept-Version": "v6.0"
    }
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ghost API ${res.status} on ${endpoint}: ${text}`);
  }
  return res.json();
}

// Walks a page-numbered Admin API resource (posts, members, emails) to the end.
export async function ghostGetAll(endpoint, resource, params = {}) {
  const items = [];
  let page = 1;
  while (page) {
    const data = await ghostGet(endpoint, { ...params, limit: PAGE_LIMIT, page });
    items.push(...(data[resource] || []));
    page = data.meta?.pagination?.next || null;
  }
  return items;
}

export async function ghostCount(endpoint, filter) {
  const data = await ghostGet(endpoint, { filter, limit: 1, fields: "id" });
  return data.meta?.pagination?.total ?? 0;
}

// The member activity feed has no page numbers: it pages backwards by created_at.
// Events that share a timestamp are deduplicated by id.
export async function ghostEvents(filter) {
  const seen = new Map();
  let cursor = null;
  for (;;) {
    const pageFilter = cursor ? `${filter}+data.created_at:<='${cursor}'` : filter;
    const data = await ghostGet("/members/events/", { filter: pageFilter, limit: PAGE_LIMIT });
    const events = data.events || [];
    const fresh = events.filter((event) => !seen.has(event.data.id));
    for (const event of fresh) seen.set(event.data.id, event);
    if (events.length < PAGE_LIMIT) break;
    if (fresh.length === 0) {
      throw new Error(`More than ${PAGE_LIMIT} events share the timestamp ${cursor}; the feed cannot page past them`);
    }
    cursor = events[events.length - 1].data.created_at.replace("T", " ").replace(/\.\d+Z$/, "");
  }
  return [...seen.values()];
}

let tinybirdSession = null;

async function tinybird() {
  if (tinybirdSession && tinybirdSession.expires > Date.now() + 60_000) return tinybirdSession;
  const data = await ghostGet("/tinybird/token/");
  const token = data.tinybird?.token || data.token;
  if (!token) throw new Error("Ghost returned no Tinybird token");
  const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  const siteUUID = (payload.scopes || []).map((scope) => scope.fixed_params?.site_uuid).find(Boolean);
  if (!siteUUID) throw new Error("Could not read site_uuid from the Tinybird token");
  const expires = data.tinybird?.exp ? Date.parse(data.tinybird.exp) : Date.now() + 10 * 60_000;
  tinybirdSession = { token, siteUUID, expires };
  return tinybirdSession;
}

export async function tinybirdPipe(pipe, params = {}) {
  const { token, siteUUID } = await tinybird();
  const url = new URL(`https://api.tinybird.co/v0/pipes/${pipe}.json`);
  url.searchParams.set("site_uuid", siteUUID);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  url.searchParams.set("token", token);
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Tinybird ${pipe} ${res.status}: ${text}`);
  }
  return (await res.json()).data || [];
}
