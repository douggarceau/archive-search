// Archive Search - Cloudflare Worker (name: archive-search)
// Makes every call to Anthropic, OpenAI and archive.org for the static front end.
//
// Secrets (add in the Cloudflare dashboard, never in code):
//   ANTHROPIC_API_KEY, OPENAI_API_KEY
// Optional KV binding (for the 30/hour rate limit that survives restarts):
//   RATE_LIMIT  -> any KV namespace

// ---------------------------------------------------------------- config
const CLAUDE_MODEL = "claude-sonnet-5-5";
const OPENAI_MODEL = "gpt-6.2-sol"; // change this one line to switch GPT models
const ALLOWED_ORIGINS = ["https://douggarceau.github.io"];
const SEARCHES_PER_HOUR = 30;

const MAX_METADATA = 14; // live archive.org searches per request
const MAX_WAYBACK = 6;
const MAX_FULLTEXT = 6;
const ROWS = 50;
const RANK_POOL = 60;
const RANK_RETURN = 25;
const MAX_MORE = 300; // unranked extras sent for "Show more"

const TYPE_FILTERS = {
  any: null,
  texts: "mediatype:texts",
  audio: "mediatype:audio",
  concerts: "mediatype:etree",
  video: "mediatype:movies",
  software: "mediatype:software",
  images: "mediatype:image",
  web: null, // old websites: favour wayback lookups, no mediatype filter
};
const TYPE_LABELS = {
  any: "Any",
  texts: "Books and texts",
  audio: "Audio and music",
  concerts: "Live concert recordings",
  video: "Video and film",
  software: "Software and games",
  images: "Images and photos",
  web: "Old websites",
};
const YEAR_RANGES = {
  any: null,
  pre1900: [1000, 1899],
  "1900-1949": [1900, 1949],
  "1950-1979": [1950, 1979],
  "1980-1999": [1980, 1999],
  "2000-2009": [2000, 2009],
  "2010-now": [2010, 2100], // upper bound filled in per request
};
const SORTS = {
  best: "",
  downloads: "downloads desc",
  newest: "date desc",
  oldest: "date asc",
  added: "addeddate desc",
};
const SORT_LABELS = {
  best: "Best match",
  downloads: "Most downloaded",
  newest: "Newest date first",
  oldest: "Oldest date first",
  added: "Recently added",
};
const ALLOWED_AI_SORTS = new Set(Object.values(SORTS));

const KNOWN_FIELDS = new Set([
  "title", "creator", "subject", "description", "collection", "mediatype",
  "date", "year", "language", "format", "identifier", "publisher",
  "contributor", "addeddate", "publicdate", "downloads", "licenseurl",
  "uploader", "venue", "coverage", "source", "notes", "type",
]);

// ---------------------------------------------------------------- prompts
const RULES = `You write searches for the Internet Archive (archive.org).

RULES
- Use archive.org Lucene syntax: title:, creator:, subject:, description:, collection:, mediatype:, date:[YYYY-MM-DD TO YYYY-MM-DD], year:, language:, format:, AND/OR/NOT, parentheses, "exact phrases", * wildcards.
- Fix misspellings. Archive.org has NO spelling correction: "grateful ded 1977" returns 0 results.
- Strip apostrophes, colons inside values and % signs. "rock 'n' roll" errors out, and "Star Wars: A New Hope" must become title:(star wars new hope) or "star wars a new hope".
- Do not over-constrain. Combining many ANDed fields often returns 0. Spread your searches from precise to broad.
- Use OR groups for synonyms and alternate spellings, e.g. title:(colour OR color).
- Useful mediatype values: texts, audio, etree (live concerts), movies, software, image, web, collection.
- Useful collections: etree (Live Music Archive), GratefulDead, oldtimeradio, prelinger, feature_films, classic_tv, gutenberg, americana, softwarelibrary_msdos, internetarcade, consolelivingroom, georgeblood (78rpm), audio_bookspoetry, librivoxaudio. Only use a collection when you are confident it fits.
- year: and date: ranges use [A TO B]. Bare years like 1977 inside a title are fine.
- kind "metadata": a Lucene query run against item metadata. Write most searches this way.
- kind "fulltext": plain words or an "exact phrase" to look for inside the text of scanned books. Use it only when words inside a book would help.
- kind "wayback": a bare web address (domain or URL, no spaces) whose old captures would help. Use it only when an old website is relevant.
- sort: "" for best match, or one of "downloads desc", "date desc", "date asc", "addeddate desc".
- label: 2-6 words. why: one short sentence.
- understood: one sentence restating what the person wants, with spelling fixed.
- tips: 0-3 short tips for searching archive.org by hand for this topic.

Reply with JSON only, no markdown, in exactly this shape:
{"understood":"","searches":[{"label":"","why":"","kind":"metadata|fulltext|wayback","query":"","sort":""}],"tips":[]}
Write 4 to 7 searches.`;

