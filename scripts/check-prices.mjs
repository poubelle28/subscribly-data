#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PRICES_PATH = path.join(ROOT, "prices.json");
const SOURCES_PATH = path.join(ROOT, "sources.json");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim() || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
const REQUEST_DELAY_MS = Number(process.env.REQUEST_DELAY_MS || (GEMINI_API_KEY ? 4500 : 350));

function parseArgs(argv) {
  const args = { service: null, limit: null, dryRun: false, report: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--service" && argv[i + 1]) args.service = argv[++i];
    else if (a === "--limit" && argv[i + 1]) args.limit = Number(argv[++i]);
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--report" && argv[i + 1]) args.report = argv[++i];
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": "SubscriblyPriceWatcher/1.0 (+https://github.com/poubelle28/subscribly-data)",
        ...(options.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

// =========================================================================
// MODE 1 (FREE, ZERO API KEY): Google News RSS price-hike radar
// =========================================================================
async function checkNewsRss(serviceName) {
  const query = encodeURIComponent(
    `"${serviceName}" ("price increase" OR "raises prices" OR "price hike" OR "pricing update") when:14d`
  );
  const url = `https://news.google.com/rss/search?q=${query}&hl=en-US&gl=US&ceid=US:en`;

  try {
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = itemRe.exec(xml)) !== null && items.length < 3) {
      const block = m[1];
      const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").trim();
      const link = decodeXmlEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "").trim();
      const pubDate = decodeXmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "").trim();
      if (!title || !link) continue;

      const lower = title.toLowerCase();
      const svcToken = serviceName.toLowerCase().split(/\s+/)[0];
      const mentionsService = lower.includes(serviceName.toLowerCase()) || (svcToken.length >= 4 && lower.includes(svcToken));
      const mentionsPrice = /price|pric|hike|rais|cost|tier|plan|fee|subscri/i.test(lower);
      if (mentionsService && mentionsPrice) {
        items.push({ title, link, pubDate });
      }
    }
    return items;
  } catch {
    return [];
  }
}

// =========================================================================
// MODE 2 (GEMINI FREE TIER + GOOGLE SEARCH GROUNDING): Structured price diff
// =========================================================================
function extractJsonObject(text) {
  const cleaned = String(text || "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function checkServiceWithGemini(svc, pricingUrl) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const prompt = [
    `You are verifying current official US consumer subscription prices in USD for "${svc.name}".`,
    pricingUrl ? `Official pricing reference URL: ${pricingUrl}` : "",
    `Current catalog tiers (DO NOT rename tiers):`,
    JSON.stringify(svc.tiers, null, 2),
    ``,
    `Use Google Search to check whether any of these exact tiers currently have a DIFFERENT official standard US price in USD (ignore temporary promos, student/carrier discounts unless the tier name explicitly says Student, and ignore tax).`,
    `Return ONLY a JSON object with this exact schema (no prose outside JSON):`,
    `{`,
    `  "updates": [`,
    `    {`,
    `      "tierName": "<exact tier name from list above>",`,
    `      "newPrice": "<XX.XX decimal string in USD>",`,
    `      "confidence": "high" | "medium" | "low",`,
    `      "sourceUrl": "<official or authoritative URL>",`,
    `      "note": "<short reason, e.g. raised in Jan 2026>"`,
    `    }`,
    `  ]`,
    `}`,
    `If all prices are still accurate or uncertain, return {"updates": []}.`,
  ]
    .filter(Boolean)
    .join("\n");

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.1 },
        }),
      },
      30000
    );

    if (res.status === 429 && attempt < 3) {
      const waitMs = attempt * 15000;
      console.warn(`  ⏳ Rate-limited on ${svc.name}, retrying in ${waitMs / 1000}s...`);
      await sleep(waitMs);
      continue;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const payload = await res.json();
    const rawText =
      payload?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("\n") || "";
    const parsed = extractJsonObject(rawText);
    return Array.isArray(parsed?.updates) ? parsed.updates : [];
  }
  return [];
}

