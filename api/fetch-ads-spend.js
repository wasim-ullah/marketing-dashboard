/**
 * Vercel Serverless Function: Fetch ads spend from Facebook Ads, Google Ads & Microsoft Bing Ads
 * Environment variables needed:
 * - FACEBOOK_ACCESS_TOKEN
 * - FACEBOOK_AD_ACCOUNT_ID
 * - BING_CLIENT_ID, BING_CLIENT_SECRET, BING_REFRESH_TOKEN (get it from /api/bing-auth)
 * - BING_DEVELOPER_TOKEN, BING_CUSTOMER_ID, BING_ACCOUNT_ID
 *   (or, preferred: BING_INGEST_SECRET + a Vercel Blob store, fed by scripts/microsoft-ads-script.js)
 * - Google Ads: BING_INGEST_SECRET + Vercel Blob, fed by scripts/google-ads-script.js
 * - TikTok Ads: TIKTOK_ACCESS_TOKEN + TIKTOK_ADVERTISER_ID (Marketing API); fallback data/tiktok-ads.json
 */

module.exports = async function handler(req, res) {
  // Set CORS headers
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { startDate, endDate } = req.body;

  if (!startDate || !endDate) {
    return res.status(400).json({ error: 'startDate and endDate are required' });
  }

  try {
    // Fetch from all three sources in parallel
    const [facebookData, googleData, bingData, tiktokData] = await Promise.all([
      fetchFacebookAdsData(startDate, endDate),
      fetchGoogleAdsData(startDate, endDate),
      fetchBingAdsData(startDate, endDate),
      fetchTiktokAdsData(startDate, endDate),
    ]);

    // Combine and structure the data
    const combinedData = combineAdsData(facebookData, googleData, bingData, tiktokData);

    return res.status(200).json({
      status: 'success',
      data: combinedData,
      timestamp: new Date(),
    });
  } catch (error) {
    console.error('Ads data fetch error:', error);
    return res.status(500).json({
      error: 'Failed to fetch ads data',
      message: error.message,
    });
  }
}

// Graph API version for Facebook. v18.0 (2023) was used until Dec 2026; pin a current one and
// override with FB_API_VERSION when Meta retires it.
const FB_API_VERSION = process.env.FB_API_VERSION || 'v26.0';
// Error codes Meta marks as temporary or throttling: worth a short retry
const FB_RETRY_CODES = new Set([1, 2, 4, 17, 341, 613, 80000, 80004]);
// Rate-limit codes: wait longer before the retry
const FB_RATE_CODES = new Set([4, 17, 613, 80000, 80004]);
// Per-instance memory, so the trend charts (one request per month) don't repeat work:
// the account's name/currency, and whether the full report with conversions is currently failing
const FB_ACCOUNT_TTL_MS = 60 * 60 * 1000;
const FB_SKIP_FULL_MS = 30 * 60 * 1000;
const fbMemo = { account: null, accountAt: 0, fullFailedAt: 0 };

/**
 * GET a Graph API URL, retrying once on temporary errors, and logging Meta's full error
 * (code, subcode, trace id, throttle header) so failures can be diagnosed.
 */
async function fbGet(url, label) {
  let last = null;
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise((r) => setTimeout(r, last && FB_RATE_CODES.has(last.code) ? 6000 : 2000));
    let res;
    let body;
    try {
      res = await fetch(url);
      body = await res.json().catch(() => ({}));
    } catch (e) {
      last = { message: e.message, transient: true };
      console.error(`[Facebook] ${label} request failed (attempt ${i + 1}): ${e.message}`);
      continue;
    }
    if (res.ok && !body.error) return body;
    const e = body.error || {};
    last = {
      message: e.message || `HTTP ${res.status}`,
      code: e.code,
      subcode: e.error_subcode,
      type: e.type,
      transient: !!e.is_transient || FB_RETRY_CODES.has(e.code) || res.status >= 500,
      trace: e.fbtrace_id,
      throttle: res.headers.get('x-fb-ads-insights-throttle') || undefined,
    };
    console.error(`[Facebook] ${label} failed (attempt ${i + 1}): ${JSON.stringify(last)}`);
    if (!last.transient) break;
  }
  const codeText = last.code ? ` (code ${last.code}${last.subcode ? `/${last.subcode}` : ''})` : '';
  const err = new Error(`Facebook API error: ${last.message}${codeText}`);
  err.fb = last;
  throw err;
}

