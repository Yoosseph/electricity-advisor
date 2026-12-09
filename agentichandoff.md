# Agentic handoff: Electrosave (electricity-advisor)

For the next coding session (agent or engineer). Read this before touching the code. It sums up where the project
stands, how changes ship, and the traps that already cost time.

- **Last updated:** 2026-12-09 (after PR #122)
- **Keep it current:** when you finish a piece of work, update "Current state", "Open items" and add a line to the
  changelog at the bottom. Replace stale facts; don't pile new text on top of old text.

---

## 1. Current state (2026-12-09)

- **Live site:** https://electricity-advisor.electricityadvisor.workers.dev (Cloudflare Worker + D1, paid Workers plan).
  The chat is the front page `/`; everything else is under `/settings`.
- **What it does:** it forecasts the hourly spot price in SE1–SE4 and answers household questions ("when is electricity
  cheapest tomorrow?") in a chat. An MCP server at `/mcp` serves the same data to LLMs.
- **Deadline:** the final presentation is **Fri 11 Dec 2026**. This last week is about how the app looks (the wizard and
  December theme), not about changing the stack.
- **The team:** Yoseph (repo owner), Zakariya, Deividas Malaska, Mohammad Abbas (mowaab). It's a course project for
  "Building Advanced AI Systems" at Jönköping University, and **the repo is handed in**.
- **Most recent change:** a QR button next to Docs in the chat navbar opens a QR code of the site (#121, #122).

## 2. Ground rules

1. **Keep code minimal and clean.** Add exactly what was asked, nothing extra. The repo is graded.
2. **Work on a branch and open a PR into `main`.** A merge to `main` that touches the Worker deploys to production
   automatically (see section 4), so **merging is going live**. Only merge when the user explicitly asks for it.
3. **No AI attribution in PRs or commits** (no "Generated with Claude Code" or co-author lines). This is the user's
   standing rule for this repo.
4. **Check UI changes visually before shipping them** (section 6). Tests don't catch layout bugs.
5. Nothing the LLM uses (chat or `/mcp`) goes in until it is shown on the MCP Layer page (`/settings/forecasts`) first.
   News sentiment must not reach the LLM until it has been calibrated.
6. Nemotron isn't very smart: do in code whatever code can do, and leave the LLM only simple steps. The goal is about
   50 LLM calls a day, with the rest answered by the semantic pre-filter.
7. LLMs in use: NVIDIA Nemotron plus OpenAI's small models within the free 2.5M tokens/day. Don't add paid OpenAI models.

## 3. Architecture map

```
elprisetjustnu.se, ENTSO-E, SMHI, Open-Meteo
  -> pipeline/ (ingest, hourly via GitHub Actions)  -> Worker + D1 (dataset, API, dashboard)
  -> models/   (daily via GitHub Actions)           -> released forecasts + results (/settings/models)
  -> /mcp and the chat on /                          -> confirmed prices + forecasts for LLMs and users
```

| Path | What's there |
|---|---|
| `worker/src/index.js` | **The whole site in one large file.** Every page is a template string (`CHAT_PAGE` is the chat), plus routes, APIs, the chat backend and `SCHEDULE` (the cron table that triggers GitHub workflows) |
| `worker/src/mcp.js` | The MCP server: 11 tools (prices, forecasts, history, weather, day summaries, `get_common_answer`) |
| `worker/src/prefilter.js` | The semantic pre-filter: bge-m3 similarity + keyword guards + an optional cross-encoder, which answers common questions without the LLM |
| `worker/src/scope.js`, `zones.js` | Scope gate (off-topic, other countries, places to zones) and per-zone D1 tables |
| `worker/src/summaries.js` | Per-day summaries behind the day tools |
| `worker/src/mascot.js`, `sky.js`, `decor.js`, `src/art/*.webp` | The wizard, the animated sky, and the painted December navbar/scenery |
| `pipeline/` | Data ingest (`build.py`, `sources.py`, `upload.py`), `common_questions.json` + `answers.py` (precomputed answers), `embed_intents.py` |
| `models/` | Baseline, XGBoost, Chronos-2 (zero-shot), Chronos-2 V3/V4 (LoRA adapters in `models/weights/`), news sentiment, `report.py` (release gate) |
| `ce_space/` | The cross-encoder service on Google Cloud Run (optional), deployed by `ce-deploy.yml` |
| `eval/` | The multi-step evaluation suite (32 fixed cases, acceptance gates), run in CI as a replay |
| `evidence/config/zones.json` | Places and their zones for the scope gate |
| `.github/workflows/` | `ingest`, `answers`, `baseline`, `xgboost`, `chronos`, `news`, `deploy`, `ci`, `eval`, `ce-deploy`, `calibrate`, `load`, `model-workflow` |

The schedule (UTC) is run by the Worker cron, not by GitHub's own scheduler: `answers` at :00, `ingest` at :17, the
model forecasts at 13:45, news at 14:30.

## 4. How a change ships

- **PR into `main`:** `ci.yml` runs the unit tests (`worker/test`), the eval replay gate, the config check, a Worker
  bundle dry-run, a Python compile check and the scope tests.
- **Merge into `main`** (paths: `worker/**`, `evidence/config/zones.json`, `evidence/scope.py`,
  `pipeline/common_questions.json`, …): `deploy.yml` runs the same checks, then a preflight (Worker secrets present),
  embeds the common questions, deploys, and verifies the live site (`scripts/verify.mjs`). If verification fails, it
  **rolls back automatically**.
- **PRs through the GitHub API** (from a cloud session, GraphQL is blocked):
  `gh api repos/Yoosseph/electricity-advisor/pulls -f title=… -f head=… -f base=main -f body=…`, then merge with
  `gh api -X PUT …/pulls/<n>/merge -f merge_method=merge`, and watch the run under
  `…/actions/runs?head_sha=<merge sha>`.
- **Docs-only PRs** (like this file) don't deploy.

## 5. Recent work (newest first)

| PRs | Date | What |
|---|---|---|
| #121, #122 | 12-09 | QR button in the chat navbar (next to Docs). It opens a dialog with a QR code of `location.origin` (qrcode-generator 1.4.4 from jsDelivr). Hidden at ≤560px |
| #112–#120 | 12-08 | December theme: painted navbar (`src/art/`), trees, a Santa wizard, navy night sky with snow, Santa's price tips, a sleigh flying across now and then |
| #116, #118 | 12-08 | Cross-encoder check in the pre-filter (`ce_space/`, Cloud Run), and the chat explaining why the LLM answered |
| #105–#111 | 12-07/08 | Chat UI revamp: electric wizard theme and mascot, quick questions beside the page (16, grouped), cost cheat sheet ("what you actually pay"), a lite mode for slow computers, link preview |
| #102–#104 | 12-03 | Chronos-2 V4 for all zones; reusable scope gate, acceptance gates and the multi-step eval suite; an SE3 results fix |
| #83–#101 | 11-25/26 | Voice mode (greeting, OpenAI voice, interrupting by speaking, mute), chat sidebar with saved chats, prices per zone, labelling forecasts with their range, towns and misspelled places |
| #66–#77 | 11-20/23 | Precomputed answers in Markdown, declining off-topic questions, more common questions, a "Fast" toggle (pre-filter on/off) |
| #38–#55 | 11-18/19 | News sentiment proof of concept (`/settings/sentiment`; not sent to the LLM) |

Earlier: data pipeline converted from KNIME, D1 dataset, one workflow per model, release gate against the baseline,
MCP server, calibrated 80% intervals (CQR) for Chronos.

## 6. Traps and lessons

- **The December navbar is a painting.** On screens ≥1100px with `html.xmas` (set by JS in December), New chat, Docs
  and Settings are *invisible click areas* placed over the painted art (`.xmas #rules { right: calc(600 * var(--u)) … }`,
  where `--u` is one pixel of the 456px-high painting). Any new navbar button needs its own position in **both** wide
  layouts (`header nav > :is(#new, #rules, #qr)` for normal, `.xmas #qr` for December), or it lands in the middle of
  the header. #121 shipped exactly that bug; #122 fixed it.
- **The phone header is full.** At ≤420px, one more button pushes the settings gear off the screen. Hide new extras
  on phones (the `@media (max-width: 560px)` rule) or make room.
- **From 1 January the December theme switches itself off** (`getMonth() === 11`). Check the normal look of anything
  you change too.
- **Previewing the chat page locally without Cloudflare:** the `/` and `/art/*` routes need no bindings. Import
  `worker/src/index.js` in Node with a loader hook (JSON files get `type: "json"`, `.webp`/`.jpg` become
  `ArrayBuffer`s; see the `register(...)` call in `worker/test/mcp.test.mjs`), call
  `worker.fetch(new Request(url), {}, ctx)` from a tiny HTTP server, then screenshot with Playwright at
  1899/1280/800/390px, with and without `.xmas`. Google Fonts and jsDelivr may be blocked in a sandbox; feed them
  from npm packs (`@fontsource/*`, `marked`, `dompurify`, `qrcode-generator`) through Playwright routes.
  `npx wrangler dev` works too if you have the network.
- **The README has stale and duplicated lines** (two repo-table rows for `worker/` and `.github/workflows/`, two
  "GitHub secrets" paragraphs and an unclosed code block in Setup, the old schedule and release lines next to the new
  ones). Clean it up before hand-in, in its own PR.
- **Yoseph's local copy is stale.** `Desktop\school_programming\electricity-advisor` is on branch `voice-greeting`
  (far behind `main`), with uncommitted changes in `evidence/config/zones.json`, `evidence/scope.py`,
  `tests/test_scope.py`, `worker/src/index.js`, `worker/src/mcp.js`, `worker/src/summaries.js` and a new
  `worker/test/mcp.test.mjs`, plus stray `.pr-files*.tgz` files. Ask before assuming they're obsolete. The file has
  CRLF line endings; keep them when editing there.
- **Accounts:** the Cloudflare account belongs to a teammate. Nobody knows where the `INGEST_TOKEN` value was saved,
  so rotating it means setting it again in both the Worker and the GitHub secrets.
- **D1 write limits** were the reason for the paid plan. Backfills write many rows.
- **Cross-encoder license:** the model is MIT, but its training data (XNLI) is non-commercial only. That matters if this
  is ever sold (see `ce_space/README.md`).

## 7. Open items

- [ ] Clean up the README (section 6) before the hand-in.
- [ ] Decide what to do with the uncommitted local changes on Yoseph's computer (section 6).
- [ ] Check the normal (non-December) look after 1 January, especially the navbar and the QR button.
- [ ] SE3/SE4 Chronos-2 V4 have no day-2 forecast until SE3's 96 h-old weather is backfilled
      (`python -m pipeline.build --covariates-only --start 2024-02-22`).
- [ ] The final test-set evaluation runs once, at the end (`task: evaluate`, `split: test`).
- [ ] Maybe: a custom domain name (the QR code follows whatever address the site is served from).

## 8. Changelog of this file

| Date | Change |
|---|---|
| 2026-12-09 | First version (after PR #122) |
