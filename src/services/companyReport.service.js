import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import CompanyAlias from '../models/CompanyAlias.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import User from '../models/User.model.js';
import { transporter } from '../config/mailer.js';
import { toIstDateString } from './stockAccount.service.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const toPaise = (rupees) => Math.round((Number(rupees) || 0) * 100);
const fromPaise = (paise) => Math.round(paise) / 100;

const FONT_CANDIDATES = [
  { regular: 'C:\\Windows\\Fonts\\segoeui.ttf', bold: 'C:\\Windows\\Fonts\\segoeuib.ttf' },
  { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' },
  { regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' },
  { regular: '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', bold: '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf' }
];

const resolveFonts = () => {
  for (const pair of FONT_CANDIDATES) {
    if (fs.existsSync(pair.regular) && fs.existsSync(pair.bold)) return pair;
  }
  return null;
};

const formatINR = (val, signed = false, sym = '₹') => {
  const num = Number(val) || 0;
  const abs = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  if (num < 0) return `-${sym}${abs}`;
  if (signed && num > 0) return `+${sym}${abs}`;
  return `${sym}${abs}`;
};

const addDaysIso = (isoDate, deltaDays) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
};

const diffDaysInclusive = (fromIso, toIso) => {
  const [y1, m1, d1] = fromIso.split('-').map(Number);
  const [y2, m2, d2] = toIso.split('-').map(Number);
  return Math.floor((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000) + 1;
};

const parseIdList = (raw) => {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  return [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
};

const validateDateRange = (rawFrom, rawTo, fallbackFrom, fallbackTo) => {
  const from = (rawFrom || fallbackFrom).trim();
  const to = (rawTo || fallbackTo).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw createHttpError(400, 'From and To dates must be in YYYY-MM-DD format');
  }
  if (from > to) {
    throw createHttpError(400, 'From date cannot be after To date');
  }
  if (diffDaysInclusive(from, to) > 1827) {
    throw createHttpError(400, 'Date range cannot exceed 5 years');
  }
  return { from, to };
};

const toCoreCompanyName = (name) =>
  String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\b(private|pvt|limited|ltd|india|incorporated|inc|corporation|corp|co)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Resolves all StockPriceHistory rows belonging to a holding company:
 * 1. Exact normalizedCompany match (highest priority on any date)
 * 2. User-learned CompanyAlias entries targeting this company
 * 3. Safe core-name match (e.g. "Jio Platforms Limited" -> "Jio Platforms India")
 */
const resolvePricesForCompany = (normCompany, allPrices = [], aliasMap = new Map()) => {
  const targetCore = toCoreCompanyName(normCompany);
  const exactByDate = new Map();
  const fallbackByDate = new Map();

  for (const p of allPrices) {
    const pNorm = String(p.normalizedCompany || p.company || '').trim().toLowerCase();
    if (!pNorm) continue;

    if (pNorm === normCompany) {
      exactByDate.set(p.date, p);
      continue;
    }

    const aliasTarget = aliasMap.get(pNorm);
    const matchesAlias = aliasTarget && aliasTarget.toLowerCase() === normCompany;
    const pCore = toCoreCompanyName(pNorm);
    const matchesCore = targetCore.length >= 4 && pCore === targetCore;

    if (matchesAlias || matchesCore) {
      // Alias wins over core match if both exist on same date
      if (!fallbackByDate.has(p.date) || matchesAlias) {
        fallbackByDate.set(p.date, p);
      }
    }
  }

  const merged = new Map(fallbackByDate);
  for (const [d, p] of exactByDate.entries()) {
    merged.set(d, p);
  }
  return Array.from(merged.values()).sort((a, b) => a.date.localeCompare(b.date));
};

const validateAccounts = async (userId, rawAccountIds, rawSingleAccountId = null) => {
  const accountIds = parseIdList(rawSingleAccountId || rawAccountIds);
  if (accountIds.length === 0) return { accountIds: [], ownedAccounts: [] };
  for (const id of accountIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw createHttpError(400, `Invalid account ID: ${id}`);
    }
  }
  const ownedAccounts = await IpoAccount.find({ _id: { $in: accountIds }, userId })
    .select('_id nickname brokerName')
    .lean();
  if (ownedAccounts.length !== accountIds.length) {
    throw createHttpError(404, 'One or more selected accounts do not belong to the user');
  }
  return { accountIds, ownedAccounts };
};

export const buildCompanyEvents = (holdings, stockSales = []) => {
  const buys = [];
  const sales = [];

  const migratedHoldingIds = new Set();
  const nonLegacyAllocByHolding = new Map();

  for (const s of stockSales) {
    if (s.isLegacyMigrated) {
      for (const a of s.allocations || []) migratedHoldingIds.add(String(a.holdingId));
    } else {
      for (const a of s.allocations || []) {
        const hid = String(a.holdingId);
        const prev = nonLegacyAllocByHolding.get(hid) || { qty: 0, costPaise: 0 };
        prev.qty += Number(a.quantity) || 0;
        prev.costPaise += toPaise(a.costAmount);
        nonLegacyAllocByHolding.set(hid, prev);
      }
    }
  }

  for (const h of holdings) {
    const alloc = nonLegacyAllocByHolding.get(String(h._id)) || { qty: 0, costPaise: 0 };
    const qty = (Number(h.quantity) || 0) + alloc.qty;
    const buyPrice = Number(h.buyPrice) || 0;
    const buyDate = toIstDateString(h.purchaseDate || h.createdAt);
    const costPaise = toPaise(h.investedAmount ?? (Number(h.quantity) || 0) * buyPrice) + alloc.costPaise;

    if (qty > 0) {
      buys.push({
        date: buyDate,
        qty,
        buyPrice,
        costPaise
      });
    }

    if ((h.status === 'sold' || h.isWithdrawn) && Number(h.quantity) > 0 && !migratedHoldingIds.has(String(h._id))) {
      const sellPrice = Number(h.sellPrice ?? h.currentPrice) || 0;
      const saleDate = toIstDateString(h.withdrawnDate || h.updatedAt || h.createdAt);
      const proceedsPaise = (Number(h.quantity) || 0) * toPaise(sellPrice);
      const legacyCostPaise = (Number(h.quantity) || 0) * toPaise(buyPrice);
      sales.push({
        date: saleDate,
        qty: Number(h.quantity) || 0,
        sellPrice,
        buyPrice,
        proceedsPaise,
        costPaise: legacyCostPaise,
        realisedPaise: proceedsPaise - legacyCostPaise
      });
    }
  }

  for (const s of stockSales) {
    const qty = Number(s.sharesSold) || 0;
    const costPaise = toPaise(s.costOfShares);
    const proceedsPaise = toPaise(s.netReceivable);
    sales.push({
      date: s.saleDate,
      qty,
      sellPrice: Number(s.sellPrice) || 0,
      buyPrice: qty > 0 ? fromPaise(Math.round(costPaise / qty)) : 0,
      proceedsPaise,
      costPaise,
      realisedPaise: toPaise(s.realisedPL)
    });
  }

  buys.sort((a, b) => a.date.localeCompare(b.date));
  sales.sort((a, b) => a.date.localeCompare(b.date));
  return { buys, sales };
};

export const getPositionAtDate = (events, dateStr) => {
  let boughtQty = 0;
  let boughtCostPaise = 0;
  for (const b of events.buys) {
    if (b.date <= dateStr) {
      boughtQty += b.qty;
      boughtCostPaise += b.costPaise;
    }
  }

  let soldQty = 0;
  let soldCostPaise = 0;
  let realisedPaise = 0;
  for (const s of events.sales) {
    if (s.date <= dateStr) {
      soldQty += s.qty;
      soldCostPaise += s.costPaise;
      realisedPaise += s.realisedPaise;
    }
  }

  const qtyHeld = Math.max(0, boughtQty - soldQty);
  const remainingCostPaise = Math.max(0, boughtCostPaise - soldCostPaise);
  const avgBuyPaise = qtyHeld > 0 ? Math.round(remainingCostPaise / qtyHeld) : 0;

  return {
    boughtQty,
    boughtCostPaise,
    soldQty,
    realisedPaise,
    qtyHeld,
    remainingCostPaise,
    avgBuyPaise
  };
};

const enumerateMonths = (fromMonth, toMonth) => {
  const months = [];
  let [y, m] = fromMonth.split('-').map(Number);
  const [ey, em] = toMonth.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
};

const getMonthEndDate = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(lastDay).padStart(2, '0')}`;
};

const computeMonthlyRowsForCompany = (events, priceRecords, fromMonth, toMonth) => {
  const months = enumerateMonths(fromMonth, toMonth);
  const sortedPrices = [...priceRecords].sort((a, b) => a.date.localeCompare(b.date));

  let prevCumulativePaise = null;
  let monthsInProfit = 0;
  let monthsInLoss = 0;
  let monthsNoData = 0;
  let bestMonth = null;
  let worstMonth = null;
  let lastCumulativePaise = 0;
  let lastTotalInvestedPaise = 0;

  const rows = months.map((ym) => {
    const monthStart = `${ym}-01`;
    const monthEnd = getMonthEndDate(ym);
    const pos = getPositionAtDate(events, monthEnd);
    const priceEntriesInMonth = sortedPrices.filter((p) => p.date >= monthStart && p.date <= monthEnd);

    let lastPriceOnOrBefore = null;
    for (let i = sortedPrices.length - 1; i >= 0; i -= 1) {
      if (sortedPrices[i].date <= monthEnd) {
        lastPriceOnOrBefore = sortedPrices[i];
        break;
      }
    }

    const monthRealisedPaise = events.sales
      .filter((s) => s.date >= monthStart && s.date <= monthEnd)
      .reduce((sum, s) => sum + s.realisedPaise, 0);

    if (!lastPriceOnOrBefore) {
      monthsNoData += 1;
      return {
        month: ym,
        monthLabel: dayjs(`${ym}-01`).format('MMM YYYY'),
        qtyHeld: pos.qtyHeld,
        monthEndPrice: null,
        asOfDate: null,
        isCarryForward: false,
        realisedPL: fromPaise(monthRealisedPaise),
        unrealisedPL: null,
        cumulativePL: null,
        monthlyPL: null,
        result: 'NO DATA',
        priceEntryCount: 0
      };
    }

    const pricePaise = toPaise(lastPriceOnOrBefore.price);
    const unrealisedPaise = pos.qtyHeld > 0 ? pos.qtyHeld * pricePaise - pos.remainingCostPaise : 0;
    const cumulativePaise = pos.realisedPaise + unrealisedPaise;
    const monthlyPaise = prevCumulativePaise !== null ? cumulativePaise - prevCumulativePaise : cumulativePaise;
    prevCumulativePaise = cumulativePaise;
    lastCumulativePaise = cumulativePaise;
    lastTotalInvestedPaise = pos.boughtCostPaise;

    let result = 'FLAT';
    if (monthlyPaise > 0) {
      result = 'PROFIT';
      monthsInProfit += 1;
    } else if (monthlyPaise < 0) {
      result = 'LOSS';
      monthsInLoss += 1;
    }

    const monthLabel = dayjs(`${ym}-01`).format('MMM YYYY');
    const monthlyPL = fromPaise(monthlyPaise);

    if (!bestMonth || monthlyPL > bestMonth.monthlyPL) {
      bestMonth = { month: ym, monthLabel, monthlyPL };
    }
    if (!worstMonth || monthlyPL < worstMonth.monthlyPL) {
      worstMonth = { month: ym, monthLabel, monthlyPL };
    }

    return {
      month: ym,
      monthLabel,
      qtyHeld: pos.qtyHeld,
      monthEndPrice: lastPriceOnOrBefore.price,
      asOfDate: lastPriceOnOrBefore.date,
      isCarryForward: lastPriceOnOrBefore.date < monthStart,
      realisedPL: fromPaise(monthRealisedPaise),
      unrealisedPL: fromPaise(unrealisedPaise),
      cumulativePL: fromPaise(cumulativePaise),
      monthlyPL,
      result,
      priceEntryCount: priceEntriesInMonth.length
    };
  });

  const totalPL = fromPaise(lastCumulativePaise);
  const totalPLPct =
    lastTotalInvestedPaise > 0
      ? Math.round((lastCumulativePaise / lastTotalInvestedPaise) * 1000) / 10
      : 0;

  return {
    rows,
    summary: {
      monthsInProfit,
      monthsInLoss,
      monthsNoData,
      bestMonth,
      worstMonth,
      totalPL,
      totalPLPct
    }
  };
};

export const getCompaniesReportSummary = async (userId, { accountId = '', combine = false } = {}) => {
  const { accountIds } = await validateAccounts(userId, null, accountId);
  const combineBool = combine === true || combine === 'true';

  const holdingQuery = { userId };
  const saleQuery = { userId };
  if (accountIds.length > 0) {
    holdingQuery.accountId = { $in: accountIds };
    saleQuery.accountId = { $in: accountIds };
  }

  const [holdings, stockSales, accounts, prices, aliases] = await Promise.all([
    StockHolding.find(holdingQuery).lean(),
    StockSale.find(saleQuery).lean(),
    IpoAccount.find({ userId }).select('_id nickname brokerName').lean(),
    StockPriceHistory.find({ user: userId }).sort({ date: 1 }).lean(),
    CompanyAlias.find({ userId }).lean()
  ]);
  const aliasMap = new Map(aliases.map((a) => [a.aliasNormalized, a.targetCompany]));

  const accountMap = new Map(accounts.map((a) => [String(a._id), a]));
  const groups = new Map();

  for (const h of holdings) {
    const normCompany = (h.stockName || '').trim().toLowerCase();
    if (!normCompany) continue;
    const accIdStr = String(h.accountId);
    const groupKey = !combineBool || accountIds.length > 0 ? `${normCompany}::${accIdStr}` : normCompany;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        company: h.stockName.trim(),
        normalizedCompany: normCompany,
        accountIds: new Set(),
        holdings: [],
        sales: []
      });
    }
    const g = groups.get(groupKey);
    g.accountIds.add(accIdStr);
    g.holdings.push(h);
  }

  for (const s of stockSales) {
    const normCompany = (s.normalizedCompany || s.companyName || '').trim().toLowerCase();
    if (!normCompany) continue;
    const accIdStr = String(s.accountId);
    const groupKey = !combineBool || accountIds.length > 0 ? `${normCompany}::${accIdStr}` : normCompany;
    if (groups.has(groupKey)) {
      groups.get(groupKey).sales.push(s);
    }
  }

  const pricesByCompany = new Map();
  for (const p of prices) {
    const key = p.normalizedCompany;
    if (!pricesByCompany.has(key)) pricesByCompany.set(key, []);
    pricesByCompany.get(key).push(p);
  }

  const todayMonth = toIstDateString(new Date()).slice(0, 7);
  const summaries = [];

  for (const [groupKey, group] of groups.entries()) {
    const events = buildCompanyEvents(group.holdings, group.sales);
    const firstMonth = events.buys[0]?.date.slice(0, 7) || todayMonth;
    const companyPrices = resolvePricesForCompany(group.normalizedCompany, prices, aliasMap);
    const { summary } = computeMonthlyRowsForCompany(events, companyPrices, firstMonth, todayMonth);

    const currentPos = getPositionAtDate(events, '9999-12-31');
    const latestPrice = companyPrices.length > 0 ? companyPrices[companyPrices.length - 1].price : null;

    const effectiveTotalPL =
      companyPrices.length === 0 && currentPos.qtyHeld === 0
        ? fromPaise(currentPos.realisedPaise)
        : summary.totalPL;
    const effectiveTotalPLPct =
      companyPrices.length === 0 && currentPos.qtyHeld === 0 && currentPos.boughtCostPaise > 0
        ? Math.round((currentPos.realisedPaise / currentPos.boughtCostPaise) * 1000) / 10
        : summary.totalPLPct;

    const groupAccIds = Array.from(group.accountIds);
    const singleAccId = groupAccIds.length === 1 && (!combineBool || accountIds.length > 0) ? groupAccIds[0] : null;
    const singleAcc = singleAccId ? accountMap.get(singleAccId) : null;
    const accountNames = groupAccIds
      .map((id) => accountMap.get(id)?.nickname)
      .filter(Boolean);

    summaries.push({
      rowKey: groupKey,
      company: group.company,
      normalizedCompany: group.normalizedCompany,
      accountId: singleAccId,
      accountName: singleAcc ? singleAcc.nickname : accountNames.join(', '),
      brokerName: singleAcc ? singleAcc.brokerName : '',
      accountLabel: singleAcc
        ? `${singleAcc.nickname} (${singleAcc.brokerName})`
        : accountNames.join(', '),
      accountNames,
      isCombined: !singleAccId,
      status: currentPos.qtyHeld > 0 ? 'Holding' : 'Sold',
      currentQty: currentPos.qtyHeld,
      avgBuyPrice: fromPaise(currentPos.avgBuyPaise),
      latestPrice,
      monthsInProfit: summary.monthsInProfit,
      monthsInLoss: summary.monthsInLoss,
      monthsNoData: summary.monthsNoData,
      totalPL: effectiveTotalPL,
      totalPLPct: effectiveTotalPLPct,
      bestMonth: summary.bestMonth,
      worstMonth: summary.worstMonth
    });
  }

  return summaries.sort((a, b) => {
    const cmp = a.company.localeCompare(b.company);
    if (cmp !== 0) return cmp;
    return (a.accountName || '').localeCompare(b.accountName || '');
  });
};

const fetchCompanyData = async (userId, companyName, accountIds = []) => {
  const cleanCompany = (companyName || '').trim();
  if (!cleanCompany) throw createHttpError(400, 'Company name is required');
  const escaped = cleanCompany.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const allHoldingsQuery = {
    userId,
    stockName: { $regex: new RegExp(`^${escaped}$`, 'i') }
  };

  const [allCompanyHoldings, allCompanySales, allUserPrices, aliases, userAccounts] = await Promise.all([
    StockHolding.find(allHoldingsQuery).lean(),
    StockSale.find({ userId, normalizedCompany: cleanCompany.toLowerCase() }).lean(),
    StockPriceHistory.find({ user: userId }).sort({ date: 1 }).lean(),
    CompanyAlias.find({ userId }).lean(),
    IpoAccount.find({ userId }).select('_id nickname brokerName').lean()
  ]);
  const aliasMap = new Map(aliases.map((a) => [a.aliasNormalized, a.targetCompany]));
  const prices = resolvePricesForCompany(cleanCompany.toLowerCase(), allUserPrices, aliasMap);

  if (allCompanyHoldings.length === 0) {
    throw createHttpError(404, `No holdings found for "${cleanCompany}"`);
  }

  const accMap = new Map(userAccounts.map((a) => [String(a._id), a]));
  const availableAccountIds = [...new Set(allCompanyHoldings.map((h) => String(h.accountId)))];
  const availableAccounts = availableAccountIds
    .map((id) => accMap.get(id))
    .filter(Boolean)
    .map((a) => ({ id: String(a._id), nickname: a.nickname, brokerName: a.brokerName }));

  const filteredHoldings =
    accountIds.length > 0
      ? allCompanyHoldings.filter((h) => accountIds.includes(String(h.accountId)))
      : allCompanyHoldings;
  const filteredSales =
    accountIds.length > 0
      ? allCompanySales.filter((s) => accountIds.includes(String(s.accountId)))
      : allCompanySales;

  const canonicalCompany = allCompanyHoldings[0]?.stockName || cleanCompany;
  const events = buildCompanyEvents(filteredHoldings, filteredSales);

  let accountLabel = 'All accounts (combined)';
  let accountFilePart = 'All_accounts';
  if (accountIds.length === 1) {
    const single = accMap.get(accountIds[0]);
    if (single) {
      accountLabel = `${single.nickname} (${single.brokerName})`;
      accountFilePart = single.nickname.replace(/[^a-zA-Z0-9_-]/g, '-');
    }
  } else if (accountIds.length > 1) {
    const names = accountIds.map((id) => accMap.get(id)?.nickname).filter(Boolean);
    accountLabel = names.join(', ');
    accountFilePart = names.join('_').replace(/[^a-zA-Z0-9_-]/g, '-');
  }

  return {
    company: canonicalCompany,
    events,
    prices,
    filteredHoldings,
    filteredSales,
    availableAccounts,
    accMap,
    accountLabel,
    accountFilePart
  };
};

export const getCompanyMonthReport = async (userId, query = {}) => {
  const { accountIds } = await validateAccounts(userId, query.accountIds, query.accountId);
  const {
    company,
    events,
    prices,
    filteredHoldings,
    filteredSales,
    availableAccounts,
    accMap,
    accountLabel,
    accountFilePart
  } = await fetchCompanyData(userId, query.company, accountIds);

  const todayIst = toIstDateString(new Date());
  const firstPurchaseDate = events.buys[0]?.date || todayIst;
  const { from, to } = validateDateRange(query.from, query.to, firstPurchaseDate, todayIst);

  const fromMonth = from.slice(0, 7);
  const toMonth = to.slice(0, 7);
  const { rows, summary } = computeMonthlyRowsForCompany(events, prices, fromMonth, toMonth);
  const currentPos = getPositionAtDate(events, '9999-12-31');

  // Per-account breakdown (for combined view)
  const byAccountMap = new Map();
  for (const h of filteredHoldings) {
    const aid = String(h.accountId);
    if (!byAccountMap.has(aid)) byAccountMap.set(aid, []);
    byAccountMap.get(aid).push(h);
  }

  const byAccount = [];
  if (accountIds.length !== 1 && byAccountMap.size > 0) {
    for (const [aid, accHoldings] of byAccountMap.entries()) {
      const accObj = accMap.get(aid);
      const accSales = (filteredSales || []).filter((s) => String(s.accountId) === aid);
      const accEvents = buildCompanyEvents(accHoldings, accSales);
      const accPos = getPositionAtDate(accEvents, '9999-12-31');
      const accMonthly = computeMonthlyRowsForCompany(accEvents, prices, fromMonth, toMonth);
      const lastPrice = prices.length > 0 ? prices[prices.length - 1].price : null;
      const unrealised =
        lastPrice !== null && accPos.qtyHeld > 0
          ? fromPaise(accPos.qtyHeld * toPaise(lastPrice) - accPos.remainingCostPaise)
          : 0;
      const realised = fromPaise(accPos.realisedPaise);

      byAccount.push({
        accountId: aid,
        accountName: accObj?.nickname || 'Account',
        brokerName: accObj?.brokerName || '',
        currentQty: accPos.qtyHeld,
        avgBuyPrice: fromPaise(accPos.avgBuyPaise),
        invested: fromPaise(accPos.remainingCostPaise),
        realisedPL: realised,
        unrealisedPL: unrealised,
        totalPL: fromPaise(toPaise(realised) + toPaise(unrealised)),
        monthsInProfit: accMonthly.summary.monthsInProfit,
        monthsInLoss: accMonthly.summary.monthsInLoss
      });
    }
  }

  return {
    company,
    accountLabel,
    accountFilePart,
    availableAccounts,
    byAccount,
    range: { from, to, fromMonth, toMonth },
    summary: {
      ...summary,
      currentQty: currentPos.qtyHeld,
      avgBuyPrice: fromPaise(currentPos.avgBuyPaise),
      totalRealisedPL: fromPaise(currentPos.realisedPaise),
      status: currentPos.qtyHeld > 0 ? 'Holding' : 'Sold'
    },
    rows,
    totals: {
      totalRealisedPL: rows.reduce((s, r) => s + r.realisedPL, 0),
      totalPL: summary.totalPL,
      priceEntryCount: rows.reduce((s, r) => s + r.priceEntryCount, 0)
    }
  };
};

export const getCompanyDateReport = async (userId, query = {}) => {
  const { accountIds } = await validateAccounts(userId, query.accountIds, query.accountId);
  const { company, events, prices, accountLabel, accountFilePart } = await fetchCompanyData(
    userId,
    query.company,
    accountIds
  );

  const todayIst = toIstDateString(new Date());
  const defaultFrom = `${todayIst.slice(0, 7)}-01`;
  const { from, to } = validateDateRange(query.from, query.to, defaultFrom, todayIst);
  const onlyWithPrice = query.onlyWithPrice === 'true' || query.onlyWithPrice === true;

  const priceByDate = new Map(prices.map((p) => [p.date, p]));
  const sortedPrices = [...prices].sort((a, b) => a.date.localeCompare(b.date));

  const allDates = [];
  let cursor = from;
  while (cursor <= to) {
    allDates.push(cursor);
    cursor = addDaysIso(cursor, 1);
  }

  let totalDayGainPaise = 0;
  let highestPrice = null;
  let lowestPrice = null;
  let priceEntriesCount = 0;

  const fullRows = [];
  for (const d of allDates) {
    const pos = getPositionAtDate(events, d);
    const priceRec = priceByDate.get(d) || null;

    const txNotes = [];
    for (const b of events.buys) {
      if (b.date === d) txNotes.push(`Bought ${b.qty} @ ${b.buyPrice}`);
    }
    for (const s of events.sales) {
      if (s.date === d) {
        const pl = fromPaise(s.realisedPaise);
        const sign = pl >= 0 ? `+${pl.toLocaleString('en-IN')}` : `-${Math.abs(pl).toLocaleString('en-IN')}`;
        txNotes.push(`Sold ${s.qty} @ ${s.sellPrice}: realised ${sign}`);
      }
    }

    if (!priceRec) {
      if (!onlyWithPrice) {
        fullRows.push({
          date: d,
          hasPrice: false,
          closingPrice: null,
          qtyHeld: pos.qtyHeld,
          changeRs: null,
          changePct: null,
          dayGainLoss: null,
          totalPL: null,
          totalPLPct: null,
          notes: txNotes.join(' | ')
        });
      }
      continue;
    }

    priceEntriesCount += 1;
    if (!highestPrice || priceRec.price > highestPrice.price) {
      highestPrice = { price: priceRec.price, date: d };
    }
    if (!lowestPrice || priceRec.price < lowestPrice.price) {
      lowestPrice = { price: priceRec.price, date: d };
    }

    // Find last earlier entered price across all history
    let prevPriceRec = null;
    for (let i = sortedPrices.length - 1; i >= 0; i -= 1) {
      if (sortedPrices[i].date < d) {
        prevPriceRec = sortedPrices[i];
        break;
      }
    }

    let changeRs = null;
    let changePct = null;
    let dayGainLoss = null;
    const notes = [...txNotes];

    if (prevPriceRec) {
      const changePaise = toPaise(priceRec.price) - toPaise(prevPriceRec.price);
      changeRs = fromPaise(changePaise);
      changePct =
        prevPriceRec.price > 0
          ? Math.round((changePaise / toPaise(prevPriceRec.price)) * 1000) / 10
          : null;

      const prevPos = getPositionAtDate(events, prevPriceRec.date);
      const gainPaise = changePaise * prevPos.qtyHeld;
      if (pos.qtyHeld > 0 || prevPos.qtyHeld > 0) {
        dayGainLoss = fromPaise(gainPaise);
        totalDayGainPaise += gainPaise;
      }

      if (prevPriceRec.date !== addDaysIso(d, -1)) {
        notes.push(`vs ${dayjs(prevPriceRec.date).format('D MMM')}`);
      }
    }

    let totalPL = null;
    let totalPLPct = null;
    if (pos.qtyHeld > 0) {
      const unrealisedPaise = pos.qtyHeld * toPaise(priceRec.price) - pos.remainingCostPaise;
      const totalPLPaise = unrealisedPaise + pos.realisedPaise;
      totalPL = fromPaise(totalPLPaise);
      totalPLPct =
        pos.boughtCostPaise > 0
          ? Math.round((totalPLPaise / pos.boughtCostPaise) * 1000) / 10
          : 0;
    }

    fullRows.push({
      date: d,
      hasPrice: true,
      closingPrice: priceRec.price,
      qtyHeld: pos.qtyHeld,
      changeRs,
      changePct,
      dayGainLoss,
      totalPL,
      totalPLPct,
      notes: notes.join(' | ')
    });
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 60));
  const totalRows = fullRows.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / limit));
  const items = fullRows.slice((page - 1) * limit, page * limit);

  return {
    company,
    accountLabel,
    accountFilePart,
    range: { from, to },
    onlyWithPrice,
    summary: {
      priceEntriesCount,
      highestPrice,
      lowestPrice,
      totalDayGainLoss: fromPaise(totalDayGainPaise)
    },
    items,
    allRows: query.includeAll === 'true' ? fullRows : undefined,
    pagination: { page, limit, totalRows, totalPages }
  };
};

export const generateCompanyReportPdfBuffer = async (user, monthReport, dateReport) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const fonts = resolveFonts();
      if (fonts) {
        doc.registerFont('Regular', fonts.regular);
        doc.registerFont('Bold', fonts.bold);
      } else {
        doc.registerFont('Regular', 'Helvetica');
        doc.registerFont('Bold', 'Helvetica-Bold');
      }
      const sym = fonts ? '₹' : 'Rs. ';
      const fmt = (val, signed = false) => formatINR(val, signed, sym);
      const generatedAt = dayjs().format('DD MMM YYYY, hh:mm A');

      const drawHeader = (subtitle) => {
        doc.font('Bold').fontSize(15).fillColor('#00236f').text(`Company Report: ${monthReport.company} — ${monthReport.accountLabel}`, 28, 24);
        doc
          .font('Regular')
          .fontSize(8.5)
          .fillColor('#475569')
          .text(`${subtitle}  |  Account Holder: ${user.name || user.email}  |  Generated: ${generatedAt}`, 28, 43);
      };

      const drawTable = (startY, cols, rows, subtitle, emptyText) => {
        let y = startY;
        const pageBottom = doc.page.height - 44;

        const drawRow = (cells, opts = {}) => {
          const { rowHeight = 19, bg = null, font = 'Regular', fontSize = 7.5, isHeader = false } = opts;
          let x = 28;
          const totalW = cols.reduce((s, c) => s + c.width, 0);
          if (bg) doc.save().rect(x, y, totalW, rowHeight).fill(bg).restore();
          doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(x, y, totalW, rowHeight).stroke().restore();
          doc.font(font).fontSize(fontSize);

          cols.forEach((col, i) => {
            const cell = cells[i] ?? '';
            const text = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
            const color = typeof cell === 'object' && cell.color ? cell.color : isHeader ? '#00236f' : '#0f172a';
            doc.fillColor(color).text(text, x + 4, y + (rowHeight - fontSize) / 2 - 1, {
              width: col.width - 8,
              align: col.align || 'left',
              lineBreak: false,
              ellipsis: true
            });
            x += col.width;
          });
          y += rowHeight;
        };

        if (rows.length === 0) {
          doc.font('Regular').fontSize(10).fillColor('#64748b').text(emptyText, 28, y + 10);
          return y + 30;
        }

        drawRow(cols.map((c) => c.label), { rowHeight: 22, bg: '#eef2ff', font: 'Bold', fontSize: 7.5, isHeader: true });

        for (const r of rows) {
          if (y + 22 > pageBottom) {
            doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
            drawHeader(subtitle);
            y = 66;
            drawRow(cols.map((c) => c.label), { rowHeight: 22, bg: '#eef2ff', font: 'Bold', fontSize: 7.5, isHeader: true });
          }
          drawRow(r.cells, r.opts);
        }
        return y;
      };

      drawHeader(`Month Period: ${monthReport.range.from} to ${monthReport.range.to}`);
      const s = monthReport.summary;
      const summaryLine = `Profit Months: ${s.monthsInProfit}  |  Loss Months: ${s.monthsInLoss}  |  No Data: ${s.monthsNoData}  |  Total P/L: ${fmt(s.totalPL, true)} (${s.totalPLPct}%)  |  Holding: ${s.currentQty} shares @ avg ${fmt(s.avgBuyPrice)}`;
      doc.font('Bold').fontSize(8.5).fillColor('#0f172a').text(summaryLine, 28, 60);

      const monthCols = [
        { label: 'Month', width: 75, align: 'left' },
        { label: 'Qty Held', width: 60, align: 'right' },
        { label: 'Month-End Price', width: 110, align: 'right' },
        { label: 'Realised P/L', width: 95, align: 'right' },
        { label: 'Unrealised P/L', width: 100, align: 'right' },
        { label: 'Cumulative P/L', width: 100, align: 'right' },
        { label: 'Monthly P/L', width: 100, align: 'right' },
        { label: 'Result', width: 75, align: 'center' },
        { label: 'Entries', width: 70, align: 'right' }
      ];

      const monthRows = monthReport.rows.map((r) => ({
        cells: [
          r.monthLabel,
          String(r.qtyHeld),
          r.monthEndPrice !== null ? `${fmt(r.monthEndPrice)}${r.isCarryForward ? ` (${r.asOfDate})` : ''}` : '',
          fmt(r.realisedPL, true),
          r.unrealisedPL !== null ? fmt(r.unrealisedPL, true) : '',
          r.cumulativePL !== null ? fmt(r.cumulativePL, true) : '',
          r.monthlyPL !== null
            ? { text: fmt(r.monthlyPL, true), color: r.monthlyPL > 0 ? '#16a34a' : r.monthlyPL < 0 ? '#dc2626' : '#475569' }
            : '',
          r.result,
          String(r.priceEntryCount)
        ],
        opts: { bg: '#ffffff' }
      }));

      monthRows.push({
        cells: [
          'TOTAL',
          String(s.currentQty),
          '',
          fmt(monthReport.totals.totalRealisedPL, true),
          '',
          fmt(s.totalPL, true),
          fmt(s.totalPL, true),
          '',
          String(monthReport.totals.priceEntryCount)
        ],
        opts: { bg: '#e2e8f0', font: 'Bold', rowHeight: 22 }
      });

      let nextY = 82;
      if (Array.isArray(monthReport.byAccount) && monthReport.byAccount.length > 1) {
        const accCols = [
          { label: 'Account', width: 145, align: 'left' },
          { label: 'Qty Held', width: 65, align: 'right' },
          { label: 'Avg Buy', width: 90, align: 'right' },
          { label: 'Invested', width: 100, align: 'right' },
          { label: 'Realised P/L', width: 100, align: 'right' },
          { label: 'Unrealised P/L', width: 100, align: 'right' },
          { label: 'Total P/L', width: 105, align: 'right' },
          { label: 'P/L Mos', width: 80, align: 'center' }
        ];
        const accRows = monthReport.byAccount.map((a) => ({
          cells: [
            a.accountName,
            String(a.currentQty),
            fmt(a.avgBuyPrice),
            fmt(a.invested),
            fmt(a.realisedPL, true),
            fmt(a.unrealisedPL, true),
            { text: fmt(a.totalPL, true), color: a.totalPL >= 0 ? '#16a34a' : '#dc2626' },
            `${a.monthsInProfit} / ${a.monthsInLoss}`
          ],
          opts: { bg: '#ffffff' }
        }));
        nextY = drawTable(nextY, accCols, accRows, `By Account: ${monthReport.company}`, '') + 14;
      }

      drawTable(nextY, monthCols, monthRows, `Month Period: ${monthReport.range.from} to ${monthReport.range.to}`, 'No month rows.');

      // Page 2+: Date-wise Table
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      drawHeader(`Date Period: ${dateReport.range.from} to ${dateReport.range.to}`);

      const dateCols = [
        { label: 'Date', width: 75, align: 'left' },
        { label: 'Closing Price', width: 95, align: 'right' },
        { label: 'Qty Held', width: 65, align: 'right' },
        { label: 'Change vs Prev', width: 115, align: 'right' },
        { label: 'Day Gain/Loss', width: 110, align: 'right' },
        { label: 'Total P/L', width: 125, align: 'right' },
        { label: 'Notes', width: 200, align: 'left' }
      ];

      const dateRows = (dateReport.allRows || dateReport.items).map((r) => ({
        cells: [
          r.date,
          r.closingPrice !== null ? fmt(r.closingPrice) : '',
          String(r.qtyHeld),
          r.changeRs !== null
            ? { text: `${fmt(r.changeRs, true)} (${r.changePct}%)`, color: r.changeRs > 0 ? '#16a34a' : r.changeRs < 0 ? '#dc2626' : '#475569' }
            : '',
          r.dayGainLoss !== null
            ? { text: fmt(r.dayGainLoss, true), color: r.dayGainLoss > 0 ? '#16a34a' : r.dayGainLoss < 0 ? '#dc2626' : '#475569' }
            : '',
          r.totalPL !== null
            ? { text: `${fmt(r.totalPL, true)} (${r.totalPLPct}%)`, color: r.totalPL > 0 ? '#16a34a' : r.totalPL < 0 ? '#dc2626' : '#475569' }
            : '',
          r.notes || ''
        ],
        opts: { bg: r.hasPrice ? '#ffffff' : '#f8fafc' }
      }));

      dateRows.push({
        cells: [
          'TOTAL',
          `${dateReport.summary.priceEntriesCount} entries`,
          '',
          '',
          fmt(dateReport.summary.totalDayGainLoss, true),
          '',
          ''
        ],
        opts: { bg: '#e2e8f0', font: 'Bold', rowHeight: 22 }
      });

      drawTable(68, dateCols, dateRows, `Date Period: ${dateReport.range.from} to ${dateReport.range.to}`, 'No dates in range.');

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i += 1) {
        doc.switchToPage(i);
        doc.font('Regular').fontSize(7.5).fillColor('#64748b').text(`Page ${i + 1} of ${range.count}`, 28, doc.page.height - 24, {
          align: 'right',
          width: 785
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

const escapeHtml = (str) =>
  String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const emailCompanyReport = async (userId, query = {}, { recipients, message } = {}) => {
  const user = await User.findById(userId).lean();
  if (!user) throw createHttpError(404, 'User not found');

  const rawRecipients = Array.isArray(recipients)
    ? recipients
    : typeof recipients === 'string' && recipients.trim()
      ? recipients.split(',')
      : [user.email];

  const cleanRecipients = [...new Set(rawRecipients.map((e) => String(e).trim()).filter(Boolean))];
  if (cleanRecipients.length === 0 || cleanRecipients.length > 3) {
    throw createHttpError(400, 'Provide between 1 and 3 valid email addresses');
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const addr of cleanRecipients) {
    if (!emailRegex.test(addr)) throw createHttpError(400, `Invalid email address: ${addr}`);
  }
  if (!process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) {
    throw createHttpError(503, 'Email service is not configured. Set EMAIL_USER and EMAIL_APP_PASSWORD.');
  }

  const [monthReport, dateReport] = await Promise.all([
    getCompanyMonthReport(userId, { company: query.company, accountId: query.accountId, accountIds: query.accountIds, from: query.monthFrom, to: query.monthTo }),
    getCompanyDateReport(userId, { company: query.company, accountId: query.accountId, accountIds: query.accountIds, from: query.dateFrom, to: query.dateTo, onlyWithPrice: query.onlyWithPrice, includeAll: 'true' })
  ]);

  const pdfBuffer = await generateCompanyReportPdfBuffer(user, monthReport, dateReport);
  const safeName = monthReport.company.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `Company_Report_${safeName}_${monthReport.accountFilePart}_${dateReport.range.from}_to_${dateReport.range.to}.pdf`;
  const safeMsg = typeof message === 'string' ? message.trim().slice(0, 1000) : '';

  await transporter.sendMail({
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: cleanRecipients.join(', '),
    subject: `Spendly Company Report — ${monthReport.company} (${monthReport.accountLabel})`,
    text: `Please find attached the Company Report for ${monthReport.company}.${safeMsg ? `\n\nNote: ${safeMsg}` : ''}`,
    html: `<p>Please find attached the <strong>Company Report</strong> for <strong>${escapeHtml(monthReport.company)}</strong>.</p>${safeMsg ? `<p>${escapeHtml(safeMsg).replace(/\n/g, '<br/>')}</p>` : ''}`,
    attachments: [{ filename: fileName, content: pdfBuffer }]
  });

  return { recipients: cleanRecipients, fileName };
};
