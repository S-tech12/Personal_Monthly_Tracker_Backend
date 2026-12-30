const TEJHQ_BASE_URL = 'https://api.tejhq.dev/v1/ohlcv';
const RESTRICTED_START_MINUTES = 10 * 60; // 10:00 AM IST (inclusive)
const RESTRICTED_END_MINUTES = 15 * 60 + 30; // 3:30 PM IST (exclusive)

/**
 * Returns current date/time parts in Asia/Kolkata and whether
 * the "Update Today's Data" window is restricted (10:00 AM – 3:30 PM IST).
 */
export const getIstMarketWindowInfo = (now = new Date()) => {
  const dt = now instanceof Date ? now : new Date(now);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(dt);

  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const weekday = get('weekday');
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  const minute = Number(get('minute'));

  const minutesOfDay = hour * 60 + minute;
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const isRestrictedWindow =
    minutesOfDay >= RESTRICTED_START_MINUTES && minutesOfDay < RESTRICTED_END_MINUTES;

  return {
    dateStr: `${year}-${month}-${day}`,
    weekday,
    hour,
    minute,
    minutesOfDay,
    isWeekend,
    isRestrictedWindow,
    timeLabel: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} IST`
  };
};

export const MARKET_HOURS_RESTRICTED_MESSAGE =
  "Update Today's Data is disabled between 10:00 AM IST and 3:30 PM IST. Please try again after 3:30 PM IST.";

export const DATA_NOT_AVAILABLE_MESSAGE =
  "Today's closing prices are not yet available. Please try again later.";

const isValidTradingSymbol = (symbol) =>
  typeof symbol === 'string' && /^[A-Z0-9][A-Z0-9._&-]{0,24}$/.test(symbol);

/**
 * Fetches closing price for an exact (exchange, symbol) on a specific YYYY-MM-DD date
 * from TejHQ OHLCV endpoint. Never falls back to a previous trading day.
 */
export const fetchTejhqClosingPrice = async ({
  exchange,
  symbol,
  date,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000
}) => {
  const cleanExchange = String(exchange || '').trim().toLowerCase();
  const cleanSymbol = String(symbol || '').trim().toUpperCase();

  if (cleanExchange !== 'nse' && cleanExchange !== 'bse') {
    return {
      ok: false,
      code: 'INVALID_EXCHANGE',
      reason: `Unsupported exchange "${exchange || ''}". Use NSE or BSE.`
    };
  }

  if (!isValidTradingSymbol(cleanSymbol)) {
    return {
      ok: false,
      code: 'INVALID_SYMBOL',
      reason: `Invalid trading symbol "${symbol || ''}".`
    };
  }

  const url = `${TEJHQ_BASE_URL}/${encodeURIComponent(cleanExchange)}/${encodeURIComponent(cleanSymbol)}?from=${encodeURIComponent(date)}&to=${encodeURIComponent(date)}`;

  const headers = { Accept: 'application/json' };
  const apiKey = process.env.TEJHQ_API_KEY?.trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      reason: isTimeout
        ? `Market API timed out for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
        : `Failed to reach market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return {
      ok: false,
      code: 'SYMBOL_NOT_FOUND',
      reason: `Symbol ${cleanSymbol} was not found on ${cleanExchange.toUpperCase()}.`
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      code: 'API_ERROR',
      reason: `Market API returned HTTP ${response.status} for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      reason: `Invalid JSON received from market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  if (rows.length === 0) {
    return {
      ok: false,
      code: 'NO_DATA_FOR_DATE',
      reason: DATA_NOT_AVAILABLE_MESSAGE
    };
  }

  // Strictly match today's date; never silently use a previous trading day's close.
  const exactRow = rows.find((r) => String(r?.date || '').slice(0, 10) === date);
  if (!exactRow) {
    return {
      ok: false,
      code: 'NO_DATA_FOR_DATE',
      reason: DATA_NOT_AVAILABLE_MESSAGE
    };
  }

  const closeVal = Number(exactRow.close);
  if (
    exactRow.close === null ||
    exactRow.close === undefined ||
    !Number.isFinite(closeVal) ||
    closeVal <= 0
  ) {
    return {
      ok: false,
      code: 'INVALID_PRICE',
      reason: `Received invalid closing price for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  return {
    ok: true,
    exchange: cleanExchange,
    symbol: cleanSymbol,
    date,
    close: Math.round(closeVal * 100) / 100
  };
};

export const shiftIsoDateDays = (isoDate, deltaDays) => {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
};

/**
 * Fetches the latest available closing price strictly BEFORE `beforeDate`
 * (looks back up to `lookbackDays` so weekends/holidays resolve cleanly).
 */
