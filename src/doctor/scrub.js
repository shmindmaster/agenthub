// @ts-check
// Everything that decides what a doctor report may print. Doctor reads agent
// configs that hold credentials, and users paste its reports into public
// issues, so every string that comes from a config passes through here
// first. Detection is heuristic: it recognises credentials by their name
// (API_KEY, --token, X-Api-Key) or by their shape (provider token prefixes,
// URL passwords, connection strings, private key blocks), not by magic.

/** Longest value that is scanned. Anything longer is opaque and redacted. */
export const MAX_SCAN = 8192;
export const REDACTED = '[redacted]';

/** @typedef {{ where: string, kind: string }} SecretHit */

const TOKEN_PATTERNS = /** @type {Array<[string, RegExp]>} */ ([
  ['Anthropic/OpenAI-style API key', /(?<![A-Za-z0-9])sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/],
  ['Stripe key', /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['GitHub token', /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['GitLab token', /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/],
  ['Slack token', /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['Google API key', /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])/],
  ['Firecrawl key', /(?<![A-Za-z0-9])fc-[0-9a-f]{32}(?![A-Za-z0-9])/],
  ['Notion token', /(?<![A-Za-z0-9])(?:ntn_|secret_)[A-Za-z0-9]{40,}/],
  ['Linear key', /(?<![A-Za-z0-9])lin_api_[A-Za-z0-9]{30,}/],
  ['Hugging Face token', /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/],
  ['xAI/Groq/Perplexity key', /(?<![A-Za-z0-9])(?:xai-|gsk_|pplx-)[A-Za-z0-9]{30,}/],
  ['JSON Web Token', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,400}\.[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,1024}/],
  ['npm token', /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/],
  ['Tavily key', /(?<![A-Za-z0-9])tvly-[A-Za-z0-9_-]{16,}/],
  ['Supabase token', /(?<![A-Za-z0-9])sbp_[A-Za-z0-9]{30,}/],
  ['SendGrid key', /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/],
  ['DigitalOcean token', /(?<![A-Za-z0-9])dop_v1_[A-Za-z0-9]{32,}/],
  ['Shopify token', /(?<![A-Za-z0-9])shp(?:at|ss|ca|pa)_[A-Za-z0-9]{32,}/],
  ['Figma token', /(?<![A-Za-z0-9])figd_[A-Za-z0-9_-]{30,}/],
  ['Atlassian token', /(?<![A-Za-z0-9])ATATT[A-Za-z0-9_=-]{30,}/],
  ['Postman key', /(?<![A-Za-z0-9])PMAK-[A-Za-z0-9-]{20,}/],
  ['PyPI token', /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{30,}/],
  ['Replicate token', /(?<![A-Za-z0-9])r8_[A-Za-z0-9]{30,}/],
  ['Docker token', /(?<![A-Za-z0-9])dckr_pat_[A-Za-z0-9_-]{20,}/],
  ['Stripe webhook signing secret', /(?<![A-Za-z0-9])whsec_[A-Za-z0-9]{24,}/],
  ['Sentry auth token', /(?<![A-Za-z0-9])sntry[su]_[A-Za-z0-9_+/=-]{20,}/],
  ['Pinecone API key', /(?<![A-Za-z0-9])pcsk_[A-Za-z0-9_-]{20,}/],
  ['LangSmith API key', /(?<![A-Za-z0-9])lsv2_(?:pt|sk)_[0-9a-f]{32}_[0-9a-f]{10,}(?![A-Za-z0-9])/],
  ['Databricks personal access token', /(?<![A-Za-z0-9])dapi[0-9a-f]{32}(?![A-Za-z0-9])/],
  ['private key block', /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/],
]);

/** @param {string} value */
function capped(value) {
  return value.length > MAX_SCAN ? value.slice(0, MAX_SCAN) : value;
}

/** @param {string} value @returns {string | null} */
export function tokenKind(value) {
  const text = capped(value);
  for (const [kind, pattern] of TOKEN_PATTERNS) if (pattern.test(text)) return kind;
  const bearer = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/.exec(text);
  if (bearer && !isPlaceholder(bearer[1])) return 'Bearer token';
  const basic = /\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/.exec(text);
  if (basic && looksLikeBase64Credential(basic[1])) return 'Basic credentials';
  return null;
}