function yearRange(key) {
  const yr = YEAR_RANGES[key];
  if (!yr) return null;
  return key === "2010-now" ? [yr[0], new Date().getUTCFullYear()] : yr;
}

function userPrompt({ q, type, years, sort }) {
  const yr = yearRange(years);
  return [
    `Request: ${q}`,
    `Type: ${TYPE_LABELS[type]}${TYPE_FILTERS[type] ? ` (the system adds "${TYPE_FILTERS[type]}" to every metadata search for you)` : ""}`,
    `Years: ${yr ? `${yr[0]}-${yr[1]} (the system adds a year range for you)` : "Any"}`,
    `Sort: ${SORT_LABELS[sort]}`,
    type === "web" ? "The person wants old websites: include at least two wayback searches." : "",
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------- entry
export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return new Response("Forbidden", { status: 403 });
    }
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/search") {
      return json({ error: "Not found" }, 404, cors);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: "Bad JSON" }, 400, cors); }
    const params = validate(body);
    if (params.error) return json({ error: params.error }, 400, cors);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const limit = await rateLimit(env, ip);
    const rlHeaders = { ...cors, "X-RateLimit-Limit": String(SEARCHES_PER_HOUR), "X-RateLimit-Remaining": String(limit.remaining) };
    if (!limit.ok) {
      return json({ error: `You've hit the limit of ${SEARCHES_PER_HOUR} searches per hour. Try again in about ${limit.minutes} minutes.` }, 429, rlHeaders);
    }

    if (!env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY) {
      return json({ error: "The server has no API keys configured yet." }, 500, rlHeaders);
    }

    try {
      const result = await runSearch(params, env);
      result.remaining = limit.remaining;
      return json(result, result.error ? 502 : 200, rlHeaders);
    } catch (err) {
      logError("search", err);
      return json({ error: "Search failed. Please try again in a minute." }, 500, rlHeaders);
    }
  },
};

// Full error details go to the Worker's logs (Cloudflare dashboard > Observability),
// never to visitors. Anything that looks like an API key is masked.
function logError(where, err) {
  const msg = String((err && err.message) || err).replace(/sk-[A-Za-z0-9_*-]{6,}/g, "sk-[redacted]");
  console.error(`[archive-search] ${where}: ${msg}`);
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

function validate(b) {
  if (!b || typeof b !== "object") return { error: "Missing body" };
  const q = String(b.q || "").trim().slice(0, 500);
  if (q.length < 2) return { error: "Type what you're looking for." };
  const type = b.type in TYPE_FILTERS ? b.type : "any";
  const years = b.years in YEAR_RANGES ? b.years : "any";
  const sort = b.sort in SORTS ? b.sort : "best";
  return { q, type, years, sort };
}

// ---------------------------------------------------------------- rate limit
const memoryCounts = new Map(); // fallback when no KV is bound (per isolate only)

async function rateLimit(env, ip) {
  const now = Date.now();
  const hour = Math.floor(now / 3600000);
  const minutes = Math.max(1, Math.ceil(((hour + 1) * 3600000 - now) / 60000));
  const key = `rl:${ip}:${hour}`;
  let count = 0;
  if (env.RATE_LIMIT) {
    count = parseInt((await env.RATE_LIMIT.get(key)) || "0", 10) || 0;
  } else {
    count = memoryCounts.get(key) || 0;
  }
  if (count >= SEARCHES_PER_HOUR) return { ok: false, remaining: 0, minutes };
  count += 1;
  if (env.RATE_LIMIT) {
    await env.RATE_LIMIT.put(key, String(count), { expirationTtl: 3900 });
  } else {
    memoryCounts.set(key, count);
    if (memoryCounts.size > 5000) memoryCounts.clear();
  }
  return { ok: true, remaining: SEARCHES_PER_HOUR - count, minutes };
}

// ---------------------------------------------------------------- AI calls
async function callClaude(env, system, user, maxTokens = 2000) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Claude HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = (data.content || []).filter(c => c.type === "text").map(c => c.text).join("");
  return parseJSON(text);
}

