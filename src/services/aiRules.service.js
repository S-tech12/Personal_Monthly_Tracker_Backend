import dayjs from 'dayjs';
import UpcomingIpo from '../models/UpcomingIpo.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import DailyReturn from '../models/DailyReturn.model.js';
import CompanyAlias from '../models/CompanyAlias.model.js';
import { getAiConfig } from '../config/aiConfig.js';
import { toIstDateString, upsertStockPriceHistory } from './stockAccount.service.js';

const MONTHS = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

export const parseIndianNumber = (raw) => {
  if (raw === null || raw === undefined || raw === '') {
    return { value: null, hasScaleSuffix: false };
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? { value: raw, hasScaleSuffix: false }
      : { value: null, hasScaleSuffix: false };
  }

  let s = String(raw).trim();
  if (!s) return { value: null, hasScaleSuffix: false };

  // Replace Unicode minus (−) with ASCII hyphen-minus
  s = s.replace(/\u2212/g, '-');

  // Detect "(1,234.50)" accounting negative format (ignoring trailing "(1.2%)" pct)
  let isBracketNegative = false;
  if (/^\([^)]*\)$/.test(s) && !/%/.test(s)) {
    isBracketNegative = true;
    s = s.slice(1, -1).trim();
  }

  // Strip trailing "(1.2%)" or "+1.2%" percentage annotations
  s = s.replace(/\([^)]*%[^)]*\)/g, '').trim();

  // Detect L / Cr suffix
  let multiplier = 1;
  let hasScaleSuffix = false;
  if (/\bcr\b\.?$/i.test(s) || /cr$/i.test(s)) {
    multiplier = 10_000_000;
    hasScaleSuffix = true;
    s = s.replace(/\s*cr\.?$/i, '').trim();
  } else if (/\blakh[s]?\b\.?$/i.test(s) || /\bl\b\.?$/i.test(s) || /[\d.]\s*l$/i.test(s)) {
    multiplier = 100_000;
    hasScaleSuffix = true;
    s = s.replace(/\s*(?:lakh[s]?|l)\.?$/i, '').trim();
  }

  // Strip currency symbols, spaces, and commas
  s = s.replace(/[₹,\s]/g, '').replace(/^(?:rs\.?|inr)/i, '');

  const num = Number(s);
  if (!Number.isFinite(num)) {
    return { value: null, hasScaleSuffix };
  }
  const finalVal = (isBracketNegative ? -Math.abs(num) : num) * multiplier;
  return { value: Math.round(finalVal * 100) / 100, hasScaleSuffix };
};

export const parseFlexibleDate = (raw, todayIst = toIstDateString(new Date())) => {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Strip weekday prefix e.g. "Mon, 21 Dec" -> "21 Dec"
  s = s.replace(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s*/i, '').trim();

  // DD/MM/YYYY or DD/MM/YY or DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]) - 1;
    let year = dmy[3] ? Number(dmy[3]) : null;
    if (year !== null && year < 100) year += 2000;
    if (year === null) {
      const today = dayjs(todayIst);
      const candidate = dayjs(new Date(Date.UTC(today.year(), month, day)));
      year = candidate.isBefore(today.subtract(30, 'day')) ? today.year() + 1 : today.year();
    }
    const dt = new Date(Date.UTC(year, month, day));
    if (dt.getUTCMonth() !== month || dt.getUTCDate() !== day) return null;
    return dt.toISOString().slice(0, 10);
  }

  // "21 Dec 2026" or "21 Dec"
  const dMonY = s.match(/^(\d{1,2})\s+([a-zA-Z]+)(?:\s*,?\s*(\d{2,4}))?$/);
  if (dMonY && MONTHS[dMonY[2].toLowerCase()] !== undefined) {
    const day = Number(dMonY[1]);
    const month = MONTHS[dMonY[2].toLowerCase()];
    let year = dMonY[3] ? Number(dMonY[3]) : null;
    if (year !== null && year < 100) year += 2000;
    if (year === null) {
      const today = dayjs(todayIst);
      const candidate = dayjs(new Date(Date.UTC(today.year(), month, day)));
      year = candidate.isBefore(today.subtract(30, 'day')) ? today.year() + 1 : today.year();
    }
    const dt = new Date(Date.UTC(year, month, day));
    if (dt.getUTCMonth() !== month || dt.getUTCDate() !== day) return null;
    return dt.toISOString().slice(0, 10);
  }

  // "Dec 21, 2026" or "Dec 21"
  const monDY = s.match(/^([a-zA-Z]+)\s+(\d{1,2})(?:\s*,?\s*(\d{2,4}))?$/);
  if (monDY && MONTHS[monDY[1].toLowerCase()] !== undefined) {
    const month = MONTHS[monDY[1].toLowerCase()];
    const day = Number(monDY[2]);
    let year = monDY[3] ? Number(monDY[3]) : null;
    if (year !== null && year < 100) year += 2000;
    if (year === null) {
      const today = dayjs(todayIst);
      const candidate = dayjs(new Date(Date.UTC(today.year(), month, day)));
      year = candidate.isBefore(today.subtract(30, 'day')) ? today.year() + 1 : today.year();
    }
    const dt = new Date(Date.UTC(year, month, day));
    if (dt.getUTCMonth() !== month || dt.getUTCDate() !== day) return null;
    return dt.toISOString().slice(0, 10);
  }

  return null;
};