/** Rules out English words that happen to be base64 characters ("Basic authentication"). @param {string} text */
function looksLikeBase64Credential(text) {
  if (/[0-9=+/]/.test(text) || /[a-z][A-Z]/.test(text)) return true;
  try {
    return Buffer.from(text, 'base64').toString('latin1').includes(':');
  } catch {
    return false;
  }
}

/** @param {string} value */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// --- references and placeholders --------------------------------------------

const REFERENCE_TOKENS = [
  /\$\{(?:env:|input:)?[A-Za-z_][\w.-]*\}/g,
  /\{(?:env|file):[^}{]+\}/g,
  /\$[A-Za-z_]\w*/g,
  /%[A-Za-z_]\w*%/g,
];

/** Removes every ${VAR}, {env:VAR}, $VAR and %VAR% reference. @param {string} value */
export function stripReferences(value) {
  let out = value;
  for (const pattern of REFERENCE_TOKENS) out = out.replace(pattern, '');
  return out;
}

/**
 * True for values that point at a secret instead of containing one:
 * ${VAR}, ${env:VAR}, ${input:id}, $VAR, {env:VAR}, %VAR%, and "Bearer ${VAR}".
 * A value is a reference only when nothing literal remains once the
 * references are removed, apart from an optional "Bearer " prefix.
 * @param {string} value
 */
export function isReference(value) {
  if (value.length > MAX_SCAN) return false;
  const stripped = stripReferences(value);
  if (stripped === value) return false;
  return stripped.replace(/^\s*Bearer\s+/i, '').trim() === '';
}

/** @param {string} value */
export function isPlaceholder(value) {
  return /^(?:<[^>]*>|your[\s_-].*|xx+|\*+|\.\.\.|changeme|change-me|todo|placeholder|redacted|none|null|true|false)$/i.test(value.trim());
}

// --- names ------------------------------------------------------------------

const STRONG_NAME = /(api[_-]?key|apikey|token|secret|passw(or)?d|passphrase|pwd|credential|private[_-]?key|access[_-]?key|cookie|bearer|authorization)/i;
const WEAK_NAME = /(session|auth)/i;
const NAME_PARTS = new Set(['key', 'pat', 'pass', 'pw', 'dsn', 'sig', 'signature']);
const QUERY_PARTS = new Set(['code', 'jwt', 'sas']);

/** SERVICE_KEY, serviceKey and Ocp-Apim-Subscription-Key all give "key"; MONKEY and KEYBOARD do not. @param {string} name */
function nameParts(name) {
  return name.slice(0, 256).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((p) => p.toLowerCase());
}

/** Names that nearly always hold a credential. @param {string} name @param {boolean} [query] */
export function isStrongName(name, query = false) {
  if (STRONG_NAME.test(name)) return true;
  const parts = nameParts(name);
  return parts.some((p) => NAME_PARTS.has(p) || (query && QUERY_PARTS.has(p)));
}

/**
 * Whether a variable, header, flag or query parameter name suggests a credential.
 * @param {string} name
 * @param {boolean} [query]  also count the names that only mean a secret in a URL query (code, jwt, sas)
 */
export function isSensitiveName(name, query = false) {
  return isStrongName(name, query) || WEAK_NAME.test(name);
}

const NOT_A_SECRET = /^(?:bearer|basic|oauth|jwt|yes|no|on|off|enabled|disabled|required|optional|header|query|body|env|file|stdio|http|https|sse|apikey|api[_-]?key)$/i;

/**
 * A literal credential written under a sensitive name. Strong names flag any
 * real-looking value; weak names (auth, session) need a long token-like one.
 * @param {string} name @param {string} value @returns {string | null}
 */
