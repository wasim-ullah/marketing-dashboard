/**
 * Organic search and AI-assistant traffic for the dashboard.
 * GET /api/fetch-organic?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
 *
 * Search Console (clicks, impressions, CTR, position) split into Blog EN / Blog AR / Site EN / Site AR,
 * plus GA4 (organic sessions and key events, sessions referred by AI assistants, blog CTA clicks).
 * Each source fails on its own: a missing credential or API error comes back in `errors`, not as a 500.
 */
const { googleJson, serviceAccount } = require('../lib/google-auth');

const GSC_SITE = process.env.GSC_SITE_URL || 'sc-domain:buyanyinsurance.ae';
const GA4_PROPERTY = process.env.GA4_PROPERTY_ID || '352139705';
const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const GA_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';

// Brand searches: English and Arabic spellings of BuyAnyInsurance
const BRAND_REGEX = '(?i)(buy ?any|buyany|bai insurance|باي ?اني|باي ?أني|بای)';
// Referrers that are AI assistants (GA4 session source)
const AI_SOURCE_REGEX = '(chatgpt|openai|perplexity|gemini\\.google|bard\\.google|claude\\.ai|anthropic|copilot\\.microsoft|copilot\\.cloud|edgeservices|deepseek|grok|x\\.ai|meta\\.ai|mistral|chat\\.mistral|you\\.com|poe\\.com|phind|kagi)';

