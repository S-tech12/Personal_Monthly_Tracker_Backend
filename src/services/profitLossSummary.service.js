import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import User from '../models/User.model.js';
import { transporter } from '../config/mailer.js';
import { toPaise, fromPaise } from '../utils/accountBalance.js';
import { toIstDateString } from './stockAccount.service.js';
import { buildCompanyEvents, getPositionAtDate } from './companyReport.service.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const resolvePeriodDates = (period = 'all', fromParam, toParam, earliestDate, todayIst) => {
  const today = dayjs(todayIst);
  let from = earliestDate || todayIst;
  let to = todayIst;

  if (period === 'this_month') {
    from = today.startOf('month').format('YYYY-MM-DD');
  } else if (period === 'last_month') {
    const lm = today.subtract(1, 'month');
    from = lm.startOf('month').format('YYYY-MM-DD');
    to = lm.endOf('month').format('YYYY-MM-DD');
  } else if (period === 'last_3_months') {
    from = today.subtract(2, 'month').startOf('month').format('YYYY-MM-DD');
  } else if (period === 'this_fy') {
    const fyStartYear = today.month() >= 3 ? today.year() : today.year() - 1;
    from = `${fyStartYear}-04-01`;
  } else if (period === 'last_fy') {
    const fyStartYear = today.month() >= 3 ? today.year() - 1 : today.year() - 2;
    from = `${fyStartYear}-04-01`;
    to = `${fyStartYear + 1}-03-31`;
  } else if (period === 'custom' || (fromParam && toParam)) {
    if (!fromParam || !toParam) {
      throw createHttpError(400, 'Both From and To dates are required for custom range');
    }
    from = toIstDateString(fromParam);
    to = toIstDateString(toParam);
  }

  if (from > to) {
    throw createHttpError(400, 'From date cannot be after To date');
  }
  if (to > todayIst) {
    throw createHttpError(400, 'To date cannot be in the future');
  }
  if (dayjs(to).diff(dayjs(from), 'year', true) > 10) {
    throw createHttpError(400, 'Date range cannot exceed 10 years');
  }

  return { from, to };
};