export const applyUpcomingIpoRules = async (userId, extractedIpos = [], todayIst = toIstDateString(new Date())) => {
  const existingIpos = await UpcomingIpo.find({ userId }).select('companyName openingDate').lean();
  const existingSet = new Set(
    existingIpos.map((i) => `${(i.companyName || '').trim().toLowerCase()}::${i.openingDate}`)
  );

  return extractedIpos.map((raw, idx) => {
    const companyName = (raw.companyName || '').trim();
    const low = parseIndianNumber(raw.priceBandLow).value;
    const high = parseIndianNumber(raw.priceBandHigh).value;
    const lotSizeShares = parseIndianNumber(raw.lotSizeShares).value;
    const openDate = parseFlexibleDate(raw.openDate, todayIst);
    const closeDate = parseFlexibleDate(raw.closeDate, todayIst);
    const allotmentDate = parseFlexibleDate(raw.allotmentDate, todayIst);
    const listingDate = parseFlexibleDate(raw.listingDate, todayIst);

    const reasons = [];
    let status = 'Ready';

    if (!companyName || !high || !lotSizeShares || !openDate || !closeDate) {
      status = 'Missing';
      if (!companyName) reasons.push('Company name missing');
      if (!high) reasons.push('Upper price band missing');
      if (!lotSizeShares) reasons.push('Lot size missing');
      if (!openDate) reasons.push('Open date missing');
      if (!closeDate) reasons.push('Close date missing');
    }

    if (status !== 'Missing') {
      if (low && high && low > high) {
        status = 'Check';
        reasons.push('Lower price > upper price');
      }
      if (openDate > closeDate) {
        status = 'Check';
        reasons.push('Open date is after close date');
      }
      if (allotmentDate && closeDate > allotmentDate) {
        status = 'Check';
        reasons.push('Close date is after allotment date');
      }
      if (listingDate && allotmentDate && allotmentDate > listingDate) {
        status = 'Check';
        reasons.push('Allotment date is after listing date');
      }
      if (closeDate < todayIst) {
        status = 'Check';
        reasons.push('Close date is in the past');
      }
    }

    const isDuplicate =
      companyName && openDate
        ? existingSet.has(`${companyName.toLowerCase()}::${openDate}`)
        : false;
    if (isDuplicate) {
      status = 'Check';
      reasons.push('Already added');
    }

    const notesParts = [];
    if (low && high && low !== high) notesParts.push(`Price band: ₹${low} - ₹${high}`);
    if (raw.notes) notesParts.push(String(raw.notes).trim());

    return {
      rowId: `ipo-${idx}`,
      companyName,
      priceBandLow: low,
      priceBandHigh: high,
      priceBand: high ? String(high) : '',
      lotSizeShares: lotSizeShares ? Math.round(lotSizeShares) : null,
      openDate: openDate || '',
      closeDate: closeDate || '',
      allotmentDate: allotmentDate || '',
      listingDate: listingDate || '',
      exchange: raw.exchange || null,
      notes: notesParts.join(' | '),
      isDuplicate,
      status,
      flagReason: reasons.join('; ')
    };
  });
};

const normalizeCompanyToken = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/\b(ltd|limited|ipo|india|industries|pvt|private|corp|inc)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