const SEGMENTS = [
  { key: 'blogEn', label: 'Blog (English)', test: (u) => /\/blog\/(en\/|$)/.test(u) || (/\/blog\//.test(u) && !/\/blog\/ar\//.test(u)) },
  { key: 'blogAr', label: 'Blog (Arabic)', test: (u) => /\/blog\/ar\//.test(u) },
  { key: 'siteAr', label: 'Main site (Arabic)', test: (u) => /buyanyinsurance\.ae\/ar(\/|$|\?)/.test(u) },
  { key: 'siteEn', label: 'Main site (English)', test: () => true },
];
const segmentOf = (url) => SEGMENTS.find((s) => s.test(url)).key;

const AI_NAMES = [
  [/chatgpt|openai/, 'ChatGPT'], [/perplexity/, 'Perplexity'], [/gemini|bard/, 'Gemini'],
  [/claude|anthropic/, 'Claude'], [/copilot|edgeservices/, 'Copilot'], [/deepseek/, 'DeepSeek'],
  [/grok|x\.ai/, 'Grok'], [/meta\.ai/, 'Meta AI'], [/mistral/, 'Mistral'],
];
const aiName = (src) => (AI_NAMES.find(([re]) => re.test(src)) || [null, src])[1];

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

function previousRange(from, to) {
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  const days = Math.round((t - f) / 86400000) + 1;
  const pt = new Date(f.getTime() - 86400000);
  const pf = new Date(pt.getTime() - (days - 1) * 86400000);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { from: iso(pf), to: iso(pt) };
}

// ---------- Search Console ----------
async function gsc(body) {
  const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`;
  const data = await googleJson(url, GSC_SCOPE, { dataState: 'all', ...body });
  return data.rows || [];
}

const emptyTotals = () => ({ clicks: 0, impressions: 0, posSum: 0 });
function finishTotals(t) {
  return {
    clicks: t.clicks,
    impressions: t.impressions,
    ctr: t.impressions ? (t.clicks / t.impressions) * 100 : 0,
    position: t.impressions ? t.posSum / t.impressions : null,
  };
}

async function searchConsole(from, to) {
  const prev = previousRange(from, to);
  const brandFilter = [{ filters: [{ dimension: 'query', operator: 'includingRegex', expression: BRAND_REGEX }] }];
  const blogFilter = [{ filters: [{ dimension: 'page', operator: 'contains', expression: '/blog/' }] }];

  const [pages, prevPages, total, prevTotal, brand, daily, dailyBlog, queries, blogQueries] = await Promise.all([
    gsc({ startDate: from, endDate: to, dimensions: ['page'], rowLimit: 25000 }),
    gsc({ startDate: prev.from, endDate: prev.to, dimensions: ['page'], rowLimit: 25000 }),
    gsc({ startDate: from, endDate: to }),
    gsc({ startDate: prev.from, endDate: prev.to }),
    gsc({ startDate: from, endDate: to, dimensionFilterGroups: brandFilter }),
    gsc({ startDate: from, endDate: to, dimensions: ['date'] }),
    gsc({ startDate: from, endDate: to, dimensions: ['date'], dimensionFilterGroups: blogFilter }),
    gsc({ startDate: from, endDate: to, dimensions: ['query'], rowLimit: 25 }),
    gsc({ startDate: from, endDate: to, dimensions: ['query'], rowLimit: 15, dimensionFilterGroups: blogFilter }),
  ]);

  const bySegment = (rows) => {
    const seg = Object.fromEntries(SEGMENTS.map((s) => [s.key, emptyTotals()]));
    rows.forEach((r) => {
      const t = seg[segmentOf(r.keys[0])];
      t.clicks += r.clicks;
      t.impressions += r.impressions;
      t.posSum += r.position * r.impressions;
    });
    return Object.fromEntries(Object.entries(seg).map(([k, v]) => [k, finishTotals(v)]));
  };

  const one = (rows) => {
    const r = rows[0];
    return r ? { clicks: r.clicks, impressions: r.impressions, ctr: r.ctr * 100, position: r.position } : finishTotals(emptyTotals());
  };
  const totals = one(total);
  const brandTotals = one(brand);

  const dailyBlogMap = Object.fromEntries(dailyBlog.map((r) => [r.keys[0], r]));
  const shapeQuery = (r) => ({ query: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr * 100, position: r.position });

  return {
    range: { from, to },
    previousRange: prev,
    totals,
    previous: one(prevTotal),
    brand: { clicks: brandTotals.clicks, impressions: brandTotals.impressions },
    nonBrand: { clicks: Math.max(0, totals.clicks - brandTotals.clicks), impressions: Math.max(0, totals.impressions - brandTotals.impressions) },
    segments: bySegment(pages),
    previousSegments: bySegment(prevPages),
    segmentLabels: Object.fromEntries(SEGMENTS.map((s) => [s.key, s.label])),
    daily: daily.map((r) => ({
      date: r.keys[0], clicks: r.clicks, impressions: r.impressions,
      blogClicks: dailyBlogMap[r.keys[0]] ? dailyBlogMap[r.keys[0]].clicks : 0,
    })),
    topQueries: queries.map(shapeQuery),
    topBlogQueries: blogQueries.map(shapeQuery),
    topPages: pages.sort((a, b) => b.clicks - a.clicks).slice(0, 15).map((r) => ({
      page: r.keys[0], segment: segmentOf(r.keys[0]), clicks: r.clicks, impressions: r.impressions, ctr: r.ctr * 100, position: r.position,
    })),
    note: 'Search Console data runs about 2 days behind; the last days of a range fill in later.',
  };
}

// ---------- GA4 ----------
const num = (v) => Number(v || 0);
function rowsOf(report, dims, mets) {
  return (report.rows || []).map((r) => {
    const o = {};
    dims.forEach((d, i) => { o[d] = r.dimensionValues[i].value; });
    mets.forEach((m, i) => { o[m] = num(r.metricValues[i].value); });
    return o;
  });
}

async function analytics(from, to) {
  const prev = previousRange(from, to);
  const base = `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}`;
  const dateRanges = [{ startDate: from, endDate: to }];
  const organicFilter = { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } };
  const aiFilter = { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'PARTIAL_REGEXP', value: AI_SOURCE_REGEX, caseSensitive: false } } };
  const mets = ['sessions', 'engagedSessions', 'keyEvents', 'totalUsers'];

  const batch = await googleJson(`${base}:batchRunReports`, GA_SCOPE, {
    requests: [
      { dateRanges, dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: mets.map((name) => ({ name })), limit: 30 },
      { dateRanges, dimensions: [{ name: 'hostName' }, { name: 'landingPage' }], metrics: [{ name: 'sessions' }, { name: 'keyEvents' }], dimensionFilter: organicFilter, limit: 10000 },
      { dateRanges, dimensions: [{ name: 'sessionSource' }], metrics: mets.slice(0, 3).map((name) => ({ name })), dimensionFilter: aiFilter, limit: 100 },
      { dateRanges, dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }], dimensionFilter: organicFilter, limit: 400 },
      { dateRanges: [{ startDate: prev.from, endDate: prev.to }], dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }, { name: 'keyEvents' }], dimensionFilter: aiFilter, limit: 100 },
    ],
  });
  const [channelsR, landingR, aiR, dailyR, prevAiR] = batch.reports;

  const channels = rowsOf(channelsR, ['channel'], mets).sort((a, b) => b.sessions - a.sessions);

  // Organic sessions by section; landingPage is a path, hostName tells the blog's host apart if it differs
  const seg = Object.fromEntries(SEGMENTS.map((s) => [s.key, { sessions: 0, keyEvents: 0 }]));
  rowsOf(landingR, ['host', 'page'], ['sessions', 'keyEvents']).forEach((r) => {
    const k = segmentOf(`https://${r.host}${r.page}`);
    seg[k].sessions += r.sessions;
    seg[k].keyEvents += r.keyEvents;
  });

  const groupAi = (rows) => {
    const out = {};
    rows.forEach((r) => {
      const n = aiName(r.source.toLowerCase());
      out[n] = out[n] || { assistant: n, sessions: 0, engagedSessions: 0, keyEvents: 0 };
      out[n].sessions += r.sessions;
      out[n].engagedSessions += r.engagedSessions || 0;
      out[n].keyEvents += r.keyEvents;
    });
    return Object.values(out).sort((a, b) => b.sessions - a.sessions);
  };
  const ai = groupAi(rowsOf(aiR, ['source'], mets.slice(0, 3)));
  const prevAi = groupAi(rowsOf(prevAiR, ['source'], ['sessions', 'keyEvents']));
  const sum = (arr, k) => arr.reduce((t, x) => t + (x[k] || 0), 0);

  // Blog CTA clicks need the cta_id custom dimension; kept separate so its absence can't break the rest
  let cta = [];
  let ctaError = null;
  try {
    const r = await googleJson(`${base}:runReport`, GA_SCOPE, {
      dateRanges,
      dimensions: [{ name: 'customEvent:cta_id' }, { name: 'customEvent:cta_type' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'cta_click' } } },
      limit: 50,
    });
    cta = rowsOf(r, ['ctaId', 'ctaType'], ['clicks']).sort((a, b) => b.clicks - a.clicks);
  } catch (e) {
    ctaError = e.message;
  }

  const organic = channels.find((c) => c.channel === 'Organic Search') || { sessions: 0, engagedSessions: 0, keyEvents: 0, totalUsers: 0 };
  return {
    channels,
    organic,
    organicBySegment: seg,
    organicDaily: rowsOf(dailyR, ['date'], ['sessions'])
      .map((r) => ({ date: `${r.date.slice(0, 4)}-${r.date.slice(4, 6)}-${r.date.slice(6, 8)}`, sessions: r.sessions }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    ai: { total: { sessions: sum(ai, 'sessions'), engagedSessions: sum(ai, 'engagedSessions'), keyEvents: sum(ai, 'keyEvents') }, previous: { sessions: sum(prevAi, 'sessions'), keyEvents: sum(prevAi, 'keyEvents') }, byAssistant: ai },
    cta,
    ctaError,
    note: 'Blog pages send to this GA4 property from 4 Dec 2026 (when GTM was added to the blog); blog figures before that are missing.',
  };
}

module.exports = async function handler(req, res) {
  const q = req.method === 'POST' ? (req.body || {}) : (req.query || {});
  const from = q.startDate || q.dateFrom;
  const to = q.endDate || q.dateTo;
  if (!isDate(from) || !isDate(to) || from > to) {
    return res.status(400).json({ success: false, message: 'startDate and endDate (YYYY-MM-DD) are required' });
  }

  if (!serviceAccount()) {
    return res.status(200).json({
      success: false,
      setupNeeded: true,
      message: 'Add GOOGLE_SERVICE_ACCOUNT_JSON in Vercel (see docs/ORGANIC-AI-SETUP.md) to show Search Console and GA4 data.',
    });
  }

  const [g, a] = await Promise.allSettled([searchConsole(from, to), analytics(from, to)]);
  const errors = {};
  if (g.status === 'rejected') errors.gsc = g.reason.message;
  if (a.status === 'rejected') errors.ga4 = a.reason.message;

  // Finished ranges don't change much; let Vercel's edge keep them for an hour
  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
  return res.status(200).json({
    success: true,
    gsc: g.status === 'fulfilled' ? g.value : null,
    ga4: a.status === 'fulfilled' ? a.value : null,
    errors,
  });
};
