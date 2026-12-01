import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, devices } from 'playwright';

const SOURCE_CONFIG = {
  targetUrl: process.env.TARGET_URL || 'https://vsc9.vip/',
  liveJsonUrl: process.env.LIVE_JSON_URL || '',
  proxyServer: process.env.PROXY_SERVER || '',
  proxyUsername: process.env.PROXY_USERNAME || '',
  proxyPassword: process.env.PROXY_PASSWORD || '',
  preserveExistingOnEmpty:
    (process.env.PRESERVE_EXISTING_ON_EMPTY || 'true').toLowerCase() !== 'false',
  maxMatchesToVisit: Number(process.env.MAX_MATCHES || 25),
  maxTotalRuntimeMs: Number(process.env.MAX_RUNTIME_MS || 180000),
  gotoTimeoutMs: Number(process.env.GOTO_TIMEOUT_MS || 20000),
  settleWaitMs: Number(process.env.SETTLE_WAIT_MS || 2800),
  onlyM3u8InPlaylist: (process.env.ONLY_M3U8 || 'true').toLowerCase() !== 'false',
  groupTitle: process.env.GROUP_TITLE || 'Giờ Vàng TV',
};

const MATCH_PATH_REGEX = /\/(?:truc-tiep|match|stream|fixture|event)(?:\/|$)/i;

const NON_MATCH_PATH_REGEX =
  /\/(?:tin-bong-da|livescore|nhan-dinh|ket-qua|lich-thi-dau|bang-xep-hang|bxh|top-nha-cai|rap-phim|chat-box|thong-so|trang-chu|ty-le|them)(?:\/|$|\?)/i;

const EXCLUDE_KEYWORDS = [
  'major',
  'esport',
  'cs2',
  'counter-strike',
  'lol',
  'valorant',
  'dota',
  'bong chuyen',
  'volleyball',
  'sultanlar',
  'basketball',
  'bong ro',
  'tennis',
  'badminton',
  'cau long',
  'swiss round',
];

const PLAYER_SELECTORS = [
  'video',
  'iframe',
  '.jwplayer',
  '.vjs-tech',
  '.dplayer',
  '.artplayer-app',
  'button[class*="play"]',
  '[class*="play-btn"]',
  '[class*="btn-play"]',
];

function log(level, message, extra = null) {
  const ts = new Date().toISOString();
  if (extra !== null) console.log(`[${ts}] [${level}] ${message}`, extra);
  else console.log(`[${ts}] [${level}] ${message}`);
}

function normalizeText(text = '') {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanLabel(text = '') {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/,/g, ' -')
    .trim();
}

function cleanTeamName(name = '') {
  return cleanLabel(name)
    .replace(/\?/g, '')
    .replace(/\b(soi kèo|cược ngay|live|hot|xem ngay|trực tiếp|hết hiệp \d|hiệp \d)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugToTitle(slug = '') {
  return cleanTeamName(
    String(slug || '')
      .replace(/-[a-z0-9]{8,}$/i, '')
      .replace(/[-_]+/g, ' ')
  );
}

function parseMatchSlugFromUrl(urlStr = '') {
  try {
    const u = new URL(urlStr);
    const liveId = u.searchParams.get('liveId') || u.searchParams.get('id') || '';
    const lastSeg = u.pathname.split('/').filter(Boolean).pop() || '';
    const cleanedSlug = lastSeg.replace(/-[a-z0-9]{8,}$/i, '');
    const parts = cleanedSlug.split('-vs-');
    if (parts.length === 2) {
      return { home: slugToTitle(parts[0]), away: slugToTitle(parts[1]), liveId };
    }
    return { home: '', away: slugToTitle(cleanedSlug), liveId };
  } catch {
    return { home: '', away: '', liveId: '' };
  }
}

function formatBracketDateTime(rawDate = '', rawTime = '', isLive = false) {
  let datePart = '';
  const lowerDate = normalizeText(rawDate);
  if (lowerDate.includes('hom nay') || lowerDate.includes('today')) {
    const now = new Date();
    datePart = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}`;
  } else {
    const dMatch = String(rawDate || '').match(/(\d{1,2})[-/](\d{1,2})(?:[-/](\d{2,4}))?/);
    if (dMatch) {
      datePart = `${dMatch[1].padStart(2, '0')}/${dMatch[2].padStart(2, '0')}`;
    } else if (isLive) {
      const now = new Date();
      datePart = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}`;
    }
  }

  let timePart = '';
  const tMatch = String(rawTime || '').match(/(\d{1,2}:\d{2})/);
  if (tMatch) timePart = tMatch[1].padStart(5, '0');

  if (timePart && datePart) return `[${timePart} ${datePart}]`;
  if (timePart) return `[${timePart}]`;
  if (datePart) return `[${datePart}]`;
  return isLive ? '[LIVE]' : '[Chưa rõ giờ]';
}