/**
 * Fetch Facebook Ads spend by campaign from the Marketing API (version FB_API_VERSION)
 * Requires: FACEBOOK_ACCESS_TOKEN and FACEBOOK_AD_ACCOUNT_ID
 */
async function fetchFacebookAdsData(startDate, endDate) {
  const adAccountId = process.env.FACEBOOK_AD_ACCOUNT_ID;
  const accessToken = process.env.FACEBOOK_ACCESS_TOKEN;
  const USD_TO_AED = 3.67; // Fixed exchange rate

  if (!adAccountId || !accessToken) {
    console.warn('Missing Facebook API credentials (FACEBOOK_ACCESS_TOKEN or FACEBOOK_AD_ACCOUNT_ID)');
    return {
      source: 'facebook_ads',
      totalSpend: 0,
      bySource: {},
      error: 'Missing Facebook API credentials',
    };
  }

  try {
    // Ensure account ID has 'act_' prefix
    const formattedAccountId = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;

    // Look up the account's own name and billing currency
    const base = `https://graph.facebook.com/${FB_API_VERSION}/${formattedAccountId}`;
    if (!fbMemo.account || Date.now() - fbMemo.accountAt > FB_ACCOUNT_TTL_MS) {
      fbMemo.account = await fbGet(`${base}?fields=name,currency&access_token=${accessToken}`, 'account');
      fbMemo.accountAt = Date.now();
    }
    const account = fbMemo.account;
    const currency = account.currency || 'USD';
    // Only convert when the account is billed in USD; AED accounts are used as-is
    const rate = currency === 'AED' ? 1 : currency === 'USD' ? USD_TO_AED : null;
    if (rate === null) throw new Error(`Ad account currency ${currency} is not supported (expected AED or USD)`);

    console.log(`[Facebook] ${account.name} (${formattedAccountId}), currency ${currency}, ${startDate} to ${endDate}, API ${FB_API_VERSION}`);

    // Campaign-level spend. If Meta keeps failing on the full report, fall back to simpler ones
    // so spend still shows: first without conversions ("actions"), then account totals only.
    const timeRange = encodeURIComponent(JSON.stringify({ since: startDate, until: endDate }));
    const variants = [
      { name: 'campaigns', level: 'campaign', fields: 'campaign_name,campaign_id,spend,clicks,impressions,actions' },
      { name: 'campaigns without conversions', level: 'campaign', fields: 'campaign_name,campaign_id,spend,clicks,impressions' },
      { name: 'account total', level: 'account', fields: 'spend,clicks,impressions' },
    ];
    let data = null;
    let used = null;
    let firstError = null;
    // While the full report is known to be failing, start with the simpler one
    const skipFull = Date.now() - fbMemo.fullFailedAt < FB_SKIP_FULL_MS;
    for (const v of skipFull ? variants.slice(1) : variants) {
      try {
        data = { data: [] };
        let url = `${base}/insights?level=${v.level}&limit=500&fields=${v.fields}&time_range=${timeRange}&access_token=${accessToken}`;
        // Follow pagination so no campaigns are missed
        while (url) {
          const page = await fbGet(url, `insights (${v.name})`);
          data.data.push(...(page.data || []));
          url = page.paging?.next || null;
        }
        used = v;
        break;
      } catch (e) {
        firstError = firstError || e;
        data = null;
        // Server-side failure on the full report (not a rate limit): skip it for a while
        if (v === variants[0] && e.fb && !FB_RATE_CODES.has(e.fb.code)) fbMemo.fullFailedAt = Date.now();
        // Only a temporary/server-side failure is worth trying a simpler report for
        if (!(e.fb && e.fb.transient)) throw e;
      }
    }
    if (!data) throw firstError;
    if (used !== variants[0]) console.warn(`[Facebook] ${skipFull ? 'Full report skipped (failing recently)' : 'Full report failed'}; using fallback: ${used.name}`);
    const note = used === variants[0] ? undefined
      : used.level === 'account' ? 'Facebook is having trouble with campaign reports right now, so only total spend is shown.'
      : 'Facebook is having trouble with conversion figures right now, so campaign conversions are left out.';

    let totalSpend = 0;
    const bySource = {};

    // Parse response data
    if (data.data && Array.isArray(data.data)) {
      console.log(`[Facebook] Found ${data.data.length} records`);

      data.data.forEach((row) => {
        // Convert to AED only if the account is billed in USD
        const spendAED = parseFloat(row.spend || 0) * rate;
        totalSpend += spendAED;

        const campaign = row.campaign_name || (used.level === 'account' ? 'All campaigns (total only)' : `Campaign ${row.campaign_id || 'Unknown'}`);
        if (!bySource[campaign]) {
          bySource[campaign] = {
            spend: 0,
            clicks: 0,
            impressions: 0,
            conversions: 0,
            campaignId: row.campaign_id,
          };
        }

        bySource[campaign].spend += spendAED;
        bySource[campaign].clicks += parseInt(row.clicks || 0);
        bySource[campaign].impressions += parseInt(row.impressions || 0);

        // Parse actions for conversions
        if (row.actions && Array.isArray(row.actions)) {
          const conversions = row.actions.find(
            (a) => a.action_type === 'omni_conversion' || a.action_type === 'purchase'
          );
          if (conversions) {
            bySource[campaign].conversions += parseInt(conversions.value || 0);
          }
        }
      });
    } else if (data.data && data.data.length === 0) {
      console.log('[Facebook] No data returned for this date range');
    }

    console.log(`[Facebook] Total spend: AED ${totalSpend.toFixed(2)}, Campaigns: ${Object.keys(bySource).length}`);

    return {
      source: 'facebook_ads',
      totalSpend: totalSpend,
      bySource: bySource,
      account: { id: formattedAccountId, name: account.name, currency, note },
    };
  } catch (error) {
    console.error('[Facebook] Ads API error:', error.message);
    return {
      source: 'facebook_ads',
      totalSpend: 0,
      bySource: {},
      error: error.message,
    };
  }
}

