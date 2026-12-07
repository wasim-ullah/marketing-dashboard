/**
 * "Ask the data": answers questions about the figures currently loaded on the dashboard.
 *
 * POST /api/ask  { question, history: [{ q, a }], context: {...}, today: 'YYYY-MM-DD' }
 *   -> { success, answer }
 *
 * The page sends the figures it has loaded (paid/unpaid totals, campaigns, ad spend, trends,
 * organic search, AI visibility), so answers match what's on screen. Uses ANTHROPIC_API_KEY;
 * the model can be changed with ASK_MODEL.
 */

const MODEL = process.env.ASK_MODEL || 'claude-sonnet-5-5';
const MAX_QUESTION = 1000;
const MAX_CONTEXT = 250000; // characters of JSON
const MAX_HISTORY = 6;
const CALL_TIMEOUT_MS = 110000;
// Claude thinks before answering, and that thinking counts toward max_tokens, so this has to
// leave plenty of room for the answer itself (answers are kept short by the instructions)
const MAX_TOKENS = 8000;

// Light per-instance rate limit so a stuck script can't run up the API bill
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 40;
const hits = new Map();

const INSTRUCTIONS = `You are the analyst built into BuyAnyInsurance's Marketing Performance Dashboard.
BuyAnyInsurance (BAI) is a UAE insurance comparison site (car and health insurance). People on the
marketing team ask you questions about the dashboard's figures. Answer from the DASHBOARD DATA only.

How the figures work:
- Currency is AED. Ad spend comes from the Facebook, Google Ads and Microsoft (Bing) ad platforms;
  USD accounts are converted at 3.67. Google and Bing spend data only exists from August 2026.
- Leads, sales and revenue come from Skye, BAI's lead system. Leads exclude deleted leads.
- BAI Split is BAI's share of revenue: 17% for car, 10% for health (health campaigns start "hlt").
- ROAS = revenue / spend. BAI ROAS = BAI Split / spend; below 1x means BAI's share doesn't cover
  the ad spend. Cost per lead = spend / leads. Conversion rate = sales / leads.
- "Paid" rows come from Facebook, Google or Bing (matched on UTM source) or are marked paid in Skye.
  Everything else (organic, referrals, calls, WhatsApp...) is "unpaid".
- "main" holds the date range selected at the top of the dashboard, the period before it, and
  campaign-level rows. "trends" holds month-by-month and/or week-by-week figures up to today;
  "partial": true means that period is still in progress, and a null spend means no data for that
  channel then (not zero).
- "organic" is Google Search Console (runs about 2 days behind) split into Blog/Main site and
  English/Arabic, plus GA4 organic sessions, visits from AI assistants and blog CTA clicks. Blog pages
  only send to GA4 from 4 Dec 2026.
- "aiVisibility" is a weekly check of whether ChatGPT, Gemini and Claude name or link to BAI when
  asked typical customer questions.
- Some sections can be missing (still loading, not connected, or failed); say so if the question
  needs them.

How to answer:
- Lead with the direct answer, then the few figures that support it. Keep it short: usually under
  150 words, unless the user asks for more detail.
- Always say which period a figure is for. Round sensibly (AED 1,234; 3.4%; 2.15x).
- Do the arithmetic carefully. Don't invent figures, campaigns or causes. If the data can't answer
  the question, say what's missing and where on the dashboard (or which date range) would help.
- When something is a judgement (e.g. what to change), say it's a suggestion and base it on the
  numbers.
- Plain text with short bullet lists and **bold** for key figures. No tables, no headings.
- Reply in the language of the question (English or Arabic).`;

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, message: 'Method not allowed' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return res.status(200).json({ success: false, message: 'The AI isn\'t set up yet: add ANTHROPIC_API_KEY in Vercel and redeploy.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX) {
    return res.status(429).json({ success: false, message: 'Too many questions in a short time. Please wait a few minutes.' });
  }
  recent.push(now);
  hits.set(ip, recent);

  const { question, history, context, today } = req.body || {};
  const q = String(question || '').trim();
  if (!q) return res.status(400).json({ success: false, message: 'Please type a question.' });
  if (q.length > MAX_QUESTION) return res.status(400).json({ success: false, message: `Please keep questions under ${MAX_QUESTION} characters.` });

  let contextJson = JSON.stringify(context || {});
  if (contextJson.length > MAX_CONTEXT) {
    return res.status(413).json({ success: false, message: 'There is too much data on the page to send. Try a shorter date range.' });
  }

  const turns = (Array.isArray(history) ? history : []).slice(-MAX_HISTORY)
    .filter((h) => h && h.q && h.a)
    .flatMap((h) => [
      { role: 'user', content: String(h.q).slice(0, MAX_QUESTION) },
      { role: 'assistant', content: String(h.a).slice(0, 6000) },
    ]);

  const dateLine = /^\d{4}-\d{2}-\d{2}$/.test(today || '') ? `Today is ${today}.` : '';
  const body = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: [
      { type: 'text', text: `${INSTRUCTIONS}\n${dateLine}` },
      // Cached so follow-up questions on the same data are cheaper and faster
      { type: 'text', text: `DASHBOARD DATA (JSON):\n${contextJson}`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [...turns, { role: 'user', content: q }],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error('[ask] Anthropic error', r.status, data.error && data.error.message);
      const msg = r.status === 429 || r.status === 529
        ? 'The AI is busy right now. Please try again in a minute.'
        : `The AI couldn't answer (${(data.error && data.error.message) || `HTTP ${r.status}`}).`;
      return res.status(200).json({ success: false, message: msg });
    }
    let answer = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    console.log('[ask]', JSON.stringify({ q: q.slice(0, 120), stop: data.stop_reason, usage: data.usage }));
    if (data.stop_reason === 'max_tokens') {
      if (!answer) {
        return res.status(200).json({ success: false, message: 'That question needed more working than one answer allows. Try splitting it into smaller questions.' });
      }
      answer += '\n\n(Answer cut short. Ask a follow-up for the rest.)';
    }
    if (!answer) {
      return res.status(200).json({ success: false, message: data.stop_reason === 'refusal' ? 'The AI declined to answer that.' : 'No answer came back. Please try rephrasing.' });
    }
    return res.status(200).json({ success: true, answer });
  } catch (e) {
    const msg = e.name === 'AbortError' ? 'The AI took too long to answer. Please try again.' : `The AI couldn't answer (${e.message}).`;
    return res.status(200).json({ success: false, message: msg });
  } finally {
    clearTimeout(timer);
  }
};