const fuzzyMatchCompany = (readName, ticker, candidates = [], aliasMap = new Map()) => {
  const normRead = String(readName || '').trim().toLowerCase();
  const normTicker = String(ticker || '').trim().toLowerCase();

  if (aliasMap.has(normRead)) {
    const target = aliasMap.get(normRead);
    const found = candidates.find((c) => c.toLowerCase() === target.toLowerCase());
    if (found) return { matched: found, method: 'alias', fuzzy: false };
  }

  for (const c of candidates) {
    if (normTicker && c.toLowerCase() === normTicker) {
      return { matched: c, method: 'ticker', fuzzy: false };
    }
    if (c.toLowerCase() === normRead) {
      return { matched: c, method: 'exact', fuzzy: false };
    }
  }

  const tokenRead = normalizeCompanyToken(readName);
  if (tokenRead.length >= 3) {
    for (const c of candidates) {
      const tokenCand = normalizeCompanyToken(c);
      if (tokenCand === tokenRead || (tokenCand.length >= 3 && (tokenCand.includes(tokenRead) || tokenRead.includes(tokenCand)))) {
        return { matched: c, method: 'fuzzy', fuzzy: true };
      }
    }
  }

  return { matched: null, method: 'none', fuzzy: false };
};

export const isTradingHoursIst = (now = new Date()) => {
  const { marketCloseTime } = getAiConfig();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const hh = parts.find((p) => p.type === 'hour')?.value || '00';
  const mm = parts.find((p) => p.type === 'minute')?.value || '00';
  return `${hh}:${mm}` < marketCloseTime;
};

