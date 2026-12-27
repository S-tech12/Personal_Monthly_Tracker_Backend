const IPO_ALERTS_BASE_URL = 'https://api.ipoalerts.in/ipos';
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_PAGE_LIMIT = 10;
const DEFAULT_MAX_PAGES = 5;
const REQUEST_TIMEOUT_MS = 12000;

const marketIpoCache = new Map(); // cacheKey ("startDate:endDate") -> { data, fetchedAt }

export const clearIpoAlertsCacheForTest = () => {
  marketIpoCache.clear();
};

const createHttpError = (statusCode, message, errorCode = 'IPO_ALERTS_ERROR') => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.data = { errorCode };
  return err;
};

/**
 * Returns YYYY-MM-DD for the given instant in Asia/Kolkata timezone.
 */
export const getIstDateString = (now = new Date()) => {
  const dt = now instanceof Date ? now : new Date(now);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(dt);
};

const addUtcDays = (isoDate, deltaDays) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
};

/**
 * Dynamic 2-week window in Asia/Kolkata:
 * - startDate: Monday of the current week (inclusive)
 * - endDate:   Sunday of the following week (inclusive)
 *
 * Example: Sunday 2026-12-27 -> startDate: 2026-12-21, endDate: 2027-01-03.
 */
export const getTwoWeekIpoRange = (now = new Date()) => {
  const todayIst = getIstDateString(now);
  const [y, m, d] = todayIst.split('-').map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
  const startDate = addUtcDays(todayIst, diffToMonday);
  const endDate = addUtcDays(startDate, 13);
  return { todayIst, startDate, endDate };
};

const toIsoDateOrNull = (val) => {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return getIstDateString(parsed);
};

const normalizeIpoType = (rawType) => {
  const t = String(rawType || '').trim().toLowerCase();
  if (t.includes('sme')) return 'SME';
  if (t.includes('main')) return 'Mainboard';
  return rawType ? String(rawType).trim() : 'Mainboard';
};

const formatPriceBand = (rawRange) => {
  if (!rawRange || typeof rawRange !== 'string') return null;
  const cleaned = rawRange.trim();
  if (!cleaned) return null;
  const nums = cleaned.replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
  if (!nums || nums.length === 0) return cleaned;
  if (nums.length >= 2) {
    return `₹${nums[0]} - ₹${nums[1]}`;
  }
  return `₹${nums[0]}`;
};

const normalizeIpoItem = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw._id || raw.slug || '').trim();
  const slug = String(raw.slug || '').trim();
  const companyName = String(raw.name || raw.companyName || '').trim();
  if (!id || !companyName) return null;

  const openingDate = toIsoDateOrNull(raw.startDate || raw.openingDate);
  const closingDate = toIsoDateOrNull(raw.endDate || raw.closingDate);
  const listingDate = toIsoDateOrNull(raw.listingDate);
  const lotNum = Number(raw.minQty ?? raw.lotSize ?? raw.shares);
  const minAmountNum = Number(raw.minAmount);

  return {
    id,
    slug: slug || id,
    symbol: raw.symbol ? String(raw.symbol).trim().toUpperCase() : '',
    companyName,
    ipoType: normalizeIpoType(raw.type),
    openingDate,
    closingDate,
    listingDate,
    priceBand: formatPriceBand(raw.priceRange || raw.priceBand),
    lotSize: Number.isFinite(lotNum) && lotNum > 0 ? Math.floor(lotNum) : null,
    minAmount: Number.isFinite(minAmountNum) && minAmountNum > 0 ? minAmountNum : null,
    issueSize: raw.issueSize ? String(raw.issueSize).trim() : null,
    status: String(raw.status || 'upcoming').trim().toLowerCase()
  };
};

const fetchPage = async ({ url, apiKey, fetchImpl }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-api-key': apiKey
      },
      signal: controller.signal
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
};

const parseErrorDetail = async (res) => {
  try {
    const body = await res.json();
    const detail = body?.detail || body?.message || body?.title || '';
    return { body, detail: String(detail).trim() };
  } catch {
    return { body: null, detail: '' };
  }
};

const isFreePlanParamError = (status, detail) =>
  status === 400 && /free plan|not supported/i.test(detail || '');

/**
 * Fetches upcoming IPOs for the current week (Monday) through next week (Sunday)
 * in Asia/Kolkata timezone from IPO Alerts API with pagination and server-side caching.
 * Automatically falls back to `status=open` when the configured API key is on the
 * IPO Alerts Free plan (which rejects `status=upcoming` with HTTP 400).
 */