export const getProfitLossSummary = async (userId, query = {}) => {
  const {
    period = 'all',
    from: fromParam,
    to: toParam,
    accountId = 'all',
    company: rawCompany,
    companyId: rawCompanyId,
    mode = 'A'
  } = query;

  const effectiveMode = String(mode).toUpperCase() === 'B' ? 'B' : 'A';
  const companyFilterRaw = rawCompany || rawCompanyId || 'all';
  const normalizedCompanyFilter =
    companyFilterRaw && companyFilterRaw !== 'all'
      ? String(companyFilterRaw).trim().toLowerCase()
      : null;

  let selectedAccount = null;
  if (accountId && accountId !== 'all') {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Invalid account ID');
    }
    selectedAccount = await IpoAccount.findOne({ _id: accountId, userId }).lean();
    if (!selectedAccount) {
      throw createHttpError(404, 'Account not found');
    }
  }

  const holdingQuery = { userId };
  const saleQuery = { userId };
  if (selectedAccount) {
    holdingQuery.accountId = selectedAccount._id;
    saleQuery.accountId = selectedAccount._id;
  }

  const [accounts, allHoldingsForAcc, allSalesForAcc, prices] = await Promise.all([
    IpoAccount.find({ userId }).select('_id nickname brokerName').sort({ createdAt: -1 }).lean(),
    StockHolding.find(holdingQuery).lean(),
    StockSale.find(saleQuery).lean(),
    StockPriceHistory.find({ user: userId }).sort({ date: 1 }).lean()
  ]);

  const accountMap = new Map(accounts.map((a) => [String(a._id), a]));

  // Available companies list follows selected account
  const companyNameMap = new Map();
  for (const h of allHoldingsForAcc) {
    const norm = (h.stockName || '').trim().toLowerCase();
    if (norm && !companyNameMap.has(norm)) companyNameMap.set(norm, h.stockName.trim());
  }
  for (const s of allSalesForAcc) {
    const norm = (s.normalizedCompany || s.companyName || '').trim().toLowerCase();
    if (norm && !companyNameMap.has(norm)) companyNameMap.set(norm, (s.companyName || '').trim());
  }
  const availableCompanies = Array.from(companyNameMap.values()).sort((a, b) => a.localeCompare(b));

  const holdings = normalizedCompanyFilter
    ? allHoldingsForAcc.filter((h) => (h.stockName || '').trim().toLowerCase() === normalizedCompanyFilter)
    : allHoldingsForAcc;
  const stockSales = normalizedCompanyFilter
    ? allSalesForAcc.filter(
        (s) => (s.normalizedCompany || s.companyName || '').trim().toLowerCase() === normalizedCompanyFilter
      )
    : allSalesForAcc;

  const todayIst = toIstDateString(new Date());

  // Determine earliest date for 'all'
  const allDates = [];
  for (const h of holdings) {
    allDates.push(toIstDateString(h.purchaseDate || h.createdAt));
  }
  for (const s of stockSales) {
    if (s.saleDate) allDates.push(s.saleDate);
  }
  allDates.sort();
  const earliestDate = allDates[0] || todayIst;

  const isAllTime = period === 'all' && !fromParam && !toParam;
  const { from, to } = resolvePeriodDates(period, fromParam, toParam, earliestDate, todayIst);
  const dayBeforeStart = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD');

  // Price map per normalizedCompany sorted ascending by date
  const pricesByCompany = new Map();
  for (const p of prices) {
    const key = p.normalizedCompany;
    if (!pricesByCompany.has(key)) pricesByCompany.set(key, []);
    pricesByCompany.get(key).push(p);
  }

  const getPriceOnOrBefore = (normComp, targetDate) => {
    const list = pricesByCompany.get(normComp) || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].date <= targetDate) return list[i];
    }
    return null;
  };

  // Group holdings and sales by (normalizedCompany, accountId)
  const pairMap = new Map();
  const migratedHoldingIds = new Set();
  for (const s of stockSales) {
    if (s.isLegacyMigrated) {
      for (const a of s.allocations || []) migratedHoldingIds.add(String(a.holdingId));
    }
  }

  for (const h of holdings) {
    const norm = (h.stockName || '').trim().toLowerCase();
    if (!norm) continue;
    const accIdStr = String(h.accountId);
    const key = `${norm}::${accIdStr}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, {
        company: h.stockName.trim(),
        normalizedCompany: norm,
        accountId: accIdStr,
        accountName: accountMap.get(accIdStr)?.nickname || 'Account',
        holdings: [],
        sales: []
      });
    }
    pairMap.get(key).holdings.push(h);
  }

  for (const s of stockSales) {
    const norm = (s.normalizedCompany || s.companyName || '').trim().toLowerCase();
    if (!norm) continue;
    const accIdStr = String(s.accountId);
    const key = `${norm}::${accIdStr}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, {
        company: (s.companyName || '').trim(),
        normalizedCompany: norm,
        accountId: accIdStr,
        accountName: accountMap.get(accIdStr)?.nickname || 'Account',
        holdings: [],
        sales: []
      });
    }
    pairMap.get(key).sales.push(s);
  }

  // 1. Realised P/L (Sold Shares) & Sales without a date warning
  const soldRows = [];
  const salesWithoutDate = [];
  const individualSales = [];
  const monthlyRealisedMap = new Map();

  let totalSoldCostPaise = 0;
  let totalNetReceivedPaise = 0;
  let totalChargesPaise = 0;
  let totalRealisedPLPaise = 0;
  let totalSharesSold = 0;
  let numberOfSales = 0;

  // Overall P/L by company (across accounts) for best/worst company & winners/losers
  const companyOverallMap = new Map();
  const addCompanyOverall = (companyName, norm, realisedPaise, currentPaise) => {
    const prev = companyOverallMap.get(norm) || { company: companyName, realisedPaise: 0, currentPaise: 0 };
    prev.realisedPaise += realisedPaise;
    prev.currentPaise += currentPaise;
    companyOverallMap.set(norm, prev);
  };

  for (const pair of pairMap.values()) {
    const pairSalesInPeriod = [];

    for (const s of pair.sales) {
      if (s.saleDate >= from && s.saleDate <= to) {
        pairSalesInPeriod.push({
          id: String(s._id),
          saleDate: s.saleDate,
          sharesSold: Number(s.sharesSold) || 0,
          sellPrice: Number(s.sellPrice) || 0,
          netReceivable: Number(s.netReceivable) || 0,
          costOfShares: Number(s.costOfShares) || 0,
          charges: Number(s.totalCharges) || 0,
          realisedPL: Number(s.realisedPL) || 0,
          holdingDays: Number(s.holdingDays) || 0
        });
      }
    }

    // Legacy sold StockHolding without StockSale
    for (const h of pair.holdings) {
      if ((h.status === 'sold' || h.isWithdrawn) && Number(h.quantity) > 0 && !migratedHoldingIds.has(String(h._id))) {
        const qty = Number(h.quantity) || 0;
        const cost = Number(h.investedAmount ?? qty * h.buyPrice) || 0;
        const sellP = Number(h.sellPrice ?? h.currentPrice) || 0;
        const net = Number(h.currentValue ?? qty * sellP) || 0;
        const pl = fromPaise(toPaise(net) - toPaise(cost));

        if (!h.withdrawnDate) {
          salesWithoutDate.push({
            holdingId: String(h._id),
            company: h.stockName,
            accountName: pair.accountName,
            sharesSold: qty,
            netReceivable: net,
            realisedPL: pl
          });
          if (!isAllTime) continue;
          pairSalesInPeriod.push({
            id: String(h._id),
            saleDate: 'Unknown',
            sharesSold: qty,
            sellPrice: sellP,
            netReceivable: net,
            costOfShares: cost,
            charges: 0,
            realisedPL: pl,
            holdingDays: 0
          });
        } else {
          const wdStr = toIstDateString(h.withdrawnDate);
          if (wdStr >= from && wdStr <= to) {
            const pStr = toIstDateString(h.purchaseDate || h.createdAt);
            const hDays = Math.max(0, dayjs(wdStr).diff(dayjs(pStr), 'day'));
            pairSalesInPeriod.push({
              id: String(h._id),
              saleDate: wdStr,
              sharesSold: qty,
              sellPrice: sellP,
              netReceivable: net,
              costOfShares: cost,
              charges: 0,
              realisedPL: pl,
              holdingDays: hDays
            });
          }
        }
      }
    }

    if (pairSalesInPeriod.length > 0) {
      pairSalesInPeriod.sort((a, b) => a.saleDate.localeCompare(b.saleDate));
      let rowQty = 0;
      let rowCostP = 0;
      let rowNetP = 0;
      let rowChargesP = 0;
      let rowRealisedP = 0;
      let weightedDays = 0;

      for (const ps of pairSalesInPeriod) {
        rowQty += ps.sharesSold;
        rowCostP += toPaise(ps.costOfShares);
        rowNetP += toPaise(ps.netReceivable);
        rowChargesP += toPaise(ps.charges);
        rowRealisedP += toPaise(ps.realisedPL);
        weightedDays += ps.holdingDays * ps.sharesSold;
        numberOfSales += 1;

        individualSales.push({
          ...ps,
          company: pair.company,
          accountName: pair.accountName
        });

        if (/^\d{4}-\d{2}-\d{2}$/.test(ps.saleDate)) {
          const ym = ps.saleDate.slice(0, 7);
          monthlyRealisedMap.set(ym, (monthlyRealisedMap.get(ym) || 0) + toPaise(ps.realisedPL));
        }
      }

      const avgDays = rowQty > 0 ? Math.round(weightedDays / rowQty) : 0;
      const rowPct = rowCostP > 0 ? Math.round((rowRealisedP / rowCostP) * 10000) / 100 : 0;

      soldRows.push({
        rowKey: `${pair.normalizedCompany}::${pair.accountId}`,
        company: pair.company,
        accountId: pair.accountId,
        accountName: pair.accountName,
        sharesSold: rowQty,
        cost: fromPaise(rowCostP),
        netReceived: fromPaise(rowNetP),
        charges: fromPaise(rowChargesP),
        realisedPL: fromPaise(rowRealisedP),
        realisedPLPct: rowPct,
        holdingDays: avgDays,
        sales: pairSalesInPeriod
      });

      totalSharesSold += rowQty;
      totalSoldCostPaise += rowCostP;
      totalNetReceivedPaise += rowNetP;
      totalChargesPaise += rowChargesP;
      totalRealisedPLPaise += rowRealisedP;
      addCompanyOverall(pair.company, pair.normalizedCompany, rowRealisedP, 0);
    }
  }

  // 2. Current Holdings (Unrealised P/L at `to`, and for Mode B minus unrealised at `dayBeforeStart`)
  const holdingRows = [];
  const missingPriceCompaniesSet = new Set();
  const heldCompaniesSet = new Set();

  let totalHeldInvestedPaise = 0;
  let totalHeldCurrentValuePaise = 0;
  let totalCurrentPLPaise = 0;
  let totalHeldQty = 0;

  for (const pair of pairMap.values()) {
    const events = buildCompanyEvents(pair.holdings, pair.sales);
    const posEnd = getPositionAtDate(events, to);

    let unrealisedEndPaise = 0;
    let unrealisedStartPaise = 0;
    let qtyHeld = posEnd.qtyHeld;
    let avgBuyPrice = fromPaise(posEnd.avgBuyPaise);
    let investedPaise = posEnd.remainingCostPaise;
    let currentPrice = avgBuyPrice;
    let priceAsOf = null;
    let priceMissing = false;
    let currentValuePaise = investedPaise;

    if (qtyHeld > 0) {
      heldCompaniesSet.add(pair.normalizedCompany);
      const priceRec = getPriceOnOrBefore(pair.normalizedCompany, to);
      if (priceRec) {
        currentPrice = Number(priceRec.price) || 0;
        priceAsOf = priceRec.date;
        currentValuePaise = qtyHeld * toPaise(currentPrice);
        unrealisedEndPaise = currentValuePaise - investedPaise;
      } else {
        priceMissing = true;
        missingPriceCompaniesSet.add(pair.company);
        currentPrice = avgBuyPrice;
        currentValuePaise = investedPaise;
        unrealisedEndPaise = 0;
      }
    }

    if (effectiveMode === 'B' && !isAllTime) {
      const posStart = getPositionAtDate(events, dayBeforeStart);
      if (posStart.qtyHeld > 0) {
        const startPriceRec = getPriceOnOrBefore(pair.normalizedCompany, dayBeforeStart);
        if (startPriceRec) {
          unrealisedStartPaise =
            posStart.qtyHeld * toPaise(Number(startPriceRec.price) || 0) - posStart.remainingCostPaise;
        }
      }
    }

    const pairCurrentPLPaise =
      effectiveMode === 'B' && !isAllTime
        ? unrealisedEndPaise - unrealisedStartPaise
        : unrealisedEndPaise;

    if (qtyHeld > 0 || (effectiveMode === 'B' && !isAllTime && pairCurrentPLPaise !== 0)) {
      if (qtyHeld > 0) {
        const unrealisedPct =
          investedPaise > 0 ? Math.round((pairCurrentPLPaise / investedPaise) * 10000) / 100 : 0;
        holdingRows.push({
          rowKey: `${pair.normalizedCompany}::${pair.accountId}`,
          company: pair.company,
          accountId: pair.accountId,
          accountName: pair.accountName,
          quantity: qtyHeld,
          avgBuyPrice,
          currentPrice,
          priceAsOf,
          priceMissing,
          invested: fromPaise(investedPaise),
          currentValue: fromPaise(currentValuePaise),
          unrealisedPL: fromPaise(pairCurrentPLPaise),
          unrealisedPLPct: unrealisedPct
        });
      }

      totalHeldQty += qtyHeld;
      totalHeldInvestedPaise += investedPaise;
      totalHeldCurrentValuePaise += currentValuePaise;
      totalCurrentPLPaise += pairCurrentPLPaise;
      addCompanyOverall(pair.company, pair.normalizedCompany, 0, pairCurrentPLPaise);
    }
  }

  const overallPLPaise = totalRealisedPLPaise + totalCurrentPLPaise;
  const costBasisPaise = totalSoldCostPaise + totalHeldInvestedPaise;
  const returnPct =
    costBasisPaise > 0 ? Math.round((overallPLPaise / costBasisPaise) * 10000) / 100 : null;

  const overallResult =
    overallPLPaise > 0 ? 'PROFIT' : overallPLPaise < 0 ? 'LOSS' : 'BREAK_EVEN';

  // Best & Worst Company and Sale + Winners/Losers count
  const companyOverallList = Array.from(companyOverallMap.values()).map((c) => {
    const overallP = c.realisedPaise + c.currentPaise;
    return {
      company: c.company,
      realisedPL: fromPaise(c.realisedPaise),
      currentPL: fromPaise(c.currentPaise),
      overallPL: fromPaise(overallP)
    };
  });
  companyOverallList.sort((a, b) => b.overallPL - a.overallPL);

  const winnersCount = companyOverallList.filter((c) => c.overallPL > 0).length;
  const losersCount = companyOverallList.filter((c) => c.overallPL < 0).length;

  const bestCompany = companyOverallList[0] || null;
  const worstCompany = companyOverallList[companyOverallList.length - 1] || null;

  individualSales.sort((a, b) => b.realisedPL - a.realisedPL);
  const bestSale = individualSales[0] || null;
  const worstSale = individualSales[individualSales.length - 1] || null;

  const monthlyRealisedChart = Array.from(monthlyRealisedMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([ym, plPaise]) => ({
      month: ym,
      monthLabel: dayjs(`${ym}-01`).format('MMM YYYY'),
      realisedPL: fromPaise(plPaise)
    }));

  const accountLabel = selectedAccount
    ? `${selectedAccount.nickname} (${selectedAccount.brokerName})`
    : 'All accounts';
  const companyLabel = normalizedCompanyFilter
    ? companyNameMap.get(normalizedCompanyFilter) || companyFilterRaw
    : 'All companies';

  return {
    filters: {
      period,
      from,
      to,
      isAllTime,
      accountId: selectedAccount ? String(selectedAccount._id) : 'all',
      accountLabel,
      company: normalizedCompanyFilter ? companyLabel : 'all',
      companyLabel,
      mode: effectiveMode
    },
    availableCompanies,
    banner: {
      result: overallResult,
      overallPL: fromPaise(overallPLPaise),
      returnPct,
      costBasis: fromPaise(costBasisPaise)
    },
    cards: {
      realisedPL: fromPaise(totalRealisedPLPaise),
      currentPL: fromPaise(totalCurrentPLPaise),
      overallPL: fromPaise(overallPLPaise),
      numberOfSales,
      companiesHeldCount: heldCompaniesSet.size,
      totalCharges: fromPaise(totalChargesPaise),
      winnersCount,
      losersCount
    },
    soldShares: {
      rows: soldRows,
      totals: {
        sharesSold: totalSharesSold,
        cost: fromPaise(totalSoldCostPaise),
        netReceived: fromPaise(totalNetReceivedPaise),
        charges: fromPaise(totalChargesPaise),
        realisedPL: fromPaise(totalRealisedPLPaise),
        realisedPLPct:
          totalSoldCostPaise > 0
            ? Math.round((totalRealisedPLPaise / totalSoldCostPaise) * 10000) / 100
            : 0
      }
    },
    currentHoldings: {
      rows: holdingRows,
      totals: {
        quantity: totalHeldQty,
        invested: fromPaise(totalHeldInvestedPaise),
        currentValue: fromPaise(totalHeldCurrentValuePaise),
        unrealisedPL: fromPaise(totalCurrentPLPaise),
        unrealisedPLPct:
          totalHeldInvestedPaise > 0
            ? Math.round((totalCurrentPLPaise / totalHeldInvestedPaise) * 10000) / 100
            : 0
      }
    },
    highlights: {
      bestCompany,
      worstCompany,
      bestSale,
      worstSale
    },
    monthlyRealisedChart,
    warnings: {
      missingPriceCompanies: Array.from(missingPriceCompaniesSet).sort(),
      salesWithoutDate
    }
  };
};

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

