const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineString, defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { XMLParser } = require("fast-xml-parser");
const crypto = require("node:crypto");

initializeApp();
const db = getFirestore();

const NEWS_FEEDS_JSON = defineString("NEWS_FEEDS_JSON", { default: "[]" });
const NEWS_ALLOWED_DOMAINS = defineString("NEWS_ALLOWED_DOMAINS", { default: "" });
const METALS_API_URL = defineSecret("METALS_API_URL");
const METALS_API_KEY = defineSecret("METALS_API_KEY");

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", trimValues: true });
const allowedCategories = new Set(["Sports", "Business", "Economy", "Daily"]);

function requireAdmin(request) {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
}

function safeText(value, max = 500) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function canonicalUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== "https:") return null;
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid)/i.test(key)) u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    return null;
  }
}

function hostAllowed(url, domains) {
  const host = new URL(url).hostname.toLowerCase();
  return domains.some((d) => host === d || host.endsWith("." + d));
}

function articleHash(url) {
  return crypto.createHash("sha256").update(url).digest("hex");
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function parseFeedItems(xml) {
  const parsed = parser.parse(xml);
  const channel = parsed?.rss?.channel;
  if (channel) return asArray(channel.item);
  const atom = parsed?.feed?.entry;
  return asArray(atom).map((item) => ({
    title: item.title?.["#text"] || item.title,
    link: item.link?.["@_href"] || item.link,
    description: item.summary || item.content,
    pubDate: item.published || item.updated
  }));
}

exports.collectNewsCandidates = onSchedule(
  { schedule: "every 30 minutes", timeZone: "Asia/Kolkata", timeoutSeconds: 120, memory: "256MiB" },
  async () => {
    let feeds;
    try {
      feeds = JSON.parse(NEWS_FEEDS_JSON.value());
    } catch {
      console.error("NEWS_FEEDS_JSON is not valid JSON.");
      return;
    }

    const domains = NEWS_ALLOWED_DOMAINS.value().split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!Array.isArray(feeds) || !feeds.length || !domains.length) {
      console.log("No news feeds/domains configured. Collection skipped safely.");
      return;
    }

    for (const feed of feeds) {
      if (!feed || !allowedCategories.has(feed.category)) continue;
      const feedUrl = canonicalUrl(feed.url);
      if (!feedUrl || !hostAllowed(feedUrl, domains)) {
        console.warn("Skipped feed outside configured HTTPS domain allowlist.");
        continue;
      }

      try {
        const response = await fetch(feedUrl, {
          headers: { "user-agent": "TruthPulseNewsCollector/3.0 (+https://dellhome1147-bot.github.io/truthpulse-web/)" },
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw new Error("Feed HTTP " + response.status);
        const xml = await response.text();
        if (xml.length > 2_000_000) throw new Error("Feed response too large");

        for (const item of parseFeedItems(xml).slice(0, 40)) {
          const title = safeText(item.title, 240);
          const url = canonicalUrl(item.link?.["@_href"] || item.link);
          const description = safeText(item.description || item.summary || item.content, 900);
          if (!title || !url || !hostAllowed(url, domains)) continue;

          const hash = articleHash(url);
          const ref = db.collection("review_queue").doc(hash);
          await db.runTransaction(async (tx) => {
            const existing = await tx.get(ref);
            if (existing.exists) return;
            tx.create(ref, {
              title,
              description,
              url,
              source: safeText(feed.source || new URL(url).hostname, 100),
              sourceHost: new URL(url).hostname,
              category: feed.category,
              publishedAt: item.pubDate ? Timestamp.fromDate(new Date(item.pubDate)) : null,
              status: "pending",
              collectedAt: FieldValue.serverTimestamp()
            });
          });
        }
      } catch (error) {
        console.error("Feed collection failed:", feed.source || feedUrl, error.message);
      }
    }
  }
);

exports.listReviewQueue = onCall(async (request) => {
  requireAdmin(request);
  const snap = await db.collection("review_queue")
    .where("status", "==", "pending")
    .orderBy("collectedAt", "desc")
    .limit(100)
    .get();
  return { items: snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })) };
});

exports.reviewNewsCandidate = onCall(async (request) => {
  requireAdmin(request);
  const { candidateId, decision, editorNote } = request.data || {};
  if (typeof candidateId !== "string" || !/^[a-f0-9]{64}$/.test(candidateId)) {
    throw new HttpsError("invalid-argument", "A valid candidate ID is required.");
  }
  if (!["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Decision must be approve or reject.");
  }

  const candidateRef = db.collection("review_queue").doc(candidateId);
  const candidateSnap = await candidateRef.get();
  if (!candidateSnap.exists) throw new HttpsError("not-found", "Candidate not found.");
  const candidate = candidateSnap.data();
  if (candidate.status !== "pending") throw new HttpsError("failed-precondition", "This candidate has already been reviewed.");

  if (decision === "approve") {
    const articleRef = db.collection("verified_news").doc(candidateId);
    await db.runTransaction(async (tx) => {
      const latest = await tx.get(candidateRef);
      if (!latest.exists || latest.data().status !== "pending") {
        throw new HttpsError("failed-precondition", "Candidate is no longer pending.");
      }
      tx.set(articleRef, {
        title: candidate.title,
        description: candidate.description || "",
        url: candidate.url,
        source: candidate.source,
        sourceHost: candidate.sourceHost,
        category: candidate.category,
        publishedAt: candidate.publishedAt || null,
        verified: true,
        verifiedAt: FieldValue.serverTimestamp(),
        reviewedBy: request.auth.uid
      });
      tx.update(candidateRef, {
        status: "approved",
        reviewedAt: FieldValue.serverTimestamp(),
        reviewedBy: request.auth.uid,
        editorNote: safeText(editorNote, 500)
      });
    });
  } else {
    await candidateRef.update({
      status: "rejected",
      reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: request.auth.uid,
      editorNote: safeText(editorNote, 500)
    });
  }

  await db.collection("admin_audit").add({
    candidateId,
    decision,
    actorUid: request.auth.uid,
    createdAt: FieldValue.serverTimestamp()
  });
  return { success: true, decision };
});

exports.refreshMarketRates = onSchedule(
  { schedule: "every 60 minutes", timeZone: "Asia/Kolkata", timeoutSeconds: 60, secrets: [METALS_API_URL, METALS_API_KEY] },
  async () => {
    const endpoint = METALS_API_URL.value();
    const apiKey = METALS_API_KEY.value();
    if (!endpoint || !apiKey) {
      console.log("Metals API is not configured; skipping market-rate refresh.");
      return;
    }
    const response = await fetch(endpoint, {
      headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("Metals API HTTP " + response.status);
    const payload = await response.json();

    // Configure the provider adapter to return this documented JSON shape.
    const gold = Number(payload?.gold?.price);
    const silver = Number(payload?.silver?.price);
    const currency = safeText(payload?.currency || "INR", 8);
    const unit = safeText(payload?.unit || "per 10g", 24);
    if (!Number.isFinite(gold) || !Number.isFinite(silver) || gold <= 0 || silver <= 0) {
      throw new Error("Metals API response must contain positive gold.price and silver.price values.");
    }

    await db.collection("market_rates").doc("latest").set({
      gold: { price: gold, currency, unit: safeText(payload?.gold?.unit || unit, 24) },
      silver: { price: silver, currency, unit: safeText(payload?.silver?.unit || unit, 24) },
      source: safeText(payload?.source || new URL(endpoint).hostname, 100),
      updatedAt: FieldValue.serverTimestamp()
    });
  }
);