function formatStandardTitle(dateTimeBracket, matchName, caster = '') {
  const cleanMatch = cleanLabel(matchName || 'Trận bóng đá');
  const cleanCaster = cleanLabel(caster || '');
  if (cleanCaster && normalizeText(cleanCaster) !== 'chua ro blv') {
    return `${dateTimeBracket} ${cleanMatch} [ ${cleanCaster} ]`;
  }
  return `${dateTimeBracket} ${cleanMatch}`;
}

function extractCasterName(item) {
  const candidates = [
    item?.caster?.name, item?.caster?.nickname, item?.blv?.name,
    item?.commentator?.name, Array.isArray(item?.blv) ? item.blv[0] : item?.blv,
    item?.caster_name, item?.commentator, item?.streamer?.name, item?.streamer,
  ];
  for (const c of candidates) {
    const raw = typeof c === 'string' ? c : c?.title || c?.name || '';
    const cleaned = cleanLabel(String(raw || '').replace(/^blv[-_\s]*/i, ''));
    if (cleaned) return cleaned;
  }
  return '';
}

function extractMatchListFromPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.response)) return payload.response;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.matches)) return payload.matches;
  if (Array.isArray(payload?.list)) return payload.list;
  if (Array.isArray(payload?.streams)) return payload.streams;
  if (payload?.data && typeof payload.data === 'object') {
    for (const key of ['response', 'matches', 'list', 'streams', 'data']) {
      if (Array.isArray(payload.data[key])) return payload.data[key];
    }
  }
  return [];
}

function isLiveMatchItem(item) {
  return (
    item?.is_live === true ||
    item?.live === true ||
    ['LIVE', 'ONGOING', 'IN_PLAY', 'INPLAY', 'PLAYING'].includes(
      String(item?.status_code || item?.status || '').toUpperCase()
    )
  );
}

function buildOrderedMatchTitle(item, urlStr = '') {
  const isLive = isLiveMatchItem(item);
  const rawDate = item?.date || item?.day_month || item?.match_date || item?.start_time || '';
  const rawTime = item?.time || item?.match_time || item?.start_time || '';
  const dtBracket = formatBracketDateTime(rawDate, rawTime, isLive);

  const slugParsed = parseMatchSlugFromUrl(urlStr);
  const home = cleanTeamName(
    item?.teams?.home?.name || item?.home_name || item?.homeTeam || item?.home_team || slugParsed.home || ''
  );
  const away = cleanTeamName(
    item?.teams?.away?.name || item?.away_name || item?.awayTeam || item?.away_team || slugParsed.away || ''
  );
  const caster = extractCasterName(item);

  let matchName = '';
  if (home && away) {
    matchName = normalizeText(home) === normalizeText(away) ? home : `${home} vs ${away}`;
  } else {
    matchName =
      home || away ||
      cleanLabel(item?.title || item?.match_title || item?.name || item?.league?.title || '') ||
      'Trận bóng đá';
  }
  return formatStandardTitle(dtBracket, matchName, caster);
}

function isM3u8Url(urlStr = '') {
  return /\.m3u8(\?|$)/i.test(String(urlStr || '').trim());
}