async function callOpenAI(env, system, user) {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`ChatGPT HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return parseJSON(data.choices?.[0]?.message?.content || "");
}

function parseJSON(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("AI reply was not JSON");
  return JSON.parse(text.slice(start, end + 1));
}

// ---------------------------------------------------------------- query cleanup
// Removes apostrophes and % signs, and colons that aren't a known field prefix
// (e.g. inside "Star Wars: A New Hope" or title:(star wars: new hope)).
function sanitizeQuery(q) {
  let s = String(q || "")
    .replace(/[\u2018\u2019\u201B\u02BC'`%]/g, "")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  // colons inside "quoted phrases"
  s = s.replace(/"([^"]*)"/g, (_, inner) => `"${inner.replace(/:/g, " ").replace(/\s+/g, " ").trim()}"`);
  // colons outside quotes that don't follow a known field name
  let out = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') inQuote = !inQuote;
    if (ch === ":" && !inQuote) {
      const m = out.match(/([A-Za-z_][A-Za-z0-9_.-]*)$/);
      if (!m || !KNOWN_FIELDS.has(m[1].toLowerCase())) { out += " "; continue; }
    }
    out += ch;
  }
  // an odd number of quotes breaks Lucene
  if ((out.match(/"/g) || []).length % 2) out = out.replace(/"/g, "");
  return out.replace(/\s+/g, " ").trim();
}

function normalizeAddress(a) {
  return String(a || "").trim().replace(/^https?:\/\//i, "").replace(/\s+/g, "").replace(/\/+$/, "");
}

function dedupeKey(s) {
  const base = s.kind === "wayback" ? normalizeAddress(s.query).toLowerCase().replace(/^www\./, "") : s.query.toLowerCase().replace(/\s+/g, " ");
  return `${s.kind}|${base}`;
}

function cleanPlan(plan, source) {
  if (!plan || !Array.isArray(plan.searches)) return [];
  return plan.searches.slice(0, 10).map(s => {
    const kind = ["metadata", "fulltext", "wayback"].includes(s.kind) ? s.kind : "metadata";
    let query = kind === "wayback" ? normalizeAddress(s.query) : sanitizeQuery(s.query);
    if (kind === "fulltext") query = query.replace(/\b[a-z]+:/gi, "");
    const sort = ALLOWED_AI_SORTS.has(s.sort) ? s.sort : "";
    return {
      label: String(s.label || "").slice(0, 80),
      why: String(s.why || "").slice(0, 240),
      kind, query, sort, sources: [source],
    };
  }).filter(s => s.query.length > 0);
}

function mergeSearches(lists) {
  const map = new Map();
  for (const list of lists) {
    for (const s of list) {
      const k = dedupeKey(s);
      if (map.has(k)) {
        const prev = map.get(k);
        for (const src of s.sources) if (!prev.sources.includes(src)) prev.sources.push(src);
      } else {
        map.set(k, { ...s });
      }
    }
  }
  return [...map.values()];
}

// Add the dropdown filters to a metadata query (unless it already has them).
function applyFilters(query, { type, years }) {
  const parts = [`(${query})`];
  const tf = TYPE_FILTERS[type];
  if (tf && !/\bmediatype:/i.test(query)) parts.push(tf);
  const yr = yearRange(years);
  if (yr && !/\b(year|date):/i.test(query)) parts.push(`year:[${yr[0]} TO ${yr[1]}]`);
  return parts.length === 1 ? query : parts.join(" AND ");
}

// ---------------------------------------------------------------- archive.org
async function runMetadata(fullQuery, sort) {
  const p = new URLSearchParams();
  p.set("q", fullQuery);
  for (const f of ["identifier", "title", "creator", "year", "mediatype", "downloads", "description", "addeddate"]) p.append("fl[]", f);
  if (sort) p.append("sort[]", sort);
  p.set("rows", String(ROWS));
  p.set("output", "json");
  const res = await fetch(`https://archive.org/advancedsearch.php?${p}`, {
    headers: { "User-Agent": "ArchiveSearch/1.0" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`archive.org HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(String(data.error).slice(0, 160));
  return { found: data.response?.numFound ?? 0, docs: data.response?.docs || [] };
}

async function checkWayback(address) {
  const res = await fetch(`https://archive.org/wayback/available?url=${encodeURIComponent(address)}`, {
    headers: { "User-Agent": "ArchiveSearch/1.0" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const snap = data.archived_snapshots?.closest;
  if (!snap || !snap.available) return null;
  return { url: snap.url.replace(/^http:/, "https:"), timestamp: snap.timestamp };
}

function one(v) {
  if (Array.isArray(v)) return v.map(x => String(x)).join(", ");
  return v == null ? "" : String(v);
}

function stripHtml(s) {
  return s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- pipeline
async function runSearch(params, env) {
  const notes = [];
  const system = RULES;
  const user = userPrompt(params);

  // 1. Ask both models in parallel.
  const [claude, openai] = await Promise.allSettled([
    callClaude(env, system, user),
    callOpenAI(env, system, user),
  ]);
  if (claude.status === "rejected") { logError("claude plan", claude.reason); notes.push("Claude was unavailable for this search."); }
  if (openai.status === "rejected") { logError("chatgpt plan", openai.reason); notes.push("ChatGPT was unavailable for this search."); }
  const claudePlan = claude.status === "fulfilled" ? claude.value : null;
  const openaiPlan = openai.status === "fulfilled" ? openai.value : null;
  if (!claudePlan && !openaiPlan) return { error: "The search service is unavailable right now. Please try again later.", notes: [] };

  const understood = {
    claude: claudePlan ? String(claudePlan.understood || "") : "",
    chatgpt: openaiPlan ? String(openaiPlan.understood || "") : "",
  };
  const tips = [...new Set([...(claudePlan?.tips || []), ...(openaiPlan?.tips || [])].map(t => String(t).trim()).filter(Boolean))].slice(0, 6);

  // 2. Merge and dedupe.
  const merged = mergeSearches([cleanPlan(claudePlan, "claude"), cleanPlan(openaiPlan, "chatgpt")]);
  const metadata = merged.filter(s => s.kind === "metadata").slice(0, MAX_METADATA);
  const wayback = merged.filter(s => s.kind === "wayback").slice(0, MAX_WAYBACK);
  const fulltext = merged.filter(s => s.kind === "fulltext").slice(0, MAX_FULLTEXT);
  const userSort = SORTS[params.sort];

  // 3. Run every metadata search live.
  const runOne = async s => {
    s.fullQuery = applyFilters(s.query, params);
    s.effectiveSort = userSort || s.sort;
    try {
      const r = await runMetadata(s.fullQuery, s.effectiveSort);
      s.count = r.found;
      s.docs = r.docs;
    } catch (e) {
      s.count = 0; s.docs = []; s.error = e.message;
    }
  };
  await Promise.all(metadata.map(runOne));

  // 4. Broaden zero-result searches once (one batched AI call).
  const zero = metadata.filter(s => s.count === 0);
  if (zero.length) {
    const prompt = `Original request: ${params.q}\n\nThese archive.org searches found 0 results. For each, write ONE broader version (fewer ANDed terms, fewer fields, OR synonyms, wildcards, fixed spelling). Same rules as before.\n` +
      zero.map((s, i) => `${i}. ${s.query}${s.error ? `   (error: ${s.error})` : ""}`).join("\n") +
      `\n\nReply with JSON only: {"broader":[{"i":0,"query":""}]}`;
    let reply = null;
    try { reply = await callClaude(env, RULES, prompt, 1200); }
    catch (e1) {
      try { reply = await callOpenAI(env, RULES, prompt); }
      catch (e2) { logError("broaden", e1); logError("broaden fallback", e2); notes.push("Searches that found nothing couldn't be broadened this time."); }
    }
    const items = Array.isArray(reply?.broader) ? reply.broader : [];
    await Promise.all(items.map(async b => {
      const s = zero[b.i];
      const q = sanitizeQuery(b.query);
      if (!s || !q || s.broadenedFrom || q.toLowerCase() === s.query.toLowerCase()) return;
      s.broadenedFrom = s.query;
      s.originalError = s.error;
      s.query = q;
      delete s.error;
      await runOne(s);
    }));
  }

  // 5. Wayback availability.
  const waybackResults = (await Promise.all(wayback.map(async s => {
    try {
      const snap = await checkWayback(s.query);
      if (!snap) return null;
      return {
        label: s.label, why: s.why, address: s.query, sources: s.sources,
        snapshot: snap.url, timestamp: snap.timestamp,
        allCaptures: `https://web.archive.org/web/*/${s.query}`,
      };
    } catch { return null; }
  }))).filter(Boolean);

  // 6. Pool items.
  const pool = new Map();
  metadata.forEach((s, si) => {
    (s.docs || []).forEach((d, pos) => {
      if (!d.identifier) return;
      const id = String(d.identifier);
      let it = pool.get(id);
      if (!it) {
        it = {
          identifier: id,
          title: one(d.title) || id,
          creator: one(d.creator),
          year: one(d.year),
          mediatype: one(d.mediatype),
          downloads: Number(d.downloads) || 0,
          addeddate: one(d.addeddate),
          description: stripHtml(one(d.description)).slice(0, 300),
          hits: 0, bestPos: pos, from: [],
        };
        pool.set(id, it);
      }
      it.hits += 1;
      it.bestPos = Math.min(it.bestPos, pos);
      it.from.push(si);
    });
  });
  const candidates = [...pool.values()]
    .sort((a, b) => b.hits - a.hits || a.bestPos - b.bestPos || b.downloads - a.downloads)
    .slice(0, RANK_POOL);

  // 7. Claude ranks them against the original request.
  let ranked = [];
  if (candidates.length) {
    const lines = candidates.map((c, n) =>
      `${n} | ${c.title} | ${c.creator || "-"} | ${c.year || "-"} | ${c.mediatype} | ${c.downloads} downloads | ${c.description || "-"}`);
    const rankPrompt = `Request: ${params.q}\nType: ${TYPE_LABELS[params.type]}  Years: ${params.years}\n\nArchive.org items (n | title | creator | year | mediatype | downloads | description):\n${lines.join("\n")}\n\nPick the up to ${RANK_RETURN} items that best match the request, best first. Leave out items that don't really match. For each give a one-line reason (max 20 words) saying why it fits.\nReply with JSON only: {"ranked":[{"n":0,"reason":""}]}`;
    try {
      const r = await callClaude(env, "You rank Internet Archive search results for relevance. Reply with JSON only.", rankPrompt, 3000);
      const seen = new Set();
      for (const x of Array.isArray(r.ranked) ? r.ranked : []) {
        const c = candidates[Number(x.n)];
        if (!c || seen.has(c.identifier)) continue;
        seen.add(c.identifier);
        ranked.push({ ...c, reason: String(x.reason || "").slice(0, 200) });
        if (ranked.length >= RANK_RETURN) break;
      }
    } catch (e) {
      logError("rank", e);
      notes.push("Results couldn't be ranked this time, so they're shown by how many searches found them.");
    }
    if (!ranked.length) ranked = candidates.slice(0, RANK_RETURN).map(c => ({ ...c, reason: "" }));
  }

  // Everything else the searches found, unranked, for "Show more".
  const rankedIds = new Set(ranked.map(r => r.identifier));
  const more = [...pool.values()]
    .filter(c => !rankedIds.has(c.identifier))
    .sort((a, b) => b.hits - a.hits || a.bestPos - b.bestPos || b.downloads - a.downloads)
    .slice(0, MAX_MORE);

  // Respect the chosen sort for display order.
  const yearNum = r => parseInt(r.year, 10) || null;
  for (const list of [ranked, more]) {
    if (params.sort === "downloads") list.sort((a, b) => b.downloads - a.downloads);
    if (params.sort === "newest") list.sort((a, b) => (yearNum(b) ?? -1e9) - (yearNum(a) ?? -1e9));
    if (params.sort === "oldest") list.sort((a, b) => (yearNum(a) ?? 1e9) - (yearNum(b) ?? 1e9));
    if (params.sort === "added") list.sort((a, b) => b.addeddate.localeCompare(a.addeddate));
  }
  const shape = ({ from, hits, bestPos, ...r }) => ({
    ...r, foundBy: hits,
    url: `https://archive.org/details/${encodeURIComponent(r.identifier)}`,
    thumb: `https://archive.org/services/img/${encodeURIComponent(r.identifier)}`,
  });

  return {
    understood,
    tips,
    notes,
    searches: metadata.map(s => ({
      label: s.label, why: s.why, query: s.query, fullQuery: s.fullQuery, sort: s.effectiveSort,
      sources: s.sources, count: s.count, error: s.error || null,
      broadenedFrom: s.broadenedFrom || null,
      link: `https://archive.org/search?query=${encodeURIComponent(s.fullQuery)}`,
    })),
    fulltext: fulltext.map(s => ({
      label: s.label, why: s.why, query: s.query, sources: s.sources,
      link: `https://archive.org/search?query=${encodeURIComponent(s.query)}&sin=TXT`,
    })),
    wayback: waybackResults,
    droppedWayback: wayback.length - waybackResults.length,
    totalPooled: pool.size,
    results: ranked.map(r => ({ ...shape(r), reason: r.reason })),
    more: more.map(r => { const x = shape(r); delete x.reason; return x; }),
  };
}