/**
 * Fetch Google Ads data pushed by scripts/google-ads-script.js
 */
async function fetchGoogleAdsData(startDate, endDate) {
  return fetchViaScript('google', 'Google Ads', startDate, endDate);
}

/**
 * TikTok Ads spend.
 * Live route: TikTok Marketing API (report/integrated/get). The token is saved by /api/tiktok-auth
 * (or set as TIKTOK_ACCESS_TOKEN); TIKTOK_ADVERTISER_ID defaults to BAI's ad account.
 * TikTok's long-lived token does not expire unless the approval is revoked.
 * Fallback: daily rows kept by hand in data/tiktok-ads.json.
 */
const TIKTOK_API = 'https://business-api.tiktok.com/open_api/v1.3';
const ttMemo = { currency: null, name: null, at: 0 };

async function ttGet(path, params, token) {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]))
  );
  const res = await fetch(`${TIKTOK_API}${path}?${qs}`, { headers: { 'Access-Token': token } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.code !== 0) {
    throw new Error(`TikTok API error: ${body.message || `HTTP ${res.status}`}${body.code ? ` (code ${body.code})` : ''}`);
  }
  return body.data || {};
}

async function fetchTiktokAdsData(startDate, endDate) {
  const advertiserId = process.env.TIKTOK_ADVERTISER_ID || '7580319212640878609';
  // Token: from Vercel env, or the one /api/tiktok-auth saved in the Blob store
  let token = process.env.TIKTOK_ACCESS_TOKEN;
  if (!token) {
    try {
      const { readJson } = require('../lib/json-store');
      const saved = await readJson('tiktok-token');
      token = saved && saved.access_token;
    } catch (e) {
      // no Blob store or nothing saved yet
    }
  }
  if (token) return fetchTiktokViaApi(startDate, endDate, token, advertiserId);
  return fetchTiktokFromFile(startDate, endDate);
}

