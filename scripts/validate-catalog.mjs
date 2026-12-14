#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const PRICES_PATH = path.join(ROOT, "prices.json");
const SOURCES_PATH = path.join(ROOT, "sources.json");

const ALLOWED_CATEGORIES = new Set([
  "Entertainment",
  "Music & Audio",
  "Productivity",
  "Cloud Storage",
  "Gaming",
  "News & Reading",
  "Fitness & Health",
  "Education",
  "Food & Delivery",
  "Shopping",
  "Energy",
  "Utilities",
  "Other",
]);

const ALLOWED_PERIODS = new Set(["weekly", "monthly", "yearly"]);
const PRICE_RE = /^\d+\.\d{2}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DOMAIN_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/i;

function fail(errors) {
  console.error(`❌ Catalog validation failed (${errors.length} error(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

const errors = [];

let catalog;
try {
  catalog = JSON.parse(fs.readFileSync(PRICES_PATH, "utf8"));
} catch (err) {
  fail([`prices.json is not valid JSON: ${err.message}`]);
}

if (typeof catalog.version !== "number" || catalog.version < 1) {
  errors.push(`Invalid "version": expected number >= 1, got ${JSON.stringify(catalog.version)}`);
}
if (typeof catalog.updated !== "string" || !DATE_RE.test(catalog.updated)) {
  errors.push(`Invalid "updated": expected YYYY-MM-DD, got ${JSON.stringify(catalog.updated)}`);
}
if (!Array.isArray(catalog.services) || catalog.services.length === 0) {
  fail([`"services" must be a non-empty array`]);
}

const seenServices = new Set();
let totalTiers = 0;

for (const [idx, svc] of catalog.services.entries()) {
  const prefix = `services[${idx}] (${svc?.name || "unnamed"})`;
  if (!svc || typeof svc.name !== "string" || !svc.name.trim()) {
    errors.push(`${prefix}: missing or empty "name"`);
    continue;
  }
  const key = svc.name.toLowerCase();
  if (seenServices.has(key)) {
    errors.push(`${prefix}: duplicate service name "${svc.name}"`);
  }
  seenServices.add(key);

  if (!ALLOWED_CATEGORIES.has(svc.category)) {
    errors.push(`${prefix}: unknown category "${svc.category}"`);
  }
  if (typeof svc.color !== "string" || !HEX_RE.test(svc.color)) {
    errors.push(`${prefix}: invalid hex color "${svc.color}"`);
  }
  if (svc.domain !== undefined && (typeof svc.domain !== "string" || !DOMAIN_RE.test(svc.domain))) {
    errors.push(`${prefix}: invalid domain "${svc.domain}"`);
  }
  if (!Array.isArray(svc.tiers) || svc.tiers.length === 0) {
    errors.push(`${prefix}: must have at least one tier`);
    continue;
  }

  const seenTiers = new Set();
  for (const [tIdx, tier] of svc.tiers.entries()) {
    totalTiers++;
    const tPrefix = `${prefix}.tiers[${tIdx}] (${tier?.name || "unnamed"})`;
    if (!tier || typeof tier.name !== "string" || !tier.name.trim()) {
      errors.push(`${tPrefix}: missing tier name`);
    } else if (seenTiers.has(tier.name)) {
      errors.push(`${tPrefix}: duplicate tier name "${tier.name}"`);
    } else {
      seenTiers.add(tier.name);
    }

    if (typeof tier.price !== "string" || !PRICE_RE.test(tier.price) || Number(tier.price) < 0) {
      errors.push(`${tPrefix}: invalid price "${tier.price}" (must be non-negative string like "0.00" or "15.49")`);
    }
    if (!ALLOWED_PERIODS.has(tier.period)) {
      errors.push(`${tPrefix}: invalid period "${tier.period}" (weekly|monthly|yearly)`);
    }
  }
}

// Validate sources.json coverage if present
if (fs.existsSync(SOURCES_PATH)) {
  try {
    const sources = JSON.parse(fs.readFileSync(SOURCES_PATH, "utf8"));
    for (const svc of catalog.services) {
      const entry = sources?.services?.[svc.name];
      if (!entry || !entry.pricingUrl) {
        errors.push(`sources.json: missing pricingUrl for "${svc.name}"`);
      }
    }
  } catch (err) {
    errors.push(`sources.json is not valid JSON: ${err.message}`);
  }
}

// Optional anti-regression check against base git ref (--base origin/main)
const baseIdx = process.argv.indexOf("--base");
if (baseIdx !== -1 && process.argv[baseIdx + 1]) {
  const baseRef = process.argv[baseIdx + 1];
  try {
    const rawBase = execFileSync("git", ["show", `${baseRef}:prices.json`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const baseCatalog = JSON.parse(rawBase);
    const currentByName = new Map(catalog.services.map((s) => [s.name, s]));

    for (const oldSvc of baseCatalog.services || []) {
      const curSvc = currentByName.get(oldSvc.name);
      if (!curSvc) {
        errors.push(`Breaking change vs ${baseRef}: service "${oldSvc.name}" was removed or renamed`);
        continue;
      }
      const curTierNames = new Set((curSvc.tiers || []).map((t) => t.name));
      for (const oldTier of oldSvc.tiers || []) {
        if (!curTierNames.has(oldTier.name)) {
          errors.push(
            `Breaking change vs ${baseRef}: tier "${oldSvc.name} → ${oldTier.name}" was removed or renamed`
          );
        }
      }
    }
  } catch (err) {
    console.warn(`⚠️ Skipped --base ${baseRef} comparison: ${err.message.split("\n")[0]}`);
  }
}

if (errors.length > 0) fail(errors);

console.log(
  `✅ Catalog valid: ${catalog.services.length} services, ${totalTiers} tiers (updated ${catalog.updated}).`
);