function extractM3u8FromText(text = '') {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi);
  return matches ? [...new Set(matches)] : [];
}

function isLikelyApi(urlStr = '', resourceType = '') {
  if (!['fetch', 'xhr'].includes(resourceType)) return false;
  const lower = String(urlStr || '').toLowerCase();
  if (isM3u8Url(lower) || lower.includes('.ts')) return false;
  return (
    lower.includes('/api') || lower.includes('.json') || lower.includes('match') ||
    lower.includes('live') || lower.includes('stream') || lower.includes('fixture') ||
    lower.includes('event') || lower.includes('channel')
  );
}

function isMatchUrlCandidate(fullUrl = '', origin = '') {
  try {
    const parsed = new URL(fullUrl);
    if (parsed.origin !== origin) return false;
    if (NON_MATCH_PATH_REGEX.test(`${parsed.pathname}${parsed.search}`)) return false;
    return MATCH_PATH_REGEX.test(parsed.pathname) || parsed.searchParams.has('liveId');
  } catch {
    return false;
  }
}

function buildMatchListFromApi(payload, baseUrl) {
  const list = extractMatchListFromPayload(payload);
  const origin = new URL(baseUrl).origin;
  const matches = [];
  const seenKeys = new Set();

  const sorted = [...list].sort((a, b) => (isLiveMatchItem(a) ? 0 : 1) - (isLiveMatchItem(b) ? 0 : 1));

  for (let idx = 0; idx < sorted.length; idx++) {
    const item = sorted[idx];
    const combinedNorm = normalizeText(
      `${item?.type || ''} ${item?.sport || ''} ${item?.league?.title || ''} ${item?.title || ''} ${item?.name || ''}`
    );
    if (EXCLUDE_KEYWORDS.some((k) => combinedNorm.includes(normalizeText(k)))) continue;

    const rawUrl = item?.url || item?.match_url || item?.link || item?.href || item?.slug || '';
    if (!rawUrl) continue;

    const fullUrl = String(rawUrl).startsWith('http')
      ? String(rawUrl)
      : `${origin}${String(rawUrl).startsWith('/') ? '' : '/'}${String(rawUrl)}`;

    if (!isMatchUrlCandidate(fullUrl, origin)) continue;

    const liveId = String(item?.liveId || item?.live_id || item?.id || item?.match_id || `api-${idx + 1}`).trim();
    const title = buildOrderedMatchTitle(item, fullUrl);
    const isLive = isLiveMatchItem(item);
    const tabName = isLive ? 'Đang Diễn Ra' : 'Sắp Diễn Ra';

    const directStreams = [
      item?.m3u8, item?.stream_url, item?.play_url, item?.hls_url,
      ...(Array.isArray(item?.streams)
        ? item.streams.flatMap((s) => (typeof s === 'string' ? [s] : [s?.url, s?.m3u8, s?.stream_url]))
        : []),
    ].filter((u) => typeof u === 'string' && isM3u8Url(u));

    const dedupKey = `${liveId}|${fullUrl}`;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      matches.push({ id: liveId, title, url: fullUrl, isLive, tabName, directM3u8: directStreams[0] || '' });
    }
  }
  return matches;
}

function buildM3uContent(entries, fallbackUserAgent) {
  const lines = ['#EXTM3U'];
  for (const item of entries) {
    const title = cleanLabel(item.title || '[Chưa rõ giờ] Trận bóng đá');
    const ua = item.headers?.['user-agent'] || fallbackUserAgent;
    const referer = item.headers?.referer;
    const origin = item.headers?.origin;

    lines.push(`#EXTINF:-1 group-title="${SOURCE_CONFIG.groupTitle}",${title}`);
    if (ua) lines.push(`#EXTVLCOPT:http-user-agent=${ua}`);
    if (referer) lines.push(`#EXTVLCOPT:http-referrer=${referer}`);
    if (origin) lines.push(`#EXTHTTP:{"origin":"${origin}"}`);
    lines.push(item.url);
  }
  return `${lines.join('\n')}\n`;
}