async function fetchTiktokViaApi(startDate, endDate, token, advertiserId) {
  const source = 'tiktok_ads';
  const USD_TO_AED = 3.67;
  try {
    if (!ttMemo.currency || Date.now() - ttMemo.at > 60 * 60 * 1000) {
      const info = await ttGet('/advertiser/info/', { advertiser_ids: [advertiserId], fields: ['name', 'currency'] }, token);
      const a = (info.list || [])[0] || {};
      ttMemo.currency = a.currency || 'AED';
      ttMemo.name = a.name || null;
      ttMemo.at = Date.now();
    }
    const currency = ttMemo.currency;
    const rate = currency === 'AED' ? 1 : currency === 'USD' ? USD_TO_AED : null;
    if (rate === null) throw new Error(`TikTok account currency ${currency} is not supported (expected AED or USD)`);

    // Nothing before the account's first TikTok ad, and TikTok rejects future dates
    const today = new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10); // Dubai date
    const end = endDate > today ? today : endDate;
    if (startDate > end) return { source, totalSpend: 0, bySource: {}, account: { id: advertiserId, name: ttMemo.name, currency } };

    const bySource = {};
    let totalSpend = 0;
    let page = 1;
    for (;;) {
      const data = await ttGet('/report/integrated/get/', {
        advertiser_id: advertiserId,
        report_type: 'BASIC',
        data_level: 'AUCTION_CAMPAIGN',
        dimensions: ['campaign_id'],
        metrics: ['campaign_name', 'spend', 'clicks', 'impressions', 'conversion'],
        start_date: startDate,
        end_date: end,
        page,
        page_size: 1000,
      }, token);
      for (const row of data.list || []) {
        const m = row.metrics || {};
        const id = row.dimensions?.campaign_id;
        const name = m.campaign_name || `Campaign ${id}`;
        const spend = (parseFloat(m.spend) || 0) * rate;
        bySource[name] = bySource[name] || { spend: 0, clicks: 0, impressions: 0, conversions: 0, campaignId: id };
        bySource[name].spend += spend;
        bySource[name].clicks += parseInt(m.clicks) || 0;
        bySource[name].impressions += parseInt(m.impressions) || 0;
        bySource[name].conversions += parseInt(m.conversion) || 0;
        totalSpend += spend;
      }
      const info = data.page_info || {};
      if (!info.total_page || page >= info.total_page) break;
      page++;
    }
    console.log(`[TikTok] ${ttMemo.name} ${startDate}..${end}: AED ${totalSpend.toFixed(2)}, ${Object.keys(bySource).length} campaigns`);
    return { source, totalSpend, bySource, account: { id: advertiserId, name: ttMemo.name, currency } };
  } catch (error) {
    console.error('[TikTok] API error:', error.message);
    return { source, totalSpend: 0, bySource: {}, error: error.message };
  }
}

async function fetchTiktokFromFile(startDate, endDate) {
  const source = 'tiktok_ads';
  try {
    const store = require('../data/tiktok-ads.json');
    const bySource = {};
    let totalSpend = 0;
    for (const r of store.rows || []) {
      if (r.date < startDate || r.date > endDate) continue;
      const name = r.campaign || `Campaign ${r.campaignId}`;
      bySource[name] = bySource[name] || { spend: 0, clicks: 0, impressions: 0, conversions: 0, campaignId: r.campaignId };
      bySource[name].spend += Number(r.spend) || 0;
      bySource[name].clicks += Number(r.clicks) || 0;
      bySource[name].impressions += Number(r.impressions) || 0;
      bySource[name].conversions += Number(r.conversions) || 0;
      totalSpend += Number(r.spend) || 0;
    }
    const lastDay = (store.rows || []).map((r) => r.date).sort().pop();
    const notes = ['not connected to the TikTok API yet (open /api/tiktok-auth), figures copied from TikTok Ads Manager'];
    if (lastDay && endDate > lastDay) notes.push(`last day entered ${lastDay}`);
    return {
      source,
      totalSpend,
      bySource,
      account: { ...(store.account || {}), updatedAt: store.updatedAt, manual: true, note: notes.join(' · ') },
    };
  } catch (error) {
    console.error('[TikTok] data file error:', error.message);
    return { source, totalSpend: 0, bySource: {}, error: error.message };
  }
}

