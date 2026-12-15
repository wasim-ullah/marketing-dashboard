/**
 * AI search visibility: does ChatGPT / Perplexity / Gemini / Claude / Groq mention or cite BuyAnyInsurance?
 *
 * GET  /api/llm-visibility            -> summary for the dashboard (no secrets, read-only)
 * GET  /api/llm-visibility?run=1      -> runs today's slice of prompts (Vercel cron, needs
 *                                        "Authorization: Bearer <CRON_SECRET>", which Vercel cron sends)
 *      &slice=0..6                    -> run a chosen slice instead (manual backfill)
 *
 * Prompts are split into 7 daily slices so each run stays well inside the 60 s function limit;
 * every prompt is asked once a week on each assistant that has an API key set.
 * Keys (any subset): OPENAI_API_KEY, PERPLEXITY_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY, GROQ_API_KEY.
 */
const { PROMPTS, BRAND, COMPETITORS } = require('../lib/llm-prompts');
const { readJson, writeJson } = require('../lib/json-store');

const STORE = 'llm-visibility';
const SLICES = 7;
const KEEP_DAYS = 400;
const CALL_TIMEOUT_MS = 110000;
const CONCURRENCY = 4;      // calls in flight at once, so no single provider is flooded
const CATCH_UP = 8;         // extra calls per run to re-ask questions whose last answer failed

// Until when Gemini is asked without Google Search (free keys have no search allowance)
let geminiNoSearchUntil = 0;

// Gemini: with Google Search, then without (free keys get no search allowance on Gemini 3),
// then the lighter model if the main model's daily quota is used up
async function askGemini(prompt, key) {
  const call = (model, search) => post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { 'x-goog-api-key': key }, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    ...(search ? { tools: [{ google_search: {} }] } : {}),
  });
  const quota = (e) => /quota|exhausted/i.test(e.message) || e.status === 429;
  // "This model is currently experiencing high demand" (503): the lighter model usually still answers
  const busy = (e) => e.status >= 500 || /high demand|overloaded|unavailable/i.test(e.message);
  const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const lite = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';
  // Free Gemini keys get no Google Search allowance on Gemini 3 models, so a search request
  // always fails with "exceeded your current quota". Once that happens, answer without search
  // for the rest of the day instead of failing every question.
  let searched = Date.now() >= geminiNoSearchUntil;
  let data;
  try {
    data = await call(model, searched);
  } catch (e) {
    if (!quota(e) && !busy(e)) throw e;
    if (searched && quota(e)) {
      // Search refused for quota: try the same model without search first
      geminiNoSearchUntil = Date.now() + 12 * 3600 * 1000;
      searched = false;
      try {
        data = await call(model, false);
      } catch (e2) {
        if (!quota(e2) && !busy(e2)) throw e2;
        data = await call(lite, false); // daily quota used up or model busy: the lighter model has its own
      }
    } else {
      searched = false;
      data = await call(lite, false);
    }
  }
  const cand = (data.candidates || [])[0] || {};
  const text = ((cand.content && cand.content.parts) || []).map((p) => p.text || '').join('');
  // Grounding links are Google redirect URLs; the chunk title holds the site's domain
  const urls = (((cand.groundingMetadata || {}).groundingChunks) || [])
    .map((c) => c.web && (c.web.title && /\./.test(c.web.title) ? `https://${c.web.title}` : c.web.uri)).filter(Boolean);
  return { text, urls, noSearch: !searched };
}