export const generateProfitLossPdfBuffer = async (user, data) => {
  const fonts = resolveFonts();
  const sym = fonts ? '₹' : 'Rs. ';
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true });
  if (fonts) {
    doc.registerFont('Regular', fonts.regular);
    doc.registerFont('Bold', fonts.bold);
  } else {
    doc.registerFont('Regular', 'Helvetica');
    doc.registerFont('Bold', 'Helvetica-Bold');
  }

  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const donePromise = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const f = data.filters;
  const modeLabel =
    f.mode === 'B' ? 'Mode B: Earned only during period' : 'Mode A: Total as of end date';
  doc.font('Bold').fontSize(15).fillColor('#00236f').text('Profit & Loss Summary', 28, 24);
  doc
    .font('Regular')
    .fontSize(8.8)
    .fillColor('#475569')
    .text(
      `Period: ${f.from} to ${f.to} | Account: ${f.accountLabel} | Company: ${f.companyLabel} | ${modeLabel} | Generated: ${dayjs().format('DD MMM YYYY')}`,
      28,
      44
    );

  // Banner & Cards
  const b = data.banner;
  const bannerColor = b.result === 'PROFIT' ? '#15803d' : b.result === 'LOSS' ? '#b91c1c' : '#475569';
  const bannerText =
    b.result === 'PROFIT'
      ? `PROFIT of ${formatINR(b.overallPL, true, sym)}`
      : b.result === 'LOSS'
        ? `LOSS of ${formatINR(b.overallPL, true, sym)}`
        : 'Break-even (₹0.00)';
  doc.rect(28, 62, 786, 30).fillAndStroke('#f8fafc', '#cbd5e1');
  doc
    .font('Bold')
    .fontSize(12)
    .fillColor(bannerColor)
    .text(
      `${bannerText}   |   Return: ${b.returnPct !== null ? `${b.returnPct >= 0 ? '+' : ''}${b.returnPct.toFixed(2)}%` : '-'}   |   Realised: ${formatINR(data.cards.realisedPL, true, sym)}   |   Current: ${formatINR(data.cards.currentPL, true, sym)}`,
      38,
      71
    );

  const pageBottom = doc.page.height - 36;
  const drawTable = (title, cols, rows, totalCells, startY) => {
    let y = startY;
    if (y + 52 > pageBottom) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = 28;
    }
    doc.font('Bold').fontSize(11).fillColor('#00236f').text(title, 28, y);
    y += 16;

    const drawHeader = (hy) => {
      let x = 28;
      doc.rect(28, hy, 786, 22).fill('#00236f');
      doc.font('Bold').fontSize(7.5).fillColor('#ffffff');
      cols.forEach((c) => {
        doc.text(c.label, x + 4, hy + 7, { width: c.w - 8, align: c.align });
        x += c.w;
      });
      return hy + 22;
    };

    y = drawHeader(y);
    rows.forEach((cells, idx) => {
      if (y + 20 > pageBottom) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
        y = drawHeader(28);
      }
      if (idx % 2 === 1) doc.rect(28, y, 786, 20).fill('#f8fafc');
      let x = 28;
      doc.font('Regular').fontSize(7.3);
      cells.forEach((cell, ci) => {
        const col = cols[ci];
        const txt = typeof cell === 'object' ? cell.text : String(cell);
        const color = typeof cell === 'object' ? cell.color : '#0f172a';
        doc.fillColor(color).text(txt, x + 4, y + 6, { width: col.w - 8, align: col.align, lineBreak: false });
        x += col.w;
      });
      y += 20;
    });

    if (y + 22 > pageBottom) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = drawHeader(28);
    }
    doc.rect(28, y, 786, 22).fill('#e2e8f0');
    let tx = 28;
    doc.font('Bold').fontSize(7.5);
    totalCells.forEach((cell, ci) => {
      const col = cols[ci];
      const txt = typeof cell === 'object' ? cell.text : String(cell);
      const color = typeof cell === 'object' ? cell.color : '#0f172a';
      doc.fillColor(color).text(txt, tx + 4, y + 7, { width: col.w - 8, align: col.align, lineBreak: false });
      tx += col.w;
    });
    return y + 32;
  };

  // Sold Shares table
  const soldCols = [
    { label: 'Company', w: 140, align: 'left' },
    { label: 'Account', w: 110, align: 'left' },
    { label: 'Shares', w: 56, align: 'right' },
    { label: 'Cost', w: 85, align: 'right' },
    { label: 'Net Recv.', w: 85, align: 'right' },
    { label: 'Charges', w: 75, align: 'right' },
    { label: 'Realised P/L', w: 105, align: 'right' },
    { label: '%', w: 60, align: 'right' },
    { label: 'Hold Days', w: 70, align: 'right' }
  ];
  const soldRowCells = data.soldShares.rows.map((r) => [
    r.company,
    r.accountName,
    String(r.sharesSold),
    formatINR(r.cost, false, sym),
    formatINR(r.netReceived, false, sym),
    formatINR(r.charges, false, sym),
    { text: formatINR(r.realisedPL, true, sym), color: r.realisedPL >= 0 ? '#15803d' : '#b91c1c' },
    `${r.realisedPLPct >= 0 ? '+' : ''}${r.realisedPLPct.toFixed(1)}%`,
    `${r.holdingDays}d`
  ]);
  const st = data.soldShares.totals;
  let nextY = drawTable(
    'Sold Shares (Realised Profit / Loss)',
    soldCols,
    soldRowCells,
    [
      'TOTAL',
      `${data.soldShares.rows.length} groups`,
      String(st.sharesSold),
      formatINR(st.cost, false, sym),
      formatINR(st.netReceived, false, sym),
      formatINR(st.charges, false, sym),
      { text: formatINR(st.realisedPL, true, sym), color: st.realisedPL >= 0 ? '#15803d' : '#b91c1c' },
      `${st.realisedPLPct >= 0 ? '+' : ''}${st.realisedPLPct.toFixed(1)}%`,
      ''
    ],
    106
  );

  // Current Holdings table
  const holdCols = [
    { label: 'Company', w: 130, align: 'left' },
    { label: 'Account', w: 105, align: 'left' },
    { label: 'Qty', w: 50, align: 'right' },
    { label: 'Avg Buy', w: 75, align: 'right' },
    { label: 'Price (As of)', w: 110, align: 'right' },
    { label: 'Invested', w: 85, align: 'right' },
    { label: 'Current Val', w: 85, align: 'right' },
    { label: 'Unrealised P/L', w: 96, align: 'right' },
    { label: '%', w: 50, align: 'right' }
  ];
  const holdRowCells = data.currentHoldings.rows.map((r) => [
    r.priceMissing ? `${r.company} *` : r.company,
    r.accountName,
    String(r.quantity),
    formatINR(r.avgBuyPrice, false, sym),
    r.priceMissing ? `${formatINR(r.currentPrice, false, sym)} (buy)` : `${formatINR(r.currentPrice, false, sym)} (${r.priceAsOf})`,
    formatINR(r.invested, false, sym),
    formatINR(r.currentValue, false, sym),
    { text: formatINR(r.unrealisedPL, true, sym), color: r.unrealisedPL >= 0 ? '#15803d' : '#b91c1c' },
    `${r.unrealisedPLPct >= 0 ? '+' : ''}${r.unrealisedPLPct.toFixed(1)}%`
  ]);
  const ht = data.currentHoldings.totals;
  drawTable(
    'Current Holdings (Unrealised Profit / Loss)',
    holdCols,
    holdRowCells,
    [
      'TOTAL',
      `${data.currentHoldings.rows.length} holdings`,
      String(ht.quantity),
      '',
      '',
      formatINR(ht.invested, false, sym),
      formatINR(ht.currentValue, false, sym),
      { text: formatINR(ht.unrealisedPL, true, sym), color: ht.unrealisedPL >= 0 ? '#15803d' : '#b91c1c' },
      `${ht.unrealisedPLPct >= 0 ? '+' : ''}${ht.unrealisedPLPct.toFixed(1)}%`
    ],
    nextY
  );

  doc.end();
  return await donePromise;
};