function isBlockedOrForbiddenDiag(diag) {
  if (!diag) return false;
  const combined = `${diag.title || ''} ${diag.bodySnippet || ''}`.toLowerCase();
  return combined.includes('403 forbidden') || combined.includes('access denied') || combined.includes('just a moment');
}

async function fetchJsonReliably(context, page, url, refererUrl) {
  if (!url) return null;
  try {
    const res = await context.request.get(url, { timeout: 12000, headers: { Referer: refererUrl } });
    if (res.ok()) {
      const json = await res.json();
      if (extractMatchListFromPayload(json).length > 0) return json;
    }
  } catch {}
  try {
    const json = await page.evaluate(async (targetApiUrl) => {
      const resp = await fetch(targetApiUrl, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    }, url);
    if (extractMatchListFromPayload(json).length > 0) return json;
  } catch {}
  return null;
}

async function collectPageDiagnostics(page) {
  return page.evaluate(() => {
    const hrefs = Array.from(document.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') || '');
    const sampleHrefs = [...new Set(hrefs.filter(Boolean))].slice(0, 8);
    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    return {
      finalUrl: location.href,
      title: document.title || '',
      anchorCount: hrefs.length,
      iframeCount: document.querySelectorAll('iframe').length,
      bodySnippet: bodyText.slice(0, 180),
      sampleHrefs,
    };
  }).catch(() => null);
}

async function extractMatchesFromDom(page, baseUrl) {
  const origin = new URL(baseUrl).origin;

  for (let s = 0; s < 3; s++) {
    await page.evaluate(() => window.scrollBy(0, 700)).catch(() => {});
    await page.waitForTimeout(400);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

  const rawItems = await page.evaluate((originUrl) => {
    const out = [];
    const seen = new Set();

    for (const a of document.querySelectorAll('a[href]')) {
      const hrefAttr = a.getAttribute('href') || '';
      if (!hrefAttr || hrefAttr.startsWith('#') || hrefAttr.startsWith('javascript:')) continue;

      let fullUrl = '';
      try {
        fullUrl = new URL(hrefAttr, originUrl).href;
      } catch {
        continue;
      }

      const card =
        a.closest('[class*="match"], [class*="fixture"], [class*="game"], [class*="live"], [class*="card"], [class*="item"], li, article, tr') ||
        a.parentElement;

      const cardText = (card ? card.innerText : a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      const linkText = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      const isLiveDom =
        /\b(live|đang đá|dang da|trực tiếp|truc tiep|hết hiệp|hiep \d|hiệp \d|\d+\s*:\s*\d+)\b/i.test(cardText) ||
        Boolean(card && card.querySelector('[class*="live"], .badge-live, .is-live'));

      out.push({ url: fullUrl, linkText, cardText, isLive: isLiveDom });
      seen.add(fullUrl);
    }

    const clickableNodes = Array.from(
      document.querySelectorAll('[data-live-id], [data-match-id], [onclick*="truc-tiep"], [onclick*="liveId"]')
    );
    for (const el of clickableNodes) {
      const dataLiveId = el.getAttribute('data-live-id') || el.getAttribute('data-match-id') || '';
      const onclickAttr = el.getAttribute('onclick') || '';
      const pathMatch = onclickAttr.match(/(\/truc-tiep\/[^\s"'()]+)/i);

      let fullUrl = '';
      if (pathMatch) {
        try { fullUrl = new URL(pathMatch[1], originUrl).href; } catch {}
      } else if (dataLiveId) {
        fullUrl = `${originUrl}/truc-tiep/match-${dataLiveId}?liveId=${encodeURIComponent(dataLiveId)}`;
      }
      if (!fullUrl || seen.has(fullUrl)) continue;
      seen.add(fullUrl);

      const cardText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const isLiveDom = /\b(live|đang đá|dang da|trực tiếp|hết hiệp|hiệp \d|\d+\s*:\s*\d+)\b/i.test(cardText);
      out.push({ url: fullUrl, linkText: '', cardText, isLive: isLiveDom });
    }

    return out;
  }, origin);

  const matches = [];
  const seenDedup = new Set();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!isMatchUrlCandidate(item.url, origin)) continue;

    const norm = normalizeText(`${item.url} ${item.linkText} ${item.cardText}`);
    if (EXCLUDE_KEYWORDS.some((k) => norm.includes(normalizeText(k)))) continue;

    const slugInfo = parseMatchSlugFromUrl(item.url);
    const isLive = Boolean(item.isLive);

    const dateMatch = item.cardText.match(/(\b(?:hôm nay|today)\b|\b\d{1,2}\/\d{1,2}\b)/i);
    const timeMatch = item.cardText.match(/\b(\d{1,2}:\d{2})\b/);
    const dtBracket = formatBracketDateTime(dateMatch ? dateMatch[1] : '', timeMatch ? timeMatch[1] : '', isLive);

    const blvMatch = item.cardText.match(/(?:BLV|Caster|Bình luận viên)[:\s-]*([A-Za-zÀ-ỹ0-9_ +.-]{1,25})/i);
    const caster = blvMatch ? cleanLabel(blvMatch[1]) : '';

    let matchName = '';
    if (slugInfo.home && slugInfo.away) {
      matchName = `${slugInfo.home} vs ${slugInfo.away}`;
    } else {
      const vsMatch = item.cardText.match(/([A-Za-zÀ-ỹ0-9 .'-]{2,35})\s+(?:vs|-)\s+([A-Za-zÀ-ỹ0-9 .'-]{2,35})/i);
      matchName = vsMatch
        ? `${cleanTeamName(vsMatch[1])} vs ${cleanTeamName(vsMatch[2])}`
        : slugInfo.away || cleanLabel(item.linkText || item.cardText.slice(0, 80) || `Trận bóng đá #${i + 1}`);
    }

    const dedupKey = slugInfo.liveId ? `liveId:${slugInfo.liveId}` : `url:${item.url}`;
    if (seenDedup.has(dedupKey)) continue;
    seenDedup.add(dedupKey);

    matches.push({
      id: slugInfo.liveId || `dom-${i + 1}`,
      title: formatStandardTitle(dtBracket, matchName, caster),
      url: item.url,
      isLive,
      tabName: isLive ? 'Đang Diễn Ra' : 'Sắp Diễn Ra',
      directM3u8: '',
    });
  }

  matches.sort((a, b) => (a.isLive === b.isLive ? 0 : a.isLive ? -1 : 1));
  return matches;
}

async function readExistingPlaylistIfAny(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const hasStream = raw.split(/\r?\n/).some((line) => {
      const trimmed = line.trim();
      return trimmed && !trimmed.startsWith('#');
    });
    return { raw, hasStream };
  } catch {
    return { raw: '', hasStream: false };
  }
}

async function main() {
  const startTime = Date.now();
  const isDeadlineReached = () => Date.now() - startTime >= SOURCE_CONFIG.maxTotalRuntimeMs;

  log('INFO', `Bắt đầu quét luồng .m3u8 cho ${SOURCE_CONFIG.targetUrl}`);

  const deviceConfig = devices['iPhone 14'] || {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  };

  const apiMap = new Map();
  const streamByMatchId = new Map();
  const iframeSet = new Set();
  const discoveredApiUrls = new Set();
  const scannedMatchesLog = [];

  let activeMatchId = null;
  let activeMatchMeta = null;
  let apiMatchPayload = null;

  const launchOptions = { headless: true };
  if (SOURCE_CONFIG.proxyServer) {
    launchOptions.proxy = {
      server: SOURCE_CONFIG.proxyServer,
      ...(SOURCE_CONFIG.proxyUsername ? { username: SOURCE_CONFIG.proxyUsername } : {}),
      ...(SOURCE_CONFIG.proxyPassword ? { password: SOURCE_CONFIG.proxyPassword } : {}),
    };
    log('INFO', `Đang sử dụng proxy: ${SOURCE_CONFIG.proxyServer}`);
  }

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ ...deviceConfig, ignoreHTTPSErrors: true });

  await context.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'font', 'media'].includes(type)) return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  });

  const recordStreamForActiveMatch = (url, headers = {}, pageUrl = '') => {
    if (!isM3u8Url(url) || !activeMatchId || !activeMatchMeta) return;
    const existing = streamByMatchId.get(activeMatchId);
    if (!existing || !isM3u8Url(existing.url)) {
      streamByMatchId.set(activeMatchId, {
        matchId: activeMatchId,
        title: activeMatchMeta.title,
        isLive: activeMatchMeta.isLive,
        tabName: activeMatchMeta.tabName,
        url,
        sourcePageUrl: pageUrl || activeMatchMeta.url,
        isFallbackWebLink: false,
        headers: {
          'user-agent': headers['user-agent'] || deviceConfig.userAgent,
          referer: headers['referer'] || pageUrl || activeMatchMeta.url || SOURCE_CONFIG.targetUrl,
          origin: headers['origin'] || new URL(SOURCE_CONFIG.targetUrl).origin,
        },
      });
      log('M3U8', `[${activeMatchMeta.title}] Bắt được luồng .m3u8: ${url}`);
    }
  };

  const attachListeners = (page) => {
    page.setDefaultTimeout(SOURCE_CONFIG.gotoTimeoutMs);

    page.on('request', (req) => {
      const url = req.url();
      const type = req.resourceType();
      const headers = req.headers();

      if (isLikelyApi(url, type)) {
        discoveredApiUrls.add(url);
        if (!apiMap.has(url)) {
          apiMap.set(url, { url, method: req.method(), resourceType: type, status: null });
        }
      }
      if ((type === 'subframe' || url.includes('embed') || url.includes('player')) && !iframeSet.has(url)) {
        iframeSet.add(url);
      }
      recordStreamForActiveMatch(url, headers, page.url());
    });

    page.on('response', async (res) => {
      const url = res.url();
      if (apiMap.has(url)) apiMap.get(url).status = res.status();
      recordStreamForActiveMatch(url, res.request().headers(), page.url());

      const contentType = String(res.headers()['content-type'] || '').toLowerCase();
      if (res.ok() && (contentType.includes('json') || contentType.includes('text') || url.includes('.json'))) {
        try {
          const text = await res.text();
          for (const mUrl of extractM3u8FromText(text)) {
            recordStreamForActiveMatch(mUrl, res.request().headers(), page.url());
          }
          if (contentType.includes('json') || url.includes('.json')) {
            const parsed = JSON.parse(text);
            if (extractMatchListFromPayload(parsed).length > 0 && !apiMatchPayload) {
              apiMatchPayload = parsed;
              log('INFO', `Bắt được danh sách trận từ API (${url}).`);
            }
          }
        } catch {}
      }
    });
  };

  context.on('page', (newPage) => attachListeners(newPage));
  const page = await context.newPage();
  attachListeners(page);

  async function interactWithPlayerAndFrames(targetPage) {
    for (const pSel of PLAYER_SELECTORS) {
      if (isDeadlineReached()) break;
      const count = await targetPage.locator(pSel).count().catch(() => 0);
      if (count > 0) {
        await targetPage.locator(pSel).first().click({ timeout: 1200, force: true }).catch(() => {});
        await targetPage.waitForTimeout(500);
        if (activeMatchId && streamByMatchId.has(activeMatchId)) break;
      }
    }

    for (const fr of targetPage.frames()) {
      const fUrl = fr.url();
      if (fUrl && fUrl !== 'about:blank' && !iframeSet.has(fUrl)) iframeSet.add(fUrl);
      if (isM3u8Url(fUrl)) recordStreamForActiveMatch(fUrl, {}, targetPage.url());
      for (const pSel of PLAYER_SELECTORS) {
        const fCount = await fr.locator(pSel).count().catch(() => 0);
        if (fCount > 0) {
          await fr.locator(pSel).first().click({ timeout: 1000, force: true }).catch(() => {});
          await targetPage.waitForTimeout(300);
        }
      }
    }

    if (activeMatchId && !streamByMatchId.has(activeMatchId)) {
      const htmlContent = await targetPage.content().catch(() => '');
      const inlineStreams = extractM3u8FromText(htmlContent);
      if (inlineStreams.length > 0) recordStreamForActiveMatch(inlineStreams[0], {}, targetPage.url());
    }
  }

  let diag = null;
  let blockedBy403 = false;

  try {
    log('INFO', 'Đang mở trang chủ...');
    await page
      .goto(SOURCE_CONFIG.targetUrl, { waitUntil: 'networkidle', timeout: SOURCE_CONFIG.gotoTimeoutMs })
      .catch(() =>
        page.goto(SOURCE_CONFIG.targetUrl, { waitUntil: 'domcontentloaded', timeout: SOURCE_CONFIG.gotoTimeoutMs })
      )
      .catch((err) => {
        log('WARN', `Trang chủ tải chậm/lỗi: ${err.message}`);
      });
    await page.waitForTimeout(3500);

    diag = await collectPageDiagnostics(page);
    if (diag) {
      log(
        'DIAG',
        `URL=${diag.finalUrl} | Title="${diag.title}" | Anchors=${diag.anchorCount} | Iframes=${diag.iframeCount} | APIs=${discoveredApiUrls.size}`
      );
      log('DIAG_SNIPPET', `Body: ${diag.bodySnippet || '(trống)'}`);
      if (diag.sampleHrefs.length > 0) {
        log('DIAG_HREFS', `Sample hrefs: ${diag.sampleHrefs.join(' , ')}`);
      }
      if (isBlockedOrForbiddenDiag(diag)) {
        blockedBy403 = true;
        log('WARN', 'Trang nguồn đang chặn truy cập (403/chặn IP datacenter GitHub Actions).');
      }
    }

    if (SOURCE_CONFIG.liveJsonUrl && !apiMatchPayload) {
      apiMatchPayload = await fetchJsonReliably(context, page, SOURCE_CONFIG.liveJsonUrl, SOURCE_CONFIG.targetUrl);
    }
    if (!apiMatchPayload && discoveredApiUrls.size > 0) {
      for (const candidateApi of discoveredApiUrls) {
        const fetched = await fetchJsonReliably(context, page, candidateApi, SOURCE_CONFIG.targetUrl);
        if (fetched) {
          apiMatchPayload = fetched;
          break;
        }
      }
    }

    let matches = apiMatchPayload ? buildMatchListFromApi(apiMatchPayload, SOURCE_CONFIG.targetUrl) : [];
    if (matches.length === 0 && !blockedBy403) {
      log('INFO', 'Quét danh sách trận trực tiếp từ DOM trang chủ...');
      matches = await extractMatchesFromDom(page, SOURCE_CONFIG.targetUrl);
    }

    matches = matches.slice(0, SOURCE_CONFIG.maxMatchesToVisit);
    log('INFO', `Tổng số trận tìm thấy sẽ kiểm tra: ${matches.length}`);

    for (const match of matches) {
      if (isDeadlineReached()) {
        log('WARN', 'Đã chạm giới hạn thời gian chạy, dừng duyệt thêm trận.');
        break;
      }
      activeMatchId = match.id;
      activeMatchMeta = match;

      if (match.directM3u8 && isM3u8Url(match.directM3u8)) {
        recordStreamForActiveMatch(match.directM3u8, {}, match.url);
      }

      log('MATCH', `[${match.tabName}] Đang mở: "${match.title}" -> ${match.url}`);
      try {
        await page.goto(match.url, { waitUntil: 'domcontentloaded', timeout: SOURCE_CONFIG.gotoTimeoutMs });
        await page.waitForTimeout(SOURCE_CONFIG.settleWaitMs);
        await interactWithPlayerAndFrames(page);
      } catch (err) {
        log('WARN', `Lỗi/timeout khi mở trận "${match.title}": ${err.message}`);
      }

      const hasRealStream = streamByMatchId.has(match.id);
      if (!hasRealStream && !SOURCE_CONFIG.onlyM3u8InPlaylist) {
        streamByMatchId.set(match.id, {
          matchId: match.id,
          title: match.title,
          isLive: match.isLive,
          tabName: match.tabName,
          url: match.url,
          sourcePageUrl: match.url,
          isFallbackWebLink: true,
          headers: {
            'user-agent': deviceConfig.userAgent,
            referer: SOURCE_CONFIG.targetUrl,
            origin: new URL(SOURCE_CONFIG.targetUrl).origin,
          },
        });
      }

      scannedMatchesLog.push({
        id: match.id,
        title: match.title,
        tabName: match.tabName,
        isLive: match.isLive,
        url: match.url,
        hasM3u8Stream: hasRealStream,
        streamUrl: hasRealStream ? streamByMatchId.get(match.id).url : null,
      });
    }

    activeMatchId = null;
    activeMatchMeta = null;
  } catch (err) {
    log('ERROR', `Lỗi trong quá trình chạy bot: ${err.message}`);
  } finally {
    await browser.close().catch(() => {});
    log('INFO', 'Đã đóng trình duyệt.');
  }

  const allEntries = Array.from(streamByMatchId.values());
  const m3u8Entries = allEntries.filter((e) => !e.isFallbackWebLink && isM3u8Url(e.url));
  const playlistEntries = SOURCE_CONFIG.onlyM3u8InPlaylist ? m3u8Entries : allEntries;
  const apiEndpoints = Array.from(apiMap.values());
  const iframes = Array.from(iframeSet);

  log('SUMMARY', `Hoàn tất: ${m3u8Entries.length} trận có .m3u8 thật / ${scannedMatchesLog.length} trận đã quét.`);

  const outputDir = path.resolve('output');
  await fs.mkdir(outputDir, { recursive: true });

  const rootPlaylistPath = path.resolve('matches.m3u');
  const existingPlaylist = await readExistingPlaylistIfAny(rootPlaylistPath);

  let m3uContent = buildM3uContent(playlistEntries, deviceConfig.userAgent);
  let preservedExistingPlaylist = false;

  if (playlistEntries.length === 0 && SOURCE_CONFIG.preserveExistingOnEmpty && existingPlaylist.hasStream) {
    m3uContent = existingPlaylist.raw.endsWith('\n') ? existingPlaylist.raw : `${existingPlaylist.raw}\n`;
    preservedExistingPlaylist = true;
    log('WARN', 'Không bắt được luồng mới (có thể do 403/chặn IP), giữ nguyên nội dung matches.m3u hiện có.');
  }

  const resultPayload = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startTime,
    targetUrl: SOURCE_CONFIG.targetUrl,
    liveJsonUrl: SOURCE_CONFIG.liveJsonUrl || null,
    proxyConfigured: Boolean(SOURCE_CONFIG.proxyServer),
    blockedBy403,
    preservedExistingPlaylist,
    onlyM3u8InPlaylist: SOURCE_CONFIG.onlyM3u8InPlaylist,
    diagnostics: diag,
    scannedCount: scannedMatchesLog.length,
    m3u8StreamCount: m3u8Entries.length,
    playlistEntryCount: playlistEntries.length,
    apiCount: apiEndpoints.length,
    iframeCount: iframes.length,
    scannedMatches: scannedMatchesLog,
    apiEndpoints,
    iframes,
    entries: playlistEntries,
  };

  await fs.writeFile(path.join(outputDir, 'result.json'), JSON.stringify(resultPayload, null, 2), 'utf8');
  await fs.writeFile(path.join(outputDir, 'matches.m3u'), m3uContent, 'utf8');
  await fs.writeFile(rootPlaylistPath, m3uContent, 'utf8');

  log('INFO', 'Đã ghi xong output/result.json, output/matches.m3u và matches.m3u.');
}

main().catch((err) => {
  log('FATAL', err.stack || err.message);
  process.exit(1);
});