const PROVIDERS = {
  chatgpt: {
    label: 'ChatGPT', key: 'OPENAI_API_KEY',
    async ask(prompt, key) {
      const data = await post('https://api.openai.com/v1/responses', { Authorization: `Bearer ${key}` }, {
        model: process.env.OPENAI_MODEL || 'gpt-5.5',
        reasoning: { effort: process.env.OPENAI_REASONING || 'low' },
        tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'AE', city: 'Dubai' } }],
        input: prompt,
      });
      let text = '';
      const urls = [];
      (data.output || []).filter((o) => o.type === 'message').forEach((m) => (m.content || []).forEach((c) => {
        if (c.text) text += c.text;
        (c.annotations || []).forEach((a) => a.url && urls.push(a.url));
      }));
      return { text, urls };
    },
  },
  perplexity: {
    label: 'Perplexity', key: 'PERPLEXITY_API_KEY',
    async ask(prompt, key) {
      const data = await post('https://api.perplexity.ai/chat/completions', { Authorization: `Bearer ${key}` }, {
        model: process.env.PERPLEXITY_MODEL || 'sonar',
        messages: [{ role: 'user', content: prompt }],
      });
      const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
      const urls = [...(data.citations || []), ...((data.search_results || []).map((s) => s.url))].filter(Boolean);
      return { text, urls };
    },
  },
  gemini: {
    label: 'Gemini', key: 'GEMINI_API_KEY',
    // If Gemini can't answer at all (free limits used up, outage), Groq answers instead when
    // GROQ_API_KEY is set. Those answers are stored with v: 'groq' and the dashboard says how many.
    async ask(prompt, key) {
      try {
        return await askGemini(prompt, key);
      } catch (e) {
        const groqKey = process.env[PROVIDERS.groq.key];
        if (!groqKey) throw e;
        console.warn(`[llm] Gemini failed (${String(e.message || e).slice(0, 120)}); asking Groq instead`);
        try {
          return { ...(await PROVIDERS.groq.ask(prompt, groqKey)), via: 'groq' };
        } catch (e2) {
          throw new Error(`Gemini: ${String(e.message || e).slice(0, 90)} | Groq fallback: ${String(e2.message || e2).slice(0, 90)}`);
        }
      }
    },
  },
  groq: {
    // Groq's GPT-OSS 120B with its built-in browser search (groq/compound was shut down on
    // 21 Sep 2026). Used as Gemini's fallback; asked on its own only when there is no Gemini key.
    label: 'Groq', key: 'GROQ_API_KEY', fallbackFor: 'gemini',
    async ask(prompt, key) {
      const url = 'https://api.groq.com/openai/v1/chat/completions';
      const auth = { Authorization: `Bearer ${key}` };
      const base = {
        model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
        reasoning_effort: 'low',
      };
      let data;
      try {
        data = await post(url, auth, { ...base, tools: [{ type: 'browser_search' }], tool_choice: 'required' });
      } catch (e) {
        // If the model or account can't use browser search, still get an answer without it
        if (!/browser_search|tool/i.test(String(e.message || e))) throw e;
        console.warn(`[llm] Groq browser search unavailable (${String(e.message).slice(0, 100)}); asking without it`);
        data = await post(url, auth, base);
      }
      const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
      // Drop citation markers like 【2†L6-L10】
      const text = String(msg.content || '').replace(/【[^】]*】/g, '');
      const urls = [];
      // Any web results Groq reports under executed_tools, plus links written in the answer
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if (typeof o.url === 'string') urls.push(o.url);
        Object.values(o).forEach(walk);
      };
      walk(msg.executed_tools);
      (text.match(/https?:\/\/[^\s)\]>"']+/g) || []).forEach((u) => urls.push(u));
      return { text, urls };
    },
  },
  claude: {
    label: 'Claude', key: 'ANTHROPIC_API_KEY',
    async ask(prompt, key) {
      const data = await post('https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
        model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
        max_tokens: 1500,
        // No user_location: Anthropic's web search does not accept country "AE", and every question already names the UAE
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
        messages: [{ role: 'user', content: prompt }],
      });
      let text = '';
      const urls = [];
      (data.content || []).forEach((b) => {
        if (b.type === 'text') {
          text += b.text;
          (b.citations || []).forEach((c) => c.url && urls.push(c.url));
        }
      });
      return { text, urls };
    },
  },
};

// One retry for timeouts, rate limits and server errors
async function post(url, headers, body) {
  try {
    return await postOnce(url, headers, body);
  } catch (e) {
    const busy = e.status === 429 || e.status >= 500 || /abort|timeout|429|rate|overloaded|high demand|unavailable|HTTP 5\d\d|ECONNRESET|fetch failed/i.test(String(e.message || e));
    if (!busy) throw e;
    await new Promise((r) => setTimeout(r, 3000));
    return postOnce(url, headers, body);
  }
}