export const getMarketUpcomingIpos = async ({
  now = new Date(),
  forceRefresh = false,
  fetchImpl = globalThis.fetch
} = {}) => {
  const { startDate, endDate } = getTwoWeekIpoRange(now);
  const requestedStatus = String(process.env.IPO_ALERTS_STATUS || 'upcoming').trim().toLowerCase();
  const cacheKey = `${requestedStatus}:${startDate}:${endDate}`;
  const cacheTtlMs = Math.max(60_000, Number(process.env.IPO_ALERTS_CACHE_TTL_MS) || DEFAULT_CACHE_TTL_MS);
  const cached = marketIpoCache.get(cacheKey);

  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < cacheTtlMs) {
    return {
      ...cached.data,
      cached: true,
      fetchedAt: new Date(cached.fetchedAt).toISOString()
    };
  }

  const apiKey = process.env.IPO_ALERTS_API_KEY?.trim();
  if (!apiKey) {
    if (cached) {
      return {
        ...cached.data,
        cached: true,
        stale: true,
        fetchedAt: new Date(cached.fetchedAt).toISOString()
      };
    }
    throw createHttpError(
      503,
      'IPO Alerts API is not configured on the server. Set IPO_ALERTS_API_KEY in backend environment variables.',
      'IPO_ALERTS_NOT_CONFIGURED'
    );
  }

  const limit = Math.min(Math.max(Number(process.env.IPO_ALERTS_PAGE_LIMIT) || DEFAULT_PAGE_LIMIT, 1), 50);
  const maxPages = Math.min(Math.max(Number(process.env.IPO_ALERTS_MAX_PAGES) || DEFAULT_MAX_PAGES, 1), 20);

  const byId = new Map();
  let page = 1;
  let totalPages = 1;
  let pagesFetched = 0;
  let truncatedByLimit = false;
  let rateLimited = false;
  let effectiveStatus = requestedStatus;
  let planNotice = null;
  let freePlanFallback = false;

  try {
    while (page <= totalPages && page <= maxPages) {
      const qs = freePlanFallback
        ? new URLSearchParams({ status: effectiveStatus })
        : new URLSearchParams({
            status: effectiveStatus,
            startDate,
            endDate,
            page: String(page),
            limit: String(limit)
          });
      const url = `${IPO_ALERTS_BASE_URL}?${qs.toString()}`;
      const res = await fetchPage({ url, apiKey, fetchImpl });

      if (res.status === 429) {
        const { body, detail } = await parseErrorDetail(res);
        rateLimited = true;
        if (page === 1) {
          const waitSec = body?.meta?.expiresIn ? ` Try again in ~${body.meta.expiresIn}s.` : '';
          throw createHttpError(
            429,
            `${detail || 'IPO Alerts API rate limit reached.'}${waitSec}`,
            'IPO_ALERTS_RATE_LIMIT'
          );
        }
        break;
      }

      if (res.status === 401 || res.status === 403) {
        const { detail } = await parseErrorDetail(res);
        throw createHttpError(
          502,
          detail || 'IPO Alerts API rejected the configured API key.',
          'IPO_ALERTS_AUTH_FAILED'
        );
      }

      if (!res.ok) {
        const { detail } = await parseErrorDetail(res);
        // Free plan on ipoalerts.in only supports `status=open` (no upcoming/date/pagination params)
        if (!freePlanFallback && page === 1 && isFreePlanParamError(res.status, detail)) {
          freePlanFallback = true;
          effectiveStatus = 'open';
          totalPages = 1;
          planNotice =
            'Your IPO Alerts Free plan only supports currently open IPOs (status=open). Upgrade your plan for upcoming 2-week date filtering.';
          continue;
        }
        throw createHttpError(
          502,
          detail
            ? `IPO Alerts API error (${res.status}): ${detail}`
            : `IPO Alerts API returned HTTP ${res.status}.`,
          'IPO_ALERTS_HTTP_ERROR'
        );
      }

      let body;
      try {
        body = await res.json();
      } catch {
        throw createHttpError(
          502,
          'IPO Alerts API returned an invalid JSON response.',
          'IPO_ALERTS_INVALID_JSON'
        );
      }

      const items = Array.isArray(body?.ipos) ? body.ipos : Array.isArray(body?.data) ? body.data : [];
      for (const raw of items) {
        const normalized = normalizeIpoItem(raw);
        if (!normalized) continue;
        // Filter strictly by opening date inside [startDate, endDate] for upcoming mode
        if (
          !freePlanFallback &&
          normalized.openingDate &&
          (normalized.openingDate < startDate || normalized.openingDate > endDate)
        ) {
          continue;
        }
        if (!byId.has(normalized.id)) {
          byId.set(normalized.id, normalized);
        }
      }

      pagesFetched += 1;
      if (freePlanFallback) {
        break;
      }

      const metaTotalPages = Number(body?.meta?.totalPages);
      if (Number.isFinite(metaTotalPages) && metaTotalPages >= 1) {
        totalPages = Math.floor(metaTotalPages);
      } else if (items.length < limit) {
        break;
      } else {
        totalPages = page;
      }

      if (page === maxPages && totalPages > maxPages) {
        truncatedByLimit = true;
        break;
      }
      page += 1;
    }
  } catch (err) {
    if (cached) {
      return {
        ...cached.data,
        cached: true,
        stale: true,
        fetchedAt: new Date(cached.fetchedAt).toISOString()
      };
    }
    if (err?.statusCode) throw err;
    const isTimeout = err?.name === 'AbortError';
    throw createHttpError(
      504,
      isTimeout
        ? 'IPO Alerts API request timed out. Please try again.'
        : 'Unable to reach IPO Alerts API. Please try again later.',
      isTimeout ? 'IPO_ALERTS_TIMEOUT' : 'IPO_ALERTS_NETWORK_ERROR'
    );
  }

  const ipos = Array.from(byId.values()).sort((a, b) => {
    const d1 = a.openingDate || '9999-12-31';
    const d2 = b.openingDate || '9999-12-31';
    if (d1 !== d2) return d1.localeCompare(d2);
    return a.companyName.localeCompare(b.companyName);
  });

  const data = {
    startDate,
    endDate,
    effectiveStatus,
    planNotice,
    totalCount: ipos.length,
    pagesFetched,
    totalPages: Math.min(totalPages, maxPages),
    truncatedByLimit,
    rateLimited,
    ipos
  };

  const fetchedAt = Date.now();
  marketIpoCache.set(cacheKey, { data, fetchedAt });

  return {
    ...data,
    cached: false,
    fetchedAt: new Date(fetchedAt).toISOString()
  };
};