export function literalSecretKind(name, value) {
  const bare = stripReferences(value).replace(/^(Bearer|Basic|Token)\s+/i, '').trim();
  if (!bare || isPlaceholder(bare) || NOT_A_SECRET.test(bare)) return null;
  if (/^https?:\/\//i.test(bare)) return null;
  if (/^(?:[A-Za-z]:[\\/]|[~./\\])/.test(bare)) return null;
  const literal = isStrongName(name) ? bare.length >= 3 : bare.length >= 12 && /^[A-Za-z0-9_\-+/=.:]+$/.test(bare);
  return literal ? `literal value for ${name}` : null;
}

// --- URLs -------------------------------------------------------------------

const SCHEME_AT = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//g;

/** @param {string} user */
function tokenLikeUser(user) {
  const decoded = safeDecode(user);
  if (tokenKind(decoded)) return true;
  return /^[A-Za-z0-9_\-.~%+=]{16,}$/.test(user) && /\d/.test(user) && /[A-Za-z]/.test(user);
}

/**
 * Credentials written into any URL inside a string: scheme://user:password@host
 * for every scheme (postgres, mongodb+srv, redis, https ...), a token used as
 * the user, and a user with an empty password. The password may contain @ / ? #
 * quotes: the userinfo ends at the last @ before the host. Returns the kind for
 * the finding and the string with only the secret parts masked, or null for
 * references (${DB_PASSWORD}), placeholders (<password>) and plain URLs.
 * @param {string} value
 * @returns {{ kind: string, masked: string } | null}
 */
export function urlCredential(value) {
  const text = capped(value);
  const starts = [...text.matchAll(SCHEME_AT)];
  if (!starts.length) return null;
  /** @type {string | null} */
  let kind = null;
  let masked = '';
  let cursor = 0;
  for (let index = 0; index < starts.length; index++) {
    const match = starts[index];
    const begin = (match.index ?? 0) + match[0].length;
    if (begin < cursor) continue;
    const scheme = match[0].slice(0, -3).toLowerCase();
    let end = starts[index + 1]?.index ?? text.length;
    const space = text.slice(begin, end).search(/\s/);
    if (space >= 0) end = begin + space;
    const run = text.slice(begin, end);
    const first = run.search(/[:/?#@]/);
    if (first < 0) continue;
    /** @type {string} */
    let user;
    /** @type {string | null} */
    let password = null;
    let at;
    if (run[first] === '@') {
      user = run.slice(0, first);
      at = first;
    } else if (run[first] === ':') {
      at = run.lastIndexOf('@');
      if (at < first) continue;
      const afterColon = run.slice(first + 1);
      const stop = afterColon.search(/[/?#@]/);
      const digits = stop < 0 ? afterColon : afterColon.slice(0, stop);
      // host:port followed by a path that happens to contain an @
      if (/^\d*$/.test(digits) && (stop < 0 || afterColon[stop] !== '@') && /\./.test(run.slice(0, first))) continue;
      user = run.slice(0, first);
      password = run.slice(first + 1, at);
    } else {
      continue;
    }
    const literal = (/** @type {string} */ part) => part !== '' && !isReference(part) && !isPlaceholder(part);
    const maskPassword = password !== null && literal(password);
    const maskUser = literal(user) && (password === null ? tokenLikeUser(user) : password === '' || tokenLikeUser(user));
    if (!maskPassword && !maskUser) continue;
    kind ??= maskPassword ? `password in a ${scheme}:// URL` : tokenKind(safeDecode(user)) ?? `credential in a ${scheme}:// URL`;
    const userOut = maskUser ? '***' : user;
    const built = password === null ? `${userOut}@` : `${userOut}:${maskPassword ? '***' : password}@`;
    masked += text.slice(cursor, begin) + built;
    cursor = begin + at + 1;
  }
  if (!kind) return null;
  masked += text.slice(cursor);
  return { kind, masked: value.length > MAX_SCAN ? REDACTED : masked };
}

const QUERY_SEPARATORS = /([?&;#])/;
const PAIR_NAME = /^[A-Za-z][\w .-]{0,40}$/;

/**
 * name=value pairs in a connection string or query: Password=x; user=u&pass=x.
 * Masks the value of every pair whose name looks like a credential.
 * @param {string} text
 * @param {boolean} [query]  also treat code, jwt and sas as credential names
 * @returns {{ text: string, kind: string | null }}
 */
export function maskPairs(text, query = /:\/\/|\?/.test(text)) {
  /** @type {string | null} */
  let kind = null;
  const out = capped(text).split(QUERY_SEPARATORS).map((segment, index) => {
    if (index % 2 === 1) return segment;
    const eq = segment.indexOf('=');
    if (eq <= 0) return segment;
    const name = segment.slice(0, eq).trim();
    const value = segment.slice(eq + 1);
    if (!PAIR_NAME.test(name) || !isSensitiveName(name, query)) return segment;
    const bare = value.trim();
    if (!bare || isReference(bare) || isPlaceholder(bare)) return segment;
    kind ??= `literal ${name} in a connection string or query`;
    return `${segment.slice(0, eq + 1)}redacted`;
  });
  return { text: kind ? out.join('') : text, kind };
}

/** @param {URL} parsed */
function isWebhookStyle(parsed) {
  return /^hooks?\./i.test(parsed.hostname) || /webhook/i.test(parsed.hostname) ||
    parsed.pathname.split('/').some((segment) => /^(?:webhooks?|hooks?|services|catch|trigger)$/i.test(segment));
}

/** @param {string} segment */
function looksHighEntropy(segment) {
  return segment.length >= 24 && /^[A-Za-z0-9_-]+$/.test(segment) && /[A-Za-z]/.test(segment) && /\d/.test(segment);
}

/** @param {URLSearchParams} params @param {URL} parsed @param {string} where @param {SecretHit[]} hits */
function redactParams(params, parsed, where, hits) {
  let changed = false;
  for (const [key, value] of [...params.entries()]) {
    // AWS documents this literal as an OAuth discovery switch for older clients.
    if (where === 'url ?' && key === 'oauth' && value === 'initialize' && parsed.protocol === 'https:' &&
        /^aws-mcp\.[a-z0-9-]+\.api\.aws$/i.test(parsed.hostname)) continue;
    if (!value || isReference(value) || isPlaceholder(value)) continue;
    const kind = tokenKind(value);
    if (kind || isSensitiveName(key, true)) {
      hits.push({ where: where === 'url #' ? `url #${key}=` : `url ?${key}=`, kind: kind ?? `literal ${key} in ${where === 'url #' ? 'fragment' : 'query string'}` });
      params.set(key, 'redacted');
      changed = true;
    }
  }
  return changed;
}

/**
 * @param {string} url
 * @returns {{ redacted: string, hits: SecretHit[] }}
 */
export function checkUrl(url) {
  /** @type {SecretHit[]} */
  const hits = [];
  if (url.length > MAX_SCAN) return { redacted: '[redacted url]', hits };
  let working = url;
  const credential = urlCredential(url);
  if (credential) {
    hits.push({ where: 'url', kind: credential.kind });
    working = credential.masked;
  }
  let parsed;
  try {
    parsed = new URL(working);
  } catch {
    const kind = tokenKind(working);
    if (kind) return { redacted: '[redacted url]', hits: [...hits, { where: 'url', kind }] };
    const pairs = maskPairs(working, true);
    if (pairs.kind) hits.push({ where: 'url', kind: pairs.kind });
    return { redacted: pairs.text, hits };
  }
  const userKind = parsed.username ? tokenKind(safeDecode(parsed.username)) : null;
  if (userKind) {
    hits.push({ where: 'url', kind: userKind });
    parsed.username = 'redacted';
  }
  if (parsed.password && parsed.password !== '***') {
    const decoded = safeDecode(parsed.password);
    if (!isReference(decoded) && !isPlaceholder(decoded)) {
      hits.push({ where: 'url', kind: 'password in URL' });
      parsed.password = 'redacted';
    }
  }
  redactParams(parsed.searchParams, parsed, 'url ?', hits);
  if (parsed.hash.includes('=')) {
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    if (redactParams(fragment, parsed, 'url #', hits)) parsed.hash = fragment.toString();
  }
  const webhook = isWebhookStyle(parsed);
  let pathHit = false;
  const cleaned = parsed.pathname.split('/').map((segment) => {
    const decoded = safeDecode(segment);
    const kind = tokenKind(decoded) ?? (webhook && looksHighEntropy(decoded) ? 'token in a webhook URL path' : null);
    if (kind) {
      hits.push({ where: 'url path', kind });
      pathHit = true;
      return 'redacted';
    }
    return segment;
  });
  if (pathHit) parsed.pathname = cleaned.join('/');
  return { redacted: hits.length ? parsed.toString() : url, hits };
}

// --- general strings and arguments -------------------------------------------

/**
 * Scrubs one free-form string. A recognised token redacts the whole string; a
 * URL or connection string keeps its shape with only the secret parts masked.
 * @param {string} value
 * @returns {{ text: string, kind: string | null }}
 */
export function scrubString(value) {
  if (value.length > MAX_SCAN) return { text: REDACTED, kind: null };
  const token = tokenKind(value);
  if (token) return { text: REDACTED, kind: token };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    const checked = checkUrl(value);
    return { text: checked.redacted, kind: checked.hits[0]?.kind ?? null };
  }
  let text = value;
  /** @type {string | null} */
  let kind = null;
  const credential = urlCredential(text);
  if (credential) {
    text = credential.masked;
    kind = credential.kind;
  }
  const pairs = maskPairs(text);
  if (pairs.kind) {
    text = pairs.text;
    kind ??= pairs.kind;
  }
  return { text, kind };
}

/**
 * A value under a name (an env var, header, flag or query key). A sensitive
 * name masks the value even when nothing in it looks like a credential.
 * @param {string} name
 * @param {string} value
 * @returns {{ text: string, kind: string | null }}
 */
export function scrubNamed(name, value) {
  if (value === '' || isReference(value)) return { text: value, kind: null };
  if (value.length > MAX_SCAN) return { text: REDACTED, kind: null };
  const inner = scrubString(value);
  if (!isSensitiveName(name)) return inner;
  if (inner.kind) return { text: REDACTED, kind: inner.kind };
  return { text: REDACTED, kind: literalSecretKind(name, value) };
}

/**
 * Like scrubNamed, but a weak name (--auth oauth, --session-id) with nothing
 * credential-like in its value is left readable.
 * @param {string} name
 * @param {string} value
 */
function scrubArgValue(name, value) {
  const named = scrubNamed(name, value);
  if (named.kind || isStrongName(name) || value === '' || isReference(value)) return named;
  return scrubString(value);
}

/**
 * Scrubs a list of command-line arguments. Understands --flag value,
 * --flag=value, NAME=value (docker -e) and "Name: value" (curl-style headers),
 * applies the sensitive-name list to the name, and scrubs URL-looking values.
 * @param {string[]} args
 * @returns {{ args: string[], hits: SecretHit[] }}
 */
export function scrubArgs(args) {
  /** @type {string[]} */
  const out = [];
  /** @type {SecretHit[]} */
  const hits = [];
  /** @param {number} index @param {string | null} kind */
  const hit = (index, kind) => {
    if (kind) hits.push({ where: `args[${index}]`, kind });
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.length > MAX_SCAN) {
      out.push(REDACTED);
      continue;
    }
    const flag = arg.length <= 128 ? /^-{1,2}([A-Za-z][\w.-]*)$/.exec(arg) : null;
    if (flag && isSensitiveName(flag[1]) && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      const next = scrubArgValue(flag[1], args[i + 1]);
      out.push(arg, next.text);
      hit(i + 1, next.kind);
      i++;
      continue;
    }
    const assignment = /^(-{0,2}[A-Za-z_][\w.-]*)=([\s\S]*)$/.exec(arg);
    if (assignment) {
      const result = scrubArgValue(assignment[1].replace(/^-+/, ''), assignment[2]);
      out.push(`${assignment[1]}=${result.text}`);
      hit(i, result.kind);
      continue;
    }
    const header = /^([A-Za-z][\w-]*)(\s*:\s*)(?!\/\/)(\S[\s\S]*)$/.exec(arg);
    if (header) {
      const result = scrubArgValue(header[1], header[3]);
      out.push(`${header[1]}${header[2]}${result.text}`);
      hit(i, result.kind);
      continue;
    }
    const result = scrubString(arg);
    out.push(result.text);
    hit(i, result.kind);
  }
  return { args: out, hits };
}

/**
 * `command` is normally a program name, but some configs put a whole command
 * line there. Scrub it like arguments, keeping the original spacing.
 * @param {string} command
 * @returns {{ command: string, hits: SecretHit[] }}
 */
export function scrubCommand(command) {
  if (command.length > MAX_SCAN) return { command: REDACTED, hits: [] };
  const parts = command.split(/(\s+)/);
  const tokens = parts.filter((_, index) => index % 2 === 0);
  const { args, hits } = scrubArgs(tokens);
  let n = 0;
  const rebuilt = parts.map((part, index) => (index % 2 === 0 ? args[n++] : part)).join('');
  return { command: rebuilt, hits: hits.map((h) => ({ ...h, where: 'command' })) };
}

// --- text output ------------------------------------------------------------

/**
 * Removes terminal escape sequences and control characters, and collapses
 * line breaks, so config text cannot rewrite the screen or forge report lines.
 * @param {string} text
 */
export function stripControl(text) {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}
