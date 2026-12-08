// A product's standing policy, merged under its brand file.
//
// Rules that belong to one product (other names the product goes by, a people policy) live in
// product-profiles.json, keyed by product, so they hold for every job folder
// without each brand file repeating them. A brand file can add to a profile;
// it cannot loosen it.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const clean = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const union = (...lists) => [...new Set(lists.flatMap((l) => l || []))];

// A private overlay (AGENTHUB_OVERLAY) can replace the public example profiles with privacy/product-profiles.json.
function defaultProfilesPath() {
  const root = process.env.AGENTHUB_OVERLAY;
  const overlay = root ? join(root, 'privacy', 'product-profiles.json') : null;
  return overlay && existsSync(overlay) ? overlay : join(here, '..', 'product-profiles.json');
}

let cached = null;
let cachedFrom = null;
export function loadProfiles(path = defaultProfilesPath()) {
  if (path === cachedFrom && cached) return cached;
  // A missing or unreadable profile file would silently drop a product's standing policy, so it stops the run.
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`product-profiles.json could not be read (${error.message}); a product's policy would be lost. Re-run Sync-MediaStudioKit.ps1.`); }
  cached = parsed;
  cachedFrom = path;
  return parsed;
}

/** The profile for a product name or brand id, or null. */
export function productProfile(product, brandId, profiles = loadProfiles(), ...more) {
  // Compared with spaces and punctuation removed, so "Example Health", "examplehealthai" and "Example-Health, Inc." all find the example-health profile.
  const squash = (v) => clean(v).replace(/ /g, '');
  const wanted = [product, brandId, ...more].map(squash).filter(Boolean);
  for (const [id, profile] of Object.entries(profiles.profiles || {})) {
    const keys = [id, ...(profile.match || [])].map(squash).filter(Boolean);
    if (wanted.some((w) => keys.some((k) => w === k || (k.length >= 6 && w.startsWith(k))))) return { id, ...profile };
  }
  return null;
}

/**
 * The brand file as the kit should read it: the product's profile underneath,
 * the brand file's own values on top, restrictive fields combined.
 * Idempotent, and returns the brand unchanged when the product has no profile.
 */
export function withProductProfile(brand, spec, profiles = loadProfiles()) {
  const profile = productProfile(spec?.product, brand?.id, profiles, brand?.product);
  if (!profile) return brand;
  const merged = { ...(brand || {}) };
  const names = union(profile.productNames, brand?.productNames);
  if (names.length) merged.productNames = names;
  // The stricter people policy wins.
  const strictness = { any: 0, 'adults-only': 1, none: 2 };
  const people = [profile.generatedPeople, brand?.generatedPeople].filter(Boolean).sort((a, b) => strictness[b] - strictness[a])[0];
  if (people) merged.generatedPeople = people;
  return merged;
}
