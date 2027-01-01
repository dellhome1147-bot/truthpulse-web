const admin = require("firebase-admin");
const { XMLParser } = require("fast-xml-parser");
const crypto = require("node:crypto");
const fs = require("node:fs");

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) throw new Error("GitHub secret FIREBASE_SERVICE_ACCOUNT is missing.");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
const db = admin.firestore();
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", trimValues: true });
const config = JSON.parse(fs.readFileSync("config/news-feeds.json", "utf8"));
const allowed = new Set(config.allowedDomains.map(x => x.toLowerCase()));

const asArray = value => !value ? [] : Array.isArray(value) ? value : [value];
function clean(value, max = 900) {
  if (value && typeof value === "object") value = value["#text"] || "";
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function safeUrl(value) {
  if (Array.isArray(value)) value = value[0];
  if (value && typeof value === "object") value = value["@_href"] || value["#text"] || "";
  try {
    const url = new URL(String(value));
    if (url.protocol !== "https:") return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid|gclid)/i.test(key)) url.searchParams.delete(key);
    return url.toString();
  } catch { return null; }
}
function hostAllowed(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return [...allowed].some(domain => host === domain || host.endsWith("." + domain));
  } catch { return false; }
}
function parsedDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : admin.firestore.Timestamp.fromDate(date);
}
function parseItems(xml) {
  const data = parser.parse(xml);
  if (data?.rss?.channel) return asArray(data.rss.channel.item);
  if (data?.feed?.entry) return asArray(data.feed.entry).map(item => ({
    title: item.title, link: item.link, description: item.summary || item.content,
    pubDate: item.published || item.updated
  }));
  return [];
}
async function main() {
  let added = 0, skipped = 0, failed = 0;
  for (const feed of config.feeds) {
    if (!["Sports", "Business", "Economy", "Daily"].includes(feed.category) || !hostAllowed(feed.url)) {
      skipped++; continue;
    }
    try {
      const response = await fetch(feed.url, {
        headers: { "user-agent": "TruthPulse/3.0 RSS collector" },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const xml = await response.text();
      if (xml.length > 2_000_000) throw new Error("Feed exceeds size limit");
      for (const item of parseItems(xml).slice(0, 40)) {
        const title = clean(item.title, 240);
        const url = safeUrl(item.link);
        const description = clean(item.description || item.summary || item.content, 900);
        if (!title || !url || !hostAllowed(url)) { skipped++; continue; }
        const id = crypto.createHash("sha256").update(url).digest("hex");
        const ref = db.collection("review_queue").doc(id);
        const created = await db.runTransaction(async tx => {
          const existing = await tx.get(ref);
          if (existing.exists) return false;
          tx.create(ref, {
            title, description, url, source: clean(feed.source, 100),
            sourceHost: new URL(url).hostname, category: feed.category,
            publishedAt: parsedDate(item.pubDate || item.published || item.updated),
            status: "pending", collectedAt: admin.firestore.FieldValue.serverTimestamp(),
            collectorVersion: "3.0"
          });
          return true;
        });
        if (created) added++; else skipped++;
      }
    } catch (error) {
      failed++;
      console.error("Feed failed:", feed.source, error.message);
    }
  }
  console.log(JSON.stringify({ added, skipped, failed }));
}
main().catch(error => { console.error(error); process.exit(1); });