function formatPct(oldNum, newNum) {
  if (!oldNum || oldNum <= 0) return "nouveau";
  const pct = ((newNum - oldNum) / oldNum) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalog = JSON.parse(fs.readFileSync(PRICES_PATH, "utf8"));
  const sources = fs.existsSync(SOURCES_PATH)
    ? JSON.parse(fs.readFileSync(SOURCES_PATH, "utf8"))
    : { services: {} };

  let targets = catalog.services;
  if (args.service) {
    targets = targets.filter((s) => s.name.toLowerCase() === args.service.toLowerCase());
    if (targets.length === 0) {
      console.error(`Service "${args.service}" not found in prices.json`);
      process.exit(1);
    }
  }
  if (args.limit && Number.isFinite(args.limit) && args.limit > 0) {
    targets = targets.slice(0, args.limit);
  }

  const mode = GEMINI_API_KEY ? "gemini" : "rss";
  console.log(`🔎 Running Subscribly Price Watcher in [${mode.toUpperCase()}] mode (${targets.length} services)...`);

  const appliedChanges = [];
  const manualReview = [];
  const newsAlerts = [];
  const errors = [];

  for (let i = 0; i < targets.length; i++) {
    const svc = targets[i];
    const pricingUrl = sources.services?.[svc.name]?.pricingUrl || "";
    console.log(`[${i + 1}/${targets.length}] Checking ${svc.name}...`);

    if (mode === "gemini") {
      try {
        const updates = await checkServiceWithGemini(svc, pricingUrl);
        for (const u of updates) {
          const tier = svc.tiers.find((t) => t.name === u.tierName);
          if (!tier) continue;
          const formatted = Number(u.newPrice).toFixed(2);
          if (!/^\d+\.\d{2}$/.test(formatted)) continue;
          const oldNum = Number(tier.price);
          const newNum = Number(formatted);
          if (!Number.isFinite(newNum) || newNum < 0 || oldNum === newNum) continue;

          const ratio = oldNum > 0 ? newNum / oldNum : Infinity;
          const validSource = typeof u.sourceUrl === "string" && /^https?:\/\//i.test(u.sourceUrl);
          const safeAuto = oldNum > 0 && u.confidence === "high" && validSource && ratio >= 0.35 && ratio <= 2.5;

          const record = {
            service: svc.name,
            tier: tier.name,
            period: tier.period,
            oldPrice: tier.price,
            newPrice: formatted,
            delta: formatPct(oldNum, newNum),
            confidence: u.confidence || "unknown",
            sourceUrl: validSource ? u.sourceUrl : pricingUrl,
            note: u.note || "",
          };

          if (safeAuto) {
            tier.price = formatted;
            appliedChanges.push(record);
            console.log(`  ✅ Updated ${svc.name} · ${tier.name}: $${record.oldPrice} → $${record.newPrice} (${record.delta})`);
          } else {
            manualReview.push(record);
            console.log(`  ⚠️ Flagged for review ${svc.name} · ${tier.name}: $${record.oldPrice} → $${record.newPrice}`);
          }
        }
      } catch (err) {
        errors.push({ service: svc.name, message: err.message });
        console.warn(`  ❌ Error checking ${svc.name}: ${err.message}`);
      }
    } else {
      const hits = await checkNewsRss(svc.name);
      if (hits.length > 0) {
        newsAlerts.push({ service: svc.name, pricingUrl, hits });
        console.log(`  📰 ${hits.length} recent pricing article(s) found for ${svc.name}`);
      }
    }

    if (i < targets.length - 1) await sleep(REQUEST_DELAY_MS);
  }

  const today = new Date().toISOString().slice(0, 10);

  if (appliedChanges.length > 0 && !args.dryRun) {
    catalog.updated = today;
    fs.writeFileSync(PRICES_PATH, JSON.stringify(catalog, null, 2) + "\n", "utf8");
    console.log(`\n💾 Updated prices.json (${appliedChanges.length} change(s), updated=${today}).`);
  }

  // Build Markdown report for PR / Issue body
  const lines = [];
  lines.push(`## 🤖 Subscribly — Veille tarifaire (${today})`);
  lines.push("");
  lines.push(`- **Mode** : \`${mode === "gemini" ? `Gemini (${GEMINI_MODEL}) + Google Search` : "RSS Google News (sans clé API)"}\``);
  lines.push(`- **Services vérifiés** : ${targets.length}`);
  lines.push(`- **Changements appliqués dans \`prices.json\`** : ${appliedChanges.length}`);
  if (manualReview.length > 0) lines.push(`- **À vérifier manuellement** : ${manualReview.length}`);
  if (newsAlerts.length > 0) lines.push(`- **Articles récents détectés** : ${newsAlerts.length} service(s)`);
  lines.push("");

  if (appliedChanges.length > 0) {
    lines.push("### ✅ Changements proposés dans `prices.json`");
    lines.push("");
    lines.push("| Service | Formule | Ancien | Nouveau | Variation | Source |");
    lines.push("|---|---|---:|---:|---:|---|");
    for (const c of appliedChanges) {
      lines.push(
        `| **${c.service}** | ${c.tier} (${c.period}) | $${c.oldPrice} | **$${c.newPrice}** | ${c.delta} | [Source](${c.sourceUrl}) |`
      );
    }
    lines.push("");
    lines.push("> ⚠️ **Rappel** : vérifie rapidement les liens ci-dessus avant de cliquer sur **Merge**. Dès le merge, l'app Subscribly détectera ces changements sous 24 h et enverra l'alerte locale aux utilisateurs concernés.");
    lines.push("");
  }

  if (manualReview.length > 0) {
    lines.push("### ⚠️ Changements à vérifier manuellement (confiance moyenne ou écart important)");
    lines.push("");
    for (const r of manualReview) {
      lines.push(
        `- **${r.service} · ${r.tier}** : $${r.oldPrice} → $${r.newPrice} (${r.delta}, confiance \`${r.confidence}\`) — ${r.note} ${r.sourceUrl ? `[Lien](${r.sourceUrl})` : ""}`
      );
    }
    lines.push("");
  }

  if (newsAlerts.length > 0) {
    lines.push("### 📰 Alertes presse (14 derniers jours — mode RSS gratuit)");
    lines.push("");
    for (const a of newsAlerts) {
      lines.push(`#### ${a.service} ${a.pricingUrl ? `· [Page tarifs officielle](${a.pricingUrl})` : ""}`);
      for (const h of a.hits) {
        lines.push(`- [${h.title}](${h.link}) *(${h.pubDate})*`);
      }
      lines.push("");
    }
    lines.push("> 💡 Astuce : ajoute un secret gratuit **`GEMINI_API_KEY`** (Google AI Studio Free Tier) dans *Settings → Secrets and variables → Actions* pour que le bot mette à jour `prices.json` automatiquement via Pull Request.");
    lines.push("");
  }

  if (errors.length > 0) {
    lines.push("### ⚠️ Erreurs rencontrées");
    lines.push("");
    for (const e of errors) lines.push(`- ${e.service}: \`${e.message}\``);
    lines.push("");
  }

  const reportMd = lines.join("\n");
  if (args.report) {
    fs.writeFileSync(args.report, reportMd, "utf8");
  }

  // Expose structured outputs for GitHub Actions when GITHUB_OUTPUT is set
  if (process.env.GITHUB_OUTPUT) {
    const out = [
      `mode=${mode}`,
      `changes_count=${appliedChanges.length}`,
      `manual_count=${manualReview.length}`,
      `news_count=${newsAlerts.length}`,
    ].join("\n") + "\n";
    fs.appendFileSync(process.env.GITHUB_OUTPUT, out, "utf8");
  }

  console.log(`\n✨ Done. applied=${appliedChanges.length}, manual=${manualReview.length}, news=${newsAlerts.length}, errors=${errors.length}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