/**
 * Fetch Microsoft Bing Ads data
 * Placeholder for future implementation
 */
async function fetchBingAdsData(startDate, endDate) {
  // Preferred route: data pushed hourly by the Microsoft Ads script (no Azure needed)
  if (process.env.ADS_INGEST_SECRET || process.env.BING_INGEST_SECRET) return fetchViaScript('bing', 'Microsoft Ads', startDate, endDate);
  // Alternative route: Microsoft Advertising API (needs an Azure app + refresh token)
  return fetchBingViaApi(startDate, endDate);
}

// Read spend that a platform's script pushed into storage (see lib/ingest-handler.js)
async function fetchViaScript(platform, label, startDate, endDate) {
  const USD_TO_AED = 3.67;
  const source = `${platform}_ads`;
  try {
    const { readStore, ingestSecret } = require('../lib/ads-store');
    if (!ingestSecret()) {
      return { source, totalSpend: 0, bySource: {}, error: `${label} not connected yet (BING_INGEST_SECRET is not set)` };
    }
    const store = await readStore(platform);
    if (!store || !store.rows || store.rows.length === 0) {
      return { source, totalSpend: 0, bySource: {}, error: `Waiting for the first data from the ${label} script. Run the script once in ${label}.` };
    }

    const currency = store.account?.currency || 'AED';
    if (currency !== 'AED' && currency !== 'USD') {
      throw new Error(`${label} account currency ${currency} is not supported (expected AED or USD)`);
    }
    const rate = currency === 'USD' ? USD_TO_AED : 1;

    let totalSpend = 0;
    const bySource = {};
    for (const r of store.rows) {
      if (r.date < startDate || r.date > endDate) continue;
      const name = r.campaign || `Campaign ${r.campaignId}`;
      bySource[name] = bySource[name] || { spend: 0, clicks: 0, impressions: 0, conversions: 0, campaignId: r.campaignId };
      const spend = r.spend * rate;
      bySource[name].spend += spend;
      bySource[name].clicks += r.clicks;
      bySource[name].impressions += r.impressions;
      bySource[name].conversions += r.conversions;
      totalSpend += spend;
    }

    const covered = store.coveredFrom || store.rows.map((r) => r.date).sort()[0];
    const note = startDate < covered ? `${label} data only goes back to ${covered}` : null;

    return {
      source,
      totalSpend,
      bySource,
      account: { ...(store.account || {}), currency, updatedAt: store.updatedAt, note },
    };
  } catch (error) {
    console.error(`[${platform}] Script data error:`, error.message);
    return { source, totalSpend: 0, bySource: {}, error: error.message };
  }
}