export const applyDailyReturnsRules = async (
  userId,
  extractedPerImage = [],
  { accountIds = [], dates = [] } = {}
) => {
  const todayIst = toIstDateString(new Date());
  const [accounts, holdings, prices, aliases, existingDailyReturns] = await Promise.all([
    IpoAccount.find({ userId }).lean(),
    StockHolding.find({ userId, status: 'holding', quantity: { $gt: 0 } }).lean(),
    StockPriceHistory.find({ user: userId }).sort({ date: -1 }).lean(),
    CompanyAlias.find({ userId }).lean(),
    DailyReturn.find({ user: userId }).lean()
  ]);

  const aliasMap = new Map(aliases.map((a) => [a.aliasNormalized, a.targetCompany]));
  const latestPriceMap = new Map();
  for (const p of prices) {
    if (!latestPriceMap.has(p.normalizedCompany)) {
      latestPriceMap.set(p.normalizedCompany, p.price);
    }
  }

  const summaryRows = [];
  const companyRows = [];

  extractedPerImage.forEach((item, idx) => {
    const ext = item.extraction || {};
    const broker = (ext.brokerName || '').trim();

    // Match account by explicit ID or broker suggestion
    let accountId = accountIds[idx] || '';
    if (!accountId && broker) {
      const bLower = broker.toLowerCase();
      const suggested = accounts.find(
        (a) =>
          a.brokerName.toLowerCase().includes(bLower) ||
          bLower.includes(a.brokerName.toLowerCase()) ||
          a.nickname.toLowerCase().includes(bLower)
      );
      if (suggested) accountId = String(suggested._id);
    }
    const accountObj = accounts.find((a) => String(a._id) === String(accountId)) || null;

    const dateStr =
      (dates[idx] && /^\d{4}-\d{2}-\d{2}$/.test(dates[idx]) ? dates[idx] : null) ||
      parseFlexibleDate(ext.asOfDate, todayIst) ||
      todayIst;

    const s = ext.summary || {};
    const invP = parseIndianNumber(s.investedValue);
    const curP = parseIndianNumber(s.currentValue);
    const retP = parseIndianNumber(s.totalReturns);
    const dayP = parseIndianNumber(s.oneDayReturns);

    let totalReturns = retP.value;
    let totalReturnsCalculated = false;
    if (totalReturns === null && invP.value !== null && curP.value !== null) {
      totalReturns = Math.round((curP.value - invP.value) * 100) / 100;
      totalReturnsCalculated = true;
    }

    const reasons = [];
    let status = 'Ready';
    if (!accountObj || invP.value === null || totalReturns === null || dayP.value === null) {
      status = 'Missing';
      if (!accountObj) reasons.push('Select account');
      if (invP.value === null) reasons.push('Total invested missing');
      if (totalReturns === null) reasons.push('Total returns missing');
      if (dayP.value === null) reasons.push('1D returns missing');
    } else {
      if (invP.value < 0) {
        status = 'Check';
        reasons.push('Negative invested value');
      }
      if (invP.hasScaleSuffix || curP.hasScaleSuffix || retP.hasScaleSuffix || dayP.hasScaleSuffix) {
        status = 'Check';
        reasons.push('L/Cr suffix scaled');
      }
      if (curP.value !== null) {
        const diff = Math.abs(invP.value + totalReturns - curP.value);
        const tol = Math.max(5, Math.abs(curP.value) * 0.005);
        if (diff > tol) {
          status = 'Check';
          reasons.push('Invested + Total Returns != Current Value');
        }
        if (Math.abs(curP.value) > 0 && Math.abs(dayP.value) > Math.abs(curP.value) * 0.1) {
          status = 'Check';
          reasons.push('1D Returns > 10% of Current Value');
        }
      }
    }

    const existingEntry = accountObj
      ? existingDailyReturns.find(
          (d) => String(d.account) === String(accountObj._id) && d.date === dateStr
        ) || null
      : null;

    // Companies held in this account
    const accHoldings = accountObj
      ? holdings.filter((h) => String(h.accountId) === String(accountObj._id))
      : [];
    const candidateNames = Array.from(new Set(accHoldings.map((h) => h.stockName)));

    let sumCompaniesInvested = 0;
    for (const c of ext.companies || []) {
      const cname = (c.companyName || '').trim();
      if (!cname) continue;
      const qtyP = parseIndianNumber(c.quantity);
      const ltpP = parseIndianNumber(c.lastPrice);
      const cInvP = parseIndianNumber(c.investedValue);
      if (cInvP.value !== null) sumCompaniesInvested += cInvP.value;

      const match = fuzzyMatchCompany(cname, c.ticker, candidateNames, aliasMap);
      const cReasons = [];
      let cStatus = 'Ready';
      if (!match.matched) {
        cStatus = 'Missing';
        cReasons.push('Not found in account holdings');
      } else if (match.fuzzy) {
        cStatus = 'Check';
        cReasons.push('Fuzzy matched');
      }

      if (ltpP.value !== null && match.matched) {
        const lastSaved = latestPriceMap.get(match.matched.toLowerCase());
        if (lastSaved && lastSaved > 0 && Math.abs(ltpP.value - lastSaved) / lastSaved > 0.2) {
          cStatus = 'Check';
          cReasons.push(`Price differs >20% from last saved (₹${lastSaved})`);
        }
      }
      if (ltpP.value === null) {
        cStatus = 'Missing';
        cReasons.push('Price missing');
      }

      companyRows.push({
        rowId: `comp-${idx}-${companyRows.length}`,
        imageIndex: idx,
        accountId: accountObj ? String(accountObj._id) : '',
        date: dateStr,
        readName: cname,
        ticker: c.ticker || '',
        matchedCompany: match.matched,
        availableCompanies: candidateNames,
        quantity: qtyP.value,
        price: ltpP.value,
        status: cStatus,
        flagReason: cReasons.join('; '),
        ticked: cStatus === 'Ready' || (cStatus === 'Check' && Boolean(match.matched) && ltpP.value !== null)
      });
    }

    const companySumNote =
      (ext.companies || []).length > 0 && invP.value !== null
        ? `Sum of extracted company invested: ₹${Math.round(sumCompaniesInvested).toLocaleString('en-IN')} vs summary ₹${Math.round(invP.value).toLocaleString('en-IN')}`
        : '';

    summaryRows.push({
      rowId: `sum-${idx}`,
      imageIndex: idx,
      detectedBroker: broker,
      accountId: accountObj ? String(accountObj._id) : '',
      accountName: accountObj ? accountObj.nickname : '',
      date: dateStr,
      totalInvested: invP.value,
      totalReturns,
      totalReturnsCalculated,
      oneDayReturns: dayP.value,
      currentValue: curP.value,
      status,
      flagReason: reasons.join('; '),
      companySumNote,
      existingEntry: existingEntry
        ? {
            totalInvested: existingEntry.totalInvested,
            totalReturns: existingEntry.totalReturns,
            oneDayReturns: existingEntry.oneDayReturns
          }
        : null,
      willReplace: Boolean(existingEntry)
    });
  });

  return {
    summaryRows,
    companyRows,
    marketHoursWarning: isTradingHoursIst() ? 'These may not be closing prices' : null
  };
};