async function postOnce(url, headers, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error((data.error && (data.error.message || data.error.type)) || `HTTP ${res.status}`);
      err.status = res.status; // kept so "busy" errors (429/5xx) are retried even when the message doesn't say so
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; } };

// Mentioned, cited, rank among brands named, competitors named, cited domains
function analyse(text, urls) {
  const hosts = [...new Set(urls.map(hostOf).filter(Boolean))];
  const firstAt = (re) => { const m = re.exec(text); return m ? m.index : -1; };
  const brands = [{ name: BRAND.name, at: firstAt(BRAND.text), cited: hosts.some((h) => BRAND.host.test(h)) },
    ...COMPETITORS.map((c) => ({ name: c.name, at: firstAt(c.text), cited: hosts.some((h) => c.host.test(h)) }))];
  const named = brands.filter((b) => b.at >= 0 || b.cited).sort((a, b) => (a.at < 0 ? 1e9 : a.at) - (b.at < 0 ? 1e9 : b.at));
  const ours = brands[0];
  return {
    m: ours.at >= 0,
    c: ours.cited,
    r: named.findIndex((b) => b.name === BRAND.name) + 1 || null,
    n: named.length,
    comp: brands.slice(1).filter((b) => b.at >= 0 || b.cited).map((b) => b.name),
    hosts: hosts.slice(0, 10),
    len: text.length,
  };
}

// Assistants asked on their own: a fallback-only one (Groq) runs alone only without its main key
const activeProviders = () => Object.entries(PROVIDERS)
  .filter(([, p]) => process.env[p.key] && !(p.fallbackFor && process.env[PROVIDERS[p.fallbackFor].key]));

const dayNumber = (d) => Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 86400000);

async function runSlice(slice) {
  const providers = activeProviders();
  if (!providers.length) return { ran: 0, message: 'No AI API keys set' };
  const prompts = PROMPTS.filter((_, i) => i % SLICES === slice);
  const date = new Date().toISOString().slice(0, 10);

  const store = (await readJson(STORE)) || { runs: [] };

  const jobs = [];
  prompts.forEach((pr) => providers.forEach(([id, p]) => jobs.push({ pr, id, p })));
  // Catch-up: re-ask questions whose latest answer from an assistant was an error (or never arrived)
  const latest = {};
  (store.runs || []).forEach((r) => { const k = `${r.id}|${r.p}`; if (!latest[k] || latest[k].d <= r.d) latest[k] = r; });
  const queued = new Set(jobs.map((j) => `${j.pr.id}|${j.id}`));
  const retry = [];
  PROMPTS.forEach((pr) => providers.forEach(([id, p]) => {
    const k = `${pr.id}|${id}`;
    if (queued.has(k)) return;
    if (latest[k] && latest[k].err) retry.push({ pr, id, p });
  }));
  jobs.push(...retry.slice(0, CATCH_UP));

  const results = await pool(jobs, CONCURRENCY, async ({ pr, id, p }) => {
    try {
      const { text, urls, noSearch, via } = await p.ask(pr.text, process.env[p.key]);
      return { d: date, p: id, id: pr.id, ...analyse(text, urls), ...(noSearch ? { ns: 1 } : {}), ...(via ? { v: via } : {}) };
    } catch (e) {
      return { d: date, p: id, id: pr.id, err: String(e.message || e).slice(0, 200) };
    }
  });

  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  // Replace same-day results for the same prompt and assistant (re-runs), drop old history
  const fresh = new Set(results.map((r) => `${r.d}|${r.p}|${r.id}`));
  store.runs = store.runs.filter((r) => r.d >= cutoff && !fresh.has(`${r.d}|${r.p}|${r.id}`)).concat(results);
  store.updated = new Date().toISOString();
  await writeJson(STORE, store);
  return { ran: results.length, failed: results.filter((r) => r.err).length, slice, prompts: prompts.map((p) => p.id) };
}

// Run async jobs with a fixed number in flight
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

// Monday of the week (UTC) a date falls in
function weekOf(d) {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}