async function fetchBingViaApi(startDate, endDate) {
  const {
    BING_CLIENT_ID, BING_CLIENT_SECRET, BING_REFRESH_TOKEN,
    BING_DEVELOPER_TOKEN, BING_CUSTOMER_ID, BING_ACCOUNT_ID,
  } = process.env;
  const USD_TO_AED = 3.67;

  if (!BING_CLIENT_ID || !BING_REFRESH_TOKEN || !BING_DEVELOPER_TOKEN || !BING_CUSTOMER_ID || !BING_ACCOUNT_ID) {
    return { source: 'bing_ads', totalSpend: 0, bySource: {}, error: 'Bing Ads not connected yet (missing BING_* environment variables)' };
  }

  try {
    // 1. Swap the long-lived refresh token for a short-lived access token
    const tokenBody = new URLSearchParams({
      client_id: BING_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: BING_REFRESH_TOKEN,
      scope: 'https://ads.microsoft.com/msads.manage offline_access',
    });
    if (BING_CLIENT_SECRET) tokenBody.set('client_secret', BING_CLIENT_SECRET);
    const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody,
    });
    const token = await tokenRes.json();
    if (!token.access_token) {
      throw new Error(`Microsoft sign-in failed: ${token.error_description || token.error || tokenRes.status}. Re-run /api/bing-auth to get a new refresh token.`);
    }

    const headers = {
      'Authorization': `Bearer ${token.access_token}`,
      'DeveloperToken': BING_DEVELOPER_TOKEN,
      'CustomerId': String(BING_CUSTOMER_ID),
      'CustomerAccountId': String(BING_ACCOUNT_ID),
      'Content-Type': 'application/json',
    };
    const base = 'https://reporting.api.bingads.microsoft.com/Reporting/v13/GenerateReport';
    const toDate = (s) => { const [y, m, d] = s.split('-').map(Number); return { Year: y, Month: m, Day: d }; };

    // 2. Ask Microsoft to build a campaign performance report for the date range
    const submitRes = await fetch(`${base}/Submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ReportRequest: {
          Type: 'CampaignPerformanceReportRequest',
          ReportName: 'Dashboard campaign spend',
          Format: 'Csv',
          FormatVersion: '2.0',
          ReturnOnlyCompleteData: false,
          ExcludeReportHeader: true,
          ExcludeReportFooter: true,
          ExcludeColumnHeaders: false,
          Aggregation: 'Summary',
          Columns: ['AccountName', 'CampaignId', 'CampaignName', 'CurrencyCode', 'Spend', 'Clicks', 'Impressions', 'Conversions'],
          Scope: { AccountIds: [Number(BING_ACCOUNT_ID)] },
          Time: {
            CustomDateRangeStart: toDate(startDate),
            CustomDateRangeEnd: toDate(endDate),
            ReportTimeZone: 'AbuDhabiMuscat',
          },
        },
      }),
    });
    const submit = await submitRes.json();
    if (!submitRes.ok || !submit.ReportRequestId) {
      throw new Error(`Bing report request failed: ${bingErrorText(submit) || submitRes.status}`);
    }

    // 3. Wait for the report to be ready (usually a few seconds)
    let downloadUrl = null;
    const deadline = Date.now() + 45000;
    while (true) {
      const pollRes = await fetch(`${base}/Poll`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ReportRequestId: submit.ReportRequestId }),
      });
      const poll = await pollRes.json();
      const status = poll.ReportRequestStatus?.Status;
      if (!pollRes.ok || status === 'Error') throw new Error(`Bing report failed: ${bingErrorText(poll) || status}`);
      if (status === 'Success') { downloadUrl = poll.ReportRequestStatus.ReportDownloadUrl; break; }
      if (Date.now() > deadline) throw new Error('Bing report took too long to generate, try again');
      await new Promise((r) => setTimeout(r, 1500));
    }

    // No URL means no activity in this date range
    if (!downloadUrl) {
      console.log('[Bing] No data for this date range');
      return { source: 'bing_ads', totalSpend: 0, bySource: {} };
    }

    // 4. Download the zipped CSV and add up spend per campaign
    const zipBuf = Buffer.from(await (await fetch(downloadUrl)).arrayBuffer());
    const rows = parseCsv(unzipFirstFile(zipBuf).replace(/^﻿/, ''));
    const [header, ...records] = rows;
    const col = (name) => header.indexOf(name);

    let totalSpend = 0;
    let accountName = null;
    let currency = null;
    const bySource = {};
    for (const r of records) {
      if (r.length < header.length) continue;
      currency = r[col('CurrencyCode')] || currency;
      accountName = r[col('AccountName')] || accountName;
      const rate = currency === 'USD' ? USD_TO_AED : 1;
      const num = (v) => parseFloat(String(v || '0').replace(/,/g, '')) || 0;
      const spend = num(r[col('Spend')]) * rate;
      const name = r[col('CampaignName')] || `Campaign ${r[col('CampaignId')]}`;
      bySource[name] = bySource[name] || { spend: 0, clicks: 0, impressions: 0, conversions: 0, campaignId: r[col('CampaignId')] };
      bySource[name].spend += spend;
      bySource[name].clicks += num(r[col('Clicks')]);
      bySource[name].impressions += num(r[col('Impressions')]);
      bySource[name].conversions += num(r[col('Conversions')]);
      totalSpend += spend;
    }
    if (currency && currency !== 'AED' && currency !== 'USD') {
      throw new Error(`Bing account currency ${currency} is not supported (expected AED or USD)`);
    }

    console.log(`[Bing] ${accountName} (${BING_ACCOUNT_ID}), ${currency}, total AED ${totalSpend.toFixed(2)}, campaigns ${Object.keys(bySource).length}`);
    return {
      source: 'bing_ads',
      totalSpend,
      bySource,
      account: { id: String(BING_ACCOUNT_ID), name: accountName, currency },
    };
  } catch (error) {
    console.error('[Bing] Ads API error:', error.message);
    return { source: 'bing_ads', totalSpend: 0, bySource: {}, error: error.message };
  }
}

function bingErrorText(body) {
  if (!body) return '';
  const errs = body.OperationErrors || body.Errors || body.BatchErrors;
  if (Array.isArray(errs) && errs.length) return errs.map((e) => e.Message || e.ErrorCode).join('; ');
  return body.Message || body.message || '';
}

// Extract the first file from a zip buffer (Microsoft reports are a single zipped CSV)
function unzipFirstFile(buf) {
  const zlib = require('zlib');
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return buf.toString('utf8'); // not zipped
  const cd = buf.readUInt32LE(eocd + 16);
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(dataStart, dataStart + compSize);
  return (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

/**
 * Combine data from all three platforms
 */
function combineAdsData(facebookData, googleData, bingData, tiktokData = {}) {
  const combinedSpend = {
    facebook: facebookData.totalSpend || 0,
    google: googleData.totalSpend || 0,
    bing: bingData.totalSpend || 0,
    tiktok: tiktokData.totalSpend || 0,
    total:
      (facebookData.totalSpend || 0) +
      (googleData.totalSpend || 0) +
      (bingData.totalSpend || 0) +
      (tiktokData.totalSpend || 0),
  };

  const combinedBySource = {
    facebook_campaigns: facebookData.bySource || {},
    google_campaigns: googleData.bySource || {},
    bing_campaigns: bingData.bySource || {},
    tiktok_campaigns: tiktokData.bySource || {},
  };

  return {
    spend: combinedSpend,
    campaigns: combinedBySource,
    summary: {
      totalAdSpend: combinedSpend.total,
      facebookSpend: combinedSpend.facebook,
      googleSpend: combinedSpend.google,
      bingSpend: combinedSpend.bing,
      tiktokSpend: combinedSpend.tiktok,
      facebookPercentage:
        combinedSpend.total > 0
          ? ((combinedSpend.facebook / combinedSpend.total) * 100).toFixed(2)
          : 0,
      googlePercentage:
        combinedSpend.total > 0
          ? ((combinedSpend.google / combinedSpend.total) * 100).toFixed(2)
          : 0,
      bingPercentage:
        combinedSpend.total > 0
          ? ((combinedSpend.bing / combinedSpend.total) * 100).toFixed(2)
          : 0,
    },
    facebookAccount: facebookData.account || null,
    bingAccount: bingData.account || null,
    googleAccount: googleData.account || null,
    tiktokAccount: tiktokData.account || null,
    errors: {
      facebook: facebookData.error || null,
      google: googleData.error || null,
      bing: bingData.error || null,
      tiktok: tiktokData.error || null,
    },
  };
}