export const applyStockPricesRules = async (
  userId,
  accountId,
  extracted = {},
  requestedDate = null
) => {
  const todayIst = toIstDateString(new Date());
  const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
  if (!account) {
    const err = new Error('Account not found');
    err.statusCode = 404;
    throw err;
  }

  const [holdings, prices, aliases] = await Promise.all([
    StockHolding.find({ userId, accountId: account._id, status: 'holding', quantity: { $gt: 0 } }).lean(),
    StockPriceHistory.find({ user: userId }).sort({ date: -1 }).lean(),
    CompanyAlias.find({ userId }).lean()
  ]);

  const aliasMap = new Map(aliases.map((a) => [a.aliasNormalized, a.targetCompany]));
  const latestPriceMap = new Map();
  for (const p of prices) {
    if (!latestPriceMap.has(p.normalizedCompany)) {
      latestPriceMap.set(p.normalizedCompany, p.price);
    }
  }

  const candidateNames = Array.from(new Set(holdings.map((h) => h.stockName)));
  const dateStr =
    (requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : null) ||
    parseFlexibleDate(extracted?.asOfDate, todayIst) ||
    todayIst;

  const rows = [];
  for (let i = 0; i < (extracted?.companies || []).length; i += 1) {
    const c = extracted.companies[i];
    const readName = (c.companyName || '').trim();
    if (!readName) continue;

    const ltpP = parseIndianNumber(c.lastPrice);
    const match = fuzzyMatchCompany(readName, c.ticker, candidateNames, aliasMap);
    const lastSaved = match.matched ? latestPriceMap.get(match.matched.toLowerCase()) ?? null : null;

    const reasons = [];
    let status = 'Ready';

    if (!match.matched) {
      status = 'Missing';
      reasons.push('Not found in this account');
    } else if (match.fuzzy) {
      status = 'Check';
      reasons.push('Fuzzy matched — please verify');
    }

    if (ltpP.value === null || ltpP.value < 0) {
      status = 'Missing';
      reasons.push('Share price missing');
    } else {
      if (ltpP.hasScaleSuffix) {
        status = 'Check';
        reasons.push('L/Cr suffix scaled');
      }
      if (lastSaved !== null && lastSaved > 0 && Math.abs(ltpP.value - lastSaved) / lastSaved > 0.2) {
        status = 'Check';
        reasons.push(`Differs >20% from last saved (₹${lastSaved})`);
      }
    }

    rows.push({
      rowId: `sp-${i}-${rows.length}`,
      readName,
      ticker: c.ticker || '',
      matchedCompany: match.matched,
      price: ltpP.value,
      lastSavedPrice: lastSaved,
      date: dateStr,
      status,
      flagReason: reasons.join('; '),
      ticked: Boolean(match.matched && ltpP.value !== null && ltpP.value >= 0 && status !== 'Missing')
    });
  }

  return {
    accountId: String(account._id),
    accountName: account.nickname,
    date: dateStr,
    availableCompanies: candidateNames,
    rows,
    marketHoursWarning: isTradingHoursIst() ? 'These may not be closing prices' : null
  };
};

export const saveBulkStockPrices = async (
  userId,
  { accountId, prices = [], learnedAliases = [] } = {}
) => {
  const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
  if (!account) {
    const err = new Error('Account not found');
    err.statusCode = 404;
    throw err;
  }

  if (!Array.isArray(prices) || prices.length === 0) {
    const err = new Error('Select at least one company price to save');
    err.statusCode = 400;
    throw err;
  }

  const todayIst = toIstDateString(new Date());
  const validated = [];
  for (const item of prices) {
    const compName = String(item?.company || '').trim();
    if (!compName) continue;
    const escaped = compName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const holding = await StockHolding.findOne({
      userId,
      accountId: account._id,
      status: 'holding',
      quantity: { $gt: 0 },
      stockName: { $regex: new RegExp(`^${escaped}$`, 'i') }
    }).lean();
    if (!holding) {
      const err = new Error(`Company "${compName}" is not held in ${account.nickname}`);
      err.statusCode = 400;
      throw err;
    }
    const price = Number(item.price);
    if (!Number.isFinite(price) || price < 0) {
      const err = new Error(`Invalid share price for ${holding.stockName}`);
      err.statusCode = 400;
      throw err;
    }
    const dateStr = item?.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : todayIst;
    validated.push({ company: holding.stockName, date: dateStr, price });
  }

  if (validated.length === 0) {
    const err = new Error('No valid company prices to save');
    err.statusCode = 400;
    throw err;
  }

  for (const vp of validated) {
    await upsertStockPriceHistory(userId, vp.company, vp.date, vp.price);
  }

  if (Array.isArray(learnedAliases)) {
    for (const al of learnedAliases) {
      if (!al?.readName || !al?.targetCompany) continue;
      const norm = String(al.readName).trim().toLowerCase();
      if (!norm || norm === String(al.targetCompany).trim().toLowerCase()) continue;
      await CompanyAlias.findOneAndUpdate(
        { userId, aliasNormalized: norm },
        { $set: { targetCompany: String(al.targetCompany).trim() } },
        { upsert: true }
      );
    }
  }

  return { savedCount: validated.length };
};
