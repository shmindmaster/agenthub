// Direct voice: spoken narration, captions, on-screen text and end cards say what the viewer can do,
// never legal hedging or production bookkeeping. Evidence and claim records stay in the job files;
// they are never read aloud or shown. Shared by marketing lint and scripts/validate-narration.mjs.

/** Regex sources (word-bounded, case-insensitive) for disclaimer and hedging language. */
export const DISCLAIMER_PATTERNS = [
  "\\b(?:we|i)(?: are|['’]re| am|['’]m)? not claiming\\b",
  "\\b(?:we|i) (?:do not|don['’]t|make no) claims?\\b",
  '\\bno claims? (?:is|are) (?:being )?made\\b',
  '\\bnot (?:legal|medical|financial|tax|investment|clinical|professional) advice\\b',
  '\\bclaims? ledger\\b',
  '\\bclaims?[- ](?:check|checks|verification)\\b',
  '\\bdisclaim\\w*',
  '\\bfor (?:informational|educational|illustrative) purposes only\\b',
  '\\bconsult (?:a|an|your) (?:lawyer|attorney|doctor|physician|clinician|professional|advisor|adviser)\\b',
  '\\b(?:is|are) not (?:designed|intended|meant) to\\b',
  // Narrow on purpose: "X is not a substitute for exact reads" is a technical tradeoff, not a hedge.
  '\\b(?:does not|doesn[\'’]t|is not meant to|cannot) replace (?:your |a |an |the )?(?:professional|clinical|medical|legal|financial|doctor|physician|clinician|lawyer|attorney|advisor|adviser|bcba|therapist)\\w*(?: (?:judgment|advice|care|review))?',
  '\\bnot a substitute for (?:your |a |an )?(?:professional|clinical|medical|legal|financial|expert)? ?(?:advice|care|judgment|supervision|counsel|diagnosis|treatment)\\b',
  "\\bwhat (?:it|this|the product|the tool) (?:does not|doesn['’]t) do\\b",
  '\\bresults may vary\\b',
];

const COMPILED = DISCLAIMER_PATTERNS.map((s) => new RegExp(s, 'i'));

/** The first disclaimer phrase in `text`, or null. */
export function findDisclaimer(text) {
  const s = String(text ?? '');
  for (const re of COMPILED) {
    const m = re.exec(s);
    if (m) return m[0];
  }
  return null;
}
