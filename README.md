# Archive Search

A better search for the Internet Archive. Describe what you want in plain English. Claude and ChatGPT each write 4–7 precise archive.org searches, a Cloudflare Worker runs them live, and Claude ranks the real results.

- `index.html`: the whole front end (served by GitHub Pages).
- `worker/worker.js`: the Cloudflare Worker `archive-search`. It makes every call to Anthropic, OpenAI and archive.org.

## How a search works

1. Claude (`claude-sonnet-5-5`) and ChatGPT (`OPENAI_MODEL` at the top of `worker.js`) are asked in parallel for searches as JSON.
2. The two lists are merged and duplicate queries removed. Queries are cleaned (apostrophes, `%`, stray colons), and the Type and Years dropdowns are added as `mediatype:` and `year:[A TO B]` filters.
3. Every metadata search runs live on `advancedsearch.php` (50 rows). A search that finds 0 gets one broader rewrite, which runs instead.
4. Wayback addresses are checked with `wayback/available` and dropped if there are no captures.
5. All items are pooled and deduplicated. The top 60 go to Claude, which returns the best 25 with a one-line reason each.
6. Full-text searches (inside scanned books) are shown as links.

## Security

- API keys live only as Cloudflare secrets: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`. They are never in this repo or the page.
- The Worker only answers requests whose `Origin` is in `ALLOWED_ORIGINS` (default `https://douggarceau.github.io`).
- 30 searches per hour per visitor (by IP). Bind a KV namespace as `RATE_LIMIT` so the limit holds across Worker instances. Without it, the Worker falls back to a weaker in-memory count.

## Configuration

| Where | Setting |
|---|---|
| `worker/worker.js` | `OPENAI_MODEL`, `CLAUDE_MODEL`, `ALLOWED_ORIGINS`, `SEARCHES_PER_HOUR` |
| `index.html` | `WORKER_URL`: your Worker's `*.workers.dev` address |