export const fetchTejhqLatestPreviousClosingPrice = async ({
  exchange,
  symbol,
  beforeDate,
  lookbackDays = 7,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000
}) => {
  const cleanExchange = String(exchange || '').trim().toLowerCase();
  const cleanSymbol = String(symbol || '').trim().toUpperCase();

  if (cleanExchange !== 'nse' && cleanExchange !== 'bse') {
    return {
      ok: false,
      code: 'INVALID_EXCHANGE',
      reason: `Unsupported exchange "${exchange || ''}". Use NSE or BSE.`
    };
  }

  if (!isValidTradingSymbol(cleanSymbol)) {
    return {
      ok: false,
      code: 'INVALID_SYMBOL',
      reason: `Invalid trading symbol "${symbol || ''}".`
    };
  }

  const toDate = shiftIsoDateDays(beforeDate, -1);
  const fromDate = shiftIsoDateDays(beforeDate, -Math.max(1, lookbackDays));
  const url = `${TEJHQ_BASE_URL}/${encodeURIComponent(cleanExchange)}/${encodeURIComponent(cleanSymbol)}?from=${encodeURIComponent(fromDate)}&to=${encodeURIComponent(toDate)}`;

  const headers = { Accept: 'application/json' };
  const apiKey = process.env.TEJHQ_API_KEY?.trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      reason: isTimeout
        ? `Market API timed out for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
        : `Failed to reach market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return {
      ok: false,
      code: 'SYMBOL_NOT_FOUND',
      reason: `Symbol ${cleanSymbol} was not found on ${cleanExchange.toUpperCase()}.`
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      code: 'API_ERROR',
      reason: `Market API returned HTTP ${response.status} for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      reason: `Invalid JSON received from market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const validRows = rows
    .map((r) => ({
      date: String(r?.date || '').slice(0, 10),
      close: Number(r?.close),
      rawClose: r?.close
    }))
    .filter(
      (r) =>
        /^\d{4}-\d{2}-\d{2}$/.test(r.date) &&
        r.date < beforeDate &&
        r.rawClose !== null &&
        r.rawClose !== undefined &&
        Number.isFinite(r.close) &&
        r.close > 0
    )
    .sort((a, b) => b.date.localeCompare(a.date));

  if (validRows.length === 0) {
    return {
      ok: false,
      code: 'NO_DATA_FOR_DATE',
      reason: `No closing price found between ${fromDate} and ${toDate}.`
    };
  }

  return {
    ok: true,
    exchange: cleanExchange,
    symbol: cleanSymbol,
    date: validRows[0].date,
    close: Math.round(validRows[0].close * 100) / 100
  };
};

/**
 * Fetches all valid daily closing prices for (exchange, symbol) in [fromDate, toDate] inclusive.
 * Never throws on empty data or network issues; returns { ok, rows, code, reason }.
 */
export const fetchTejhqClosingPriceRange = async ({
  exchange,
  symbol,
  fromDate,
  toDate,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000
}) => {
  const cleanExchange = String(exchange || '').trim().toLowerCase();
  const cleanSymbol = String(symbol || '').trim().toUpperCase();

  if (cleanExchange !== 'nse' && cleanExchange !== 'bse') {
    return {
      ok: false,
      rows: [],
      code: 'INVALID_EXCHANGE',
      reason: `Unsupported exchange "${exchange || ''}". Use NSE or BSE.`
    };
  }

  if (!isValidTradingSymbol(cleanSymbol)) {
    return {
      ok: false,
      rows: [],
      code: 'INVALID_SYMBOL',
      reason: `Invalid trading symbol "${symbol || ''}".`
    };
  }

  if (!fromDate || !toDate || fromDate > toDate) {
    return {
      ok: true,
      rows: [],
      code: 'EMPTY_RANGE',
      reason: 'Date range is empty (from date is after to date).'
    };
  }

  const url = `${TEJHQ_BASE_URL}/${encodeURIComponent(cleanExchange)}/${encodeURIComponent(cleanSymbol)}?from=${encodeURIComponent(fromDate)}&to=${encodeURIComponent(toDate)}`;
  const headers = { Accept: 'application/json' };
  const apiKey = process.env.TEJHQ_API_KEY?.trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      rows: [],
      code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      reason: isTimeout
        ? `Market API timed out for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
        : `Failed to reach market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return {
      ok: false,
      rows: [],
      code: 'SYMBOL_NOT_FOUND',
      reason: `Symbol ${cleanSymbol} was not found on ${cleanExchange.toUpperCase()}.`
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      rows: [],
      code: 'API_ERROR',
      reason: `Market API returned HTTP ${response.status} for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      rows: [],
      code: 'INVALID_RESPONSE',
      reason: `Invalid JSON received from market API for ${cleanExchange.toUpperCase()}:${cleanSymbol}.`
    };
  }

  const rawRows = Array.isArray(payload?.data) ? payload.data : [];
  const rows = rawRows
    .map((r) => ({
      date: String(r?.date || '').slice(0, 10),
      close: Number(r?.close),
      rawClose: r?.close
    }))
    .filter(
      (r) =>
        /^\d{4}-\d{2}-\d{2}$/.test(r.date) &&
        r.date >= fromDate &&
        r.date <= toDate &&
        r.rawClose !== null &&
        r.rawClose !== undefined &&
        Number.isFinite(r.close) &&
        r.close > 0
    )
    .map((r) => ({
      date: r.date,
      close: Math.round(r.close * 100) / 100
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    ok: true,
    exchange: cleanExchange,
    symbol: cleanSymbol,
    fromDate,
    toDate,
    rows
  };
};
