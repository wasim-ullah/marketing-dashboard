# Organic Search & AI Visibility: setup

The "Organic Search & AI Visibility" section reads three sources. Each one works on its own,
so you can switch them on one at a time.

| Source | What it shows | What it needs (Vercel env vars) |
|---|---|---|
| Google Search Console | Clicks, impressions, CTR, position; blog vs main site, EN vs AR; top searches and pages | `GOOGLE_SERVICE_ACCOUNT_JSON` |
| GA4 (property 352139705) | Organic sessions and key events, visits from AI assistants, blog CTA clicks | `GOOGLE_SERVICE_ACCOUNT_JSON` |
| AI assistant tracking | How often ChatGPT, Perplexity, Gemini, Claude and Groq name or link to us, and which competitors they name | `CRON_SECRET` plus any of `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `GROQ_API_KEY` |

## 1. Google service account (Search Console + GA4)

1. Google Cloud console → pick or create a project → **APIs & Services → Library**: enable
   **Google Search Console API** and **Google Analytics Data API**.
2. **IAM & Admin → Service accounts → Create service account** (name it e.g. `marketing-dashboard`).
   No project roles are needed.
3. Open the account → **Keys → Add key → JSON**. A `.json` file downloads. Treat it like a password.
4. Copy the service account's email (ends in `iam.gserviceaccount.com`):
   - **Search Console** → property `buyanyinsurance.ae` → Settings → Users and permissions →
     Add user → paste the email → permission **Restricted**.
   - **GA4** → Admin → Property access management (property 352139705) → **+** → paste the email →
     role **Viewer**.
5. **Vercel** → marketing-dashboard → Settings → Environment Variables → add
   `GOOGLE_SERVICE_ACCOUNT_JSON`, paste the whole contents of the JSON file, environment
   **Production** (and Preview if you want it on preview links), mark it **Sensitive**. Redeploy.

Optional overrides: `GSC_SITE_URL` (default `sc-domain:buyanyinsurance.ae`), `GA4_PROPERTY_ID`
(default `352139705`).

## 2. AI assistant tracking

1. Create API keys for the assistants you want tracked (any subset):
   - ChatGPT: platform.openai.com → API keys → `OPENAI_API_KEY`
   - Perplexity (off for now, no key set; add the key later to switch it on): perplexity.ai → Settings → API → `PERPLEXITY_API_KEY`
   - Gemini: aistudio.google.com → Get API key → `GEMINI_API_KEY`. On the free tier Google gives no
     Google Search allowance for Gemini 3 models, so Gemini answers without web search (the dashboard
     says so). Adding billing to the Google AI Studio project turns search back on automatically.
   - Groq (free, no card): console.groq.com → API Keys → `GROQ_API_KEY`. Groq is Gemini's fallback:
     each question goes to Gemini with search, then Gemini without search, then the lighter Gemini
     model, and only if all of those fail (free limits used up, busy, outage) to Groq's
     `openai/gpt-oss-120b` with its built-in browser search (`groq/compound` was shut down on
     21 Sep 2026; change the model with `GROQ_MODEL`). The dashboard says how many of
     Gemini's answers came from Groq. Without a Gemini key, Groq is asked on its own instead.
   - Claude: console.anthropic.com → API keys → `ANTHROPIC_API_KEY`
2. Add a `CRON_SECRET` env var: any long random string (e.g. from a password generator).
   Vercel sends it to the daily job automatically; it stops anyone else triggering paid API calls.
3. Redeploy. A daily job (03:17 UTC, see `vercel.json`) asks 2 of the 14 questions in
   `lib/llm-prompts.js` to each assistant, so every question is asked once a week.
   Results are kept for about a year in the project's Blob store.

To fill the first week straight away, run each slice once (0 to 6) from a terminal:

```bash
for s in 0 1 2 3 4 5 6; do
  curl -s -H "Authorization: Bearer $CRON_SECRET" \
    "https://marketing-dashboard-phi-seven.vercel.app/api/llm-visibility?run=1&slice=$s"; echo
done
```

Models can be changed with `OPENAI_MODEL`, `PERPLEXITY_MODEL`, `GEMINI_MODEL`, `ANTHROPIC_MODEL`, `GROQ_MODEL`.
Rough cost: 14 questions × 4 assistants × ~4.3 weeks ≈ 240 web-search answers a month,
typically a few US dollars per assistant.

### Editing the questions

`lib/llm-prompts.js` holds the questions (English and Arabic), our brand patterns and the
competitor list. Keep each question's `id` unchanged so its history lines up; add new ones freely.

## How the numbers are worked out

- **Blog vs main site**: by URL. `/blog/ar/` = Blog (Arabic), other `/blog/` = Blog (English),
  `/ar/` = Main site (Arabic), everything else = Main site (English).
- **Non-brand clicks**: all clicks minus clicks on searches containing BuyAnyInsurance in English
  or Arabic.
- **AI assistant visits**: GA4 sessions whose source is chatgpt, perplexity, gemini, claude,
  copilot, deepseek, grok, meta.ai, mistral and similar.
- **Named / linked / rank**: from each assistant's latest answer to each question. Rank is our
  position among the insurance sites the answer names (1 = named first).
- Search Console runs about 2 days behind. The blog started sending data to GA4 on 4 Dec 2026.

## Ask the data (floating question bar)

The bar at the bottom centre of the dashboard (press `/` to jump to it) answers questions about the
figures loaded on the page: the selected date range and the period before it, campaign rows, ad
spend, the trend charts, organic search and AI visibility. The page sends those figures with each
question to `api/ask.js`, which asks Claude using `ANTHROPIC_API_KEY` (the same key as AI tracking).

- Model: `claude-sonnet-5-5` by default; change it with `ASK_MODEL`.
- Follow-up questions remember the last 6 answers in the same browser tab; **Clear** starts over.
- Each server instance allows 40 questions per 10 minutes per visitor, so a stuck script can't run
  up the bill. The data is sent with prompt caching, so follow-ups on the same data cost less.