function summarise(store) {
  const runs = ((store && store.runs) || []).filter((r) => !r.err);
  const configured = activeProviders().map(([id, p]) => ({ id, label: p.label, ...(id === 'gemini' && process.env.GROQ_API_KEY ? { fallback: 'Groq' } : {}) }));
  const providerLabels = Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, p.label]));

  // Latest answer per prompt and assistant
  const latest = {};
  runs.forEach((r) => { const k = `${r.id}|${r.p}`; if (!latest[k] || latest[k].d <= r.d) latest[k] = r; });
  const latestRuns = Object.values(latest);

  const rate = (list, f) => (list.length ? (list.filter(f).length / list.length) * 100 : null);
  const byProvider = configured.map(({ id, label }) => {
    const l = latestRuns.filter((r) => r.p === id);
    return { id, label, answers: l.length, withoutSearch: l.filter((r) => r.ns).length, viaFallback: l.filter((r) => r.v).length, mentionRate: rate(l, (r) => r.m), citationRate: rate(l, (r) => r.c), avgRank: avg(l.filter((r) => r.r).map((r) => r.r)) };
  });

  // Weekly mention and citation rate per assistant
  const weeks = {};
  runs.forEach((r) => {
    const w = weekOf(r.d);
    weeks[w] = weeks[w] || {};
    (weeks[w][r.p] = weeks[w][r.p] || []).push(r);
  });
  const weekly = Object.keys(weeks).sort().slice(-12).map((w) => ({
    week: w,
    providers: Object.fromEntries(Object.entries(weeks[w]).map(([p, l]) => [p, { mentionRate: rate(l, (r) => r.m), citationRate: rate(l, (r) => r.c), answers: l.length }])),
    all: { mentionRate: rate(Object.values(weeks[w]).flat(), (r) => r.m), citationRate: rate(Object.values(weeks[w]).flat(), (r) => r.c) },
  }));

  // Share of voice in the latest answers: how often each brand is named
  const sov = [{ name: BRAND.name, count: latestRuns.filter((r) => r.m || r.c).length, ours: true }]
    .concat(COMPETITORS.map((c) => ({ name: c.name, count: latestRuns.filter((r) => (r.comp || []).includes(c.name)).length })))
    .filter((x) => x.count > 0 || x.ours).sort((a, b) => b.count - a.count);

  const domains = {};
  latestRuns.forEach((r) => (r.hosts || []).forEach((h) => { domains[h] = (domains[h] || 0) + 1; }));
  const topDomains = Object.entries(domains).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([host, count]) => ({ host, count }));

  const prompts = PROMPTS.map((pr) => ({
    id: pr.id, lang: pr.lang, topic: pr.topic, text: pr.text,
    results: Object.fromEntries(configured.map(({ id }) => {
      const r = latest[`${pr.id}|${id}`];
      return [id, r ? { m: r.m, c: r.c, r: r.r, d: r.d, comp: r.comp } : null];
    })),
  }));

  const errors = ((store && store.runs) || []).filter((r) => r.err && !(latest[`${r.id}|${r.p}`] && latest[`${r.id}|${r.p}`].d >= r.d)).slice(-5).map((r) => ({ d: r.d, p: providerLabels[r.p] || r.p, err: r.err }));
  return {
    success: true,
    configured,
    updated: store && store.updated,
    totals: { answers: latestRuns.length, expected: PROMPTS.length * configured.length, mentionRate: rate(latestRuns, (r) => r.m), citationRate: rate(latestRuns, (r) => r.c), promptsTracked: PROMPTS.length },
    byProvider, weekly, shareOfVoice: sov, topDomains, prompts, recentErrors: errors,
  };
}

function avg(list) { return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null; }

module.exports = async function handler(req, res) {
  const q = req.query || {};
  if (q.run) {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
      return res.status(401).json({ success: false, message: 'Not authorised' });
    }
    const slice = q.slice !== undefined ? Number(q.slice) % SLICES : dayNumber(new Date()) % SLICES;
    try {
      return res.status(200).json({ success: true, ...(await runSlice(slice)) });
    } catch (e) {
      return res.status(500).json({ success: false, message: e.message });
    }
  }
  try {
    const store = await readJson(STORE);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=3600');
    return res.status(200).json(summarise(store));
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};