export const emailProfitLossReport = async (userId, { recipients = [], message = '', filters = {} } = {}) => {
  const user = await User.findById(userId).lean();
  if (!user) throw createHttpError(404, 'User not found');

  const cleanRecipients = (Array.isArray(recipients) && recipients.length > 0 ? recipients : [user.email])
    .map((e) => String(e || '').trim().toLowerCase())
    .filter(Boolean);

  if (cleanRecipients.length === 0 || cleanRecipients.length > 3) {
    throw createHttpError(400, 'Provide 1 to 3 valid recipient email addresses');
  }
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const r of cleanRecipients) {
    if (!emailRe.test(r)) throw createHttpError(400, `Invalid email address: ${r}`);
  }

  const summaryData = await getProfitLossSummary(userId, filters);
  const pdfBuffer = await generateProfitLossPdfBuffer(user, summaryData);
  const fileName = `Profit_Loss_Summary_${summaryData.filters.from}_to_${summaryData.filters.to}.pdf`;
  const safeMsg = String(message || '').replace(/[<>]/g, '').trim();

  await transporter.sendMail({
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: cleanRecipients.join(', '),
    subject: `Spendly Profit & Loss Summary (${summaryData.filters.from} to ${summaryData.filters.to})`,
    text: `${safeMsg ? `${safeMsg}\n\n` : ''}Attached is your Profit & Loss Summary (${summaryData.banner.result}: ₹${summaryData.banner.overallPL}).`,
    attachments: [{ filename: fileName, content: pdfBuffer }]
  });

  return { recipients: cleanRecipients, fileName };
};
