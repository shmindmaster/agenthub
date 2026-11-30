// Creative modes keep a reusable media studio from becoming a single-product
// demo-only pipeline.
export const CREATIVE_MODES = Object.freeze([
  'verified-demo', 'hybrid', 'future-vision', 'concept-film',
  'fictional-story', 'explainer', 'documentary', 'educational', 'abstract',
]);
export const VISION_MODES = new Set(['future-vision', 'concept-film']);
export const FLEXIBLE_MODES = new Set(CREATIVE_MODES.filter(x => x !== 'verified-demo'));
export const CONCEPT_STATUSES = new Set(['proposed', 'fictional', 'illustrative']);
/** Modes whose whole premise is invented. */
export const INVENTED_MODES = new Set(['fictional-story', 'future-vision', 'concept-film', 'abstract']);

export function creativeMode(spec = {}, cut = {}) {
  if (CREATIVE_MODES.includes(spec.creativeMode)) return spec.creativeMode;
  if (!spec.creativeMode && !spec.product) {
    const filmType = cut.filmType ?? spec.filmType;
    if (filmType === 'explainer') return 'explainer';
    if (filmType === 'story') return 'fictional-story';
    if (filmType === 'non-narrative') return 'abstract';
  }
  return 'verified-demo';
}

export function conceptBeat(beat = {}) {
  return CONCEPT_STATUSES.has(beat.truthStatus);
}
