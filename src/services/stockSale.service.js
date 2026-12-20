import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import IpoApplication from '../models/IpoApplication.model.js';
import IpoLedgerEntry from '../models/IpoLedgerEntry.model.js';
import User from '../models/User.model.js';
import { transporter } from '../config/mailer.js';
import { LONG_TERM_HOLDING_DAYS } from '../config/stockConfig.js';
import { getEnrichedIpoAccounts, toPaise, fromPaise } from '../utils/accountBalance.js';
import { toIstDateString } from './stockAccount.service.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const isReplicaSetUnsupportedError = (err) => {
  const msg = String(err?.message || '');
  return (
    err?.code === 20 ||
    err?.originalError?.code === 20 ||
    /Transaction numbers are only allowed on a replica set|does not support retryable writes/i.test(msg)
  );
};

const runAtomically = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (err) {
    if (!isReplicaSetUnsupportedError(err)) throw err;
    return await work(null);
  } finally {
    await session.endSession();
  }
};

const withSession = (query, session) => (session ? query.session(session) : query);

const computeChargesAndNet = ({ sharesSold, sellPrice, totalCharges, chargesBreakdown, netAmountReceived }) => {
  const qty = Number(sharesSold);
  const price = Number(sellPrice);
  if (!Number.isInteger(qty) || qty < 1) {
    throw createHttpError(400, 'Shares to sell must be a positive integer');
  }
  if (!Number.isFinite(price) || price <= 0) {
    throw createHttpError(400, 'Sell price must be greater than 0');
  }

  const grossPaise = Math.round(qty * toPaise(price));

  const bd = {
    brokerage: Math.max(0, Number(chargesBreakdown?.brokerage) || 0),
    stt: Math.max(0, Number(chargesBreakdown?.stt) || 0),
    dpCharges: Math.max(0, Number(chargesBreakdown?.dpCharges) || 0),
    exchangeCharges: Math.max(0, Number(chargesBreakdown?.exchangeCharges) || 0),
    tax: Math.max(0, Number(chargesBreakdown?.tax) || 0)
  };
  const breakdownPaise =
    toPaise(bd.brokerage) +
    toPaise(bd.stt) +
    toPaise(bd.dpCharges) +
    toPaise(bd.exchangeCharges) +
    toPaise(bd.tax);

  let totalChargesPaise = 0;
  let netPaise = grossPaise;

  if (
    netAmountReceived !== undefined &&
    netAmountReceived !== null &&
    netAmountReceived !== '' &&
    Number.isFinite(Number(netAmountReceived))
  ) {
    netPaise = toPaise(Number(netAmountReceived));
    if (netPaise < 0 || netPaise > grossPaise) {
      throw createHttpError(400, 'Net amount received must be between 0 and gross sold value');
    }
    totalChargesPaise = grossPaise - netPaise;
  } else {
    totalChargesPaise = breakdownPaise > 0 ? breakdownPaise : toPaise(Number(totalCharges) || 0);
    if (totalChargesPaise < 0) {
      throw createHttpError(400, 'Charges cannot be negative');
    }
    if (totalChargesPaise > grossPaise) {
      throw createHttpError(400, 'Charges cannot exceed gross sold value');
    }
    netPaise = grossPaise - totalChargesPaise;
  }

  return {
    grossAmount: fromPaise(grossPaise),
    grossPaise,
    chargesBreakdown: {
      brokerage: fromPaise(toPaise(bd.brokerage)),
      stt: fromPaise(toPaise(bd.stt)),
      dpCharges: fromPaise(toPaise(bd.dpCharges)),
      exchangeCharges: fromPaise(toPaise(bd.exchangeCharges)),
      tax: fromPaise(toPaise(bd.tax))
    },
    totalCharges: fromPaise(totalChargesPaise),
    totalChargesPaise,
    netReceivable: fromPaise(netPaise),
    netPaise
  };
};

const validateSaleDate = (rawDate) => {
  const todayIst = toIstDateString(new Date());
  const saleDate = rawDate ? toIstDateString(rawDate) : todayIst;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate)) {
    throw createHttpError(400, 'Valid sale date is required');
  }
  if (saleDate > todayIst) {
    throw createHttpError(400, 'Sale date cannot be in the future');
  }
  return saleDate;
};

const allocateHoldingsForSale = async ({
  userId,
  accountId,
  companyName,
  sharesSold,
  allocationMethod = 'fifo',
  specificAllocations = [],
  saleDate,
  session
}) => {
  const escaped = companyName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const activeLots = await withSession(
    StockHolding.find({
      userId,
      accountId,
      status: 'holding',
      quantity: { $gt: 0 },
      stockName: { $regex: new RegExp(`^${escaped}$`, 'i') }
    }).sort({ purchaseDate: 1, createdAt: 1 }),
    session
  );

  const totalAvailable = activeLots.reduce((s, h) => s + (Number(h.quantity) || 0), 0);
  if (totalAvailable < sharesSold) {
    throw createHttpError(
      400,
      `Cannot sell ${sharesSold} shares of ${companyName}. Only ${totalAvailable} shares held in this account.`
    );
  }

  const plan = [];
  if (allocationMethod === 'specific' && Array.isArray(specificAllocations) && specificAllocations.length > 0) {
    const lotMap = new Map(activeLots.map((h) => [String(h._id), h]));
    let sumQty = 0;
    for (const item of specificAllocations) {
      const hid = String(item.holdingId || '');
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw createHttpError(400, 'Specific allocation quantity must be a positive integer');
      }
      const lot = lotMap.get(hid);
      if (!lot) {
        throw createHttpError(400, 'Selected purchase lot not found in this account');
      }
      if (qty > lot.quantity) {
        throw createHttpError(400, `Cannot sell ${qty} from a lot with only ${lot.quantity} shares`);
      }
      plan.push({ lot, takeQty: qty });
      sumQty += qty;
    }
    if (sumQty !== sharesSold) {
      throw createHttpError(400, `Specific purchase quantities (${sumQty}) must equal shares to sell (${sharesSold})`);
    }
  } else {
    let remaining = sharesSold;
    for (const lot of activeLots) {
      if (remaining <= 0) break;
      const takeQty = Math.min(remaining, Number(lot.quantity) || 0);
      if (takeQty > 0) {
        plan.push({ lot, takeQty });
        remaining -= takeQty;
      }
    }
  }

  const allocations = [];
  let totalCostPaise = 0;
  let weightedDaysSum = 0;

  for (const { lot, takeQty } of plan) {
    const lotQty = Number(lot.quantity) || 0;
    const lotInvestedPaise = toPaise(lot.investedAmount ?? lotQty * lot.buyPrice);
    // Proportional cost from lot (exact paise) so remaining investedAmount stays exact
    const takeCostPaise =
      takeQty === lotQty
        ? lotInvestedPaise
        : Math.round((lotInvestedPaise * takeQty) / lotQty);
    const newQty = lotQty - takeQty;
    const newInvestedPaise = Math.max(0, lotInvestedPaise - takeCostPaise);
    const newCurrentValue = fromPaise(newQty * toPaise(lot.currentPrice));

    // Atomic conditional update prevents concurrent overselling
    const updatedLot = await StockHolding.findOneAndUpdate(
      {
        _id: lot._id,
        userId,
        accountId,
        status: 'holding',
        quantity: { $gte: takeQty }
      },
      {
        $set: {
          quantity: newQty,
          investedAmount: fromPaise(newInvestedPaise),
          currentValue: newCurrentValue,
          status: newQty === 0 ? 'sold' : 'holding'
        }
      },
      { session, new: true }
    );

    if (!updatedLot) {
      throw createHttpError(
        409,
        `Concurrent update detected on ${companyName}. Please retry.`
      );
    }

    const purchaseDateStr = toIstDateString(lot.purchaseDate || lot.createdAt);
    const daysHeld = Math.max(0, dayjs(saleDate).diff(dayjs(purchaseDateStr), 'day'));
    weightedDaysSum += daysHeld * takeQty;
    totalCostPaise += takeCostPaise;

    allocations.push({
      holdingId: lot._id,
      quantity: takeQty,
      buyPrice: Number(lot.buyPrice) || 0,
      costAmount: fromPaise(takeCostPaise),
      purchaseDate: purchaseDateStr
    });
  }

  const holdingDays = sharesSold > 0 ? Math.round(weightedDaysSum / sharesSold) : 0;
  const termType = holdingDays >= LONG_TERM_HOLDING_DAYS ? 'Long term' : 'Short term';

  return {
    canonicalCompany: activeLots[0]?.stockName || companyName.trim(),
    allocations,
    totalCostPaise,
    costOfShares: fromPaise(totalCostPaise),
    holdingDays,
    termType,
    allocatedLots: plan.map((p) => p.lot)
  };
};

const restoreAllocationsToHoldings = async ({ userId, accountId, allocations, session }) => {
  for (const alloc of allocations || []) {
    const lot = await withSession(
      StockHolding.findOne({ _id: alloc.holdingId, userId, accountId }),
      session
    );
    if (!lot) {
      throw createHttpError(404, 'Original holding lot not found to restore shares');
    }
    const restoreQty = Number(alloc.quantity) || 0;
    const restoreCostPaise = toPaise(alloc.costAmount);
    const newQty = (Number(lot.quantity) || 0) + restoreQty;
    const newInvestedPaise = toPaise(lot.investedAmount) + restoreCostPaise;
    const newCurrentValue = fromPaise(newQty * toPaise(lot.currentPrice));

    await StockHolding.findOneAndUpdate(
      { _id: lot._id, userId },
      {
        $set: {
          quantity: newQty,
          investedAmount: fromPaise(newInvestedPaise),
          currentValue: newCurrentValue,
          status: 'holding'
        }
      },
      { session }
    );
  }
};

const buildSaleWarnings = async ({ userId, companyName, sellPrice, saleDate, allocatedLots, session }) => {
  const warnings = [];
  const normalizedCompany = companyName.trim().toLowerCase();

  const latestPrice = await withSession(
    StockPriceHistory.findOne({ user: userId, normalizedCompany }).sort({ date: -1 }).lean(),
    session
  );
  if (latestPrice && Number(latestPrice.price) > 0) {
    const diffRatio = Math.abs(Number(sellPrice) - Number(latestPrice.price)) / Number(latestPrice.price);
    if (diffRatio > 0.2) {
      const pct = Math.round(diffRatio * 100);
      warnings.push(
        `Sell price (₹${sellPrice}) differs by ${pct}% from last entered price (₹${latestPrice.price}).`
      );
    }
  }

  for (const lot of allocatedLots || []) {
    const purchaseDateStr = toIstDateString(lot.purchaseDate || lot.createdAt);
    if (saleDate < purchaseDateStr) {
      warnings.push(`Sell date (${saleDate}) is before purchase/allotment date (${purchaseDateStr}).`);
      break;
    }
  }

  const appIds = (allocatedLots || []).map((l) => l.ipoApplicationId).filter(Boolean);
  if (appIds.length > 0) {
    const app = await withSession(
      IpoApplication.findOne({ _id: { $in: appIds }, userId }).select('listingDate').lean(),
      session
    );
    if (app?.listingDate && /^\d{4}-\d{2}-\d{2}$/.test(app.listingDate) && saleDate < app.listingDate) {
      warnings.push(`Sell date (${saleDate}) is before IPO listing date (${app.listingDate}).`);
    }
  }

  return warnings;
};

export const createStockSale = async (userId, payload) => {
  const {
    accountId,
    companyName,
    sharesSold,
    sellPrice,
    saleDate: rawSaleDate,
    totalCharges,
    chargesBreakdown,
    netAmountReceived,
    allocationMethod = 'fifo',
    specificAllocations = [],
    notes = ''
  } = payload;

  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Valid account ID is required');
  }
  if (!companyName || typeof companyName !== 'string' || !companyName.trim()) {
    throw createHttpError(400, 'Company name is required');
  }

  const saleDate = validateSaleDate(rawSaleDate);
  const pricing = computeChargesAndNet({
    sharesSold,
    sellPrice,
    totalCharges,
    chargesBreakdown,
    netAmountReceived
  });

  return await runAtomically(async (session) => {
    const account = await withSession(IpoAccount.findOne({ _id: accountId, userId }), session);
    if (!account) {
      throw createHttpError(404, 'Account not found');
    }

    const alloc = await allocateHoldingsForSale({
      userId,
      accountId: account._id,
      companyName,
      sharesSold: Number(sharesSold),
      allocationMethod,
      specificAllocations,
      saleDate,
      session
    });

    const warnings = await buildSaleWarnings({
      userId,
      companyName: alloc.canonicalCompany,
      sellPrice: Number(sellPrice),
      saleDate,
      allocatedLots: alloc.allocatedLots,
      session
    });

    const realisedPaise = pricing.netPaise - alloc.totalCostPaise;
    const realisedPL = fromPaise(realisedPaise);
    const realisedPLPct =
      alloc.totalCostPaise > 0
        ? Math.round((realisedPaise / alloc.totalCostPaise) * 10000) / 100
        : 0;

    const saleDoc = new StockSale({
      userId,
      accountId: account._id,
      companyName: alloc.canonicalCompany,
      normalizedCompany: alloc.canonicalCompany.toLowerCase(),
      sharesSold: Number(sharesSold),
      sellPrice: Number(sellPrice),
      grossAmount: pricing.grossAmount,
      chargesBreakdown: pricing.chargesBreakdown,
      totalCharges: pricing.totalCharges,
      netReceivable: pricing.netReceivable,
      costOfShares: alloc.costOfShares,
      realisedPL,
      realisedPLPct,
      saleDate,
      holdingDays: alloc.holdingDays,
      termType: alloc.termType,
      allocationMethod: allocationMethod === 'specific' ? 'specific' : 'fifo',
      allocations: alloc.allocations,
      withdrawnAmount: 0,
      pendingAmount: pricing.netReceivable,
      status: 'pending',
      notes: String(notes || '').trim(),
      warnings,
      auditLog: [
        {
          action: 'created',
          byUserId: userId,
          at: new Date(),
          note: `Sold ${sharesSold} shares of ${alloc.canonicalCompany} @ ₹${sellPrice}`,
          oldValues: null,
          newValues: {
            sharesSold: Number(sharesSold),
            sellPrice: Number(sellPrice),
            totalCharges: pricing.totalCharges,
            netReceivable: pricing.netReceivable,
            saleDate
          }
        }
      ]
    });

    await saleDoc.save(session ? { session } : undefined);

    await IpoLedgerEntry.create(
      [
        {
          userId,
          accountId: account._id,
          saleId: saleDoc._id,
          ipoName: alloc.canonicalCompany,
          type: 'Shares sold',
          amount: pricing.netReceivable,
          lots: Number(sharesSold),
          note: `Sold ${sharesSold} shares @ ₹${sellPrice} (Net ₹${pricing.netReceivable}, pending withdrawal)`,
          entryDate: new Date(`${saleDate}T12:00:00+05:30`)
        }
      ],
      session ? { session } : undefined
    );

    const enrichedAccount = await getEnrichedIpoAccounts(userId, {
      accountId: account._id,
      session
    });

    return {
      sale: formatSaleDto(saleDoc, account),
      account: enrichedAccount,
      warnings
    };
  });
};

const formatSaleDto = (saleDoc, accountObj = null) => {
  const s = typeof saleDoc.toObject === 'function' ? saleDoc.toObject() : { ...saleDoc };
  const todayIst = toIstDateString(new Date());
  const pendingDays =
    s.status === 'withdrawn'
      ? 0
      : Math.max(0, dayjs(todayIst).diff(dayjs(s.saleDate), 'day'));

  return {
    ...s,
    id: String(s._id),
    accountId: String(s.accountId?._id || s.accountId),
    accountName: accountObj?.nickname || s.accountId?.nickname || '',
    brokerName: accountObj?.brokerName || s.accountId?.brokerName || '',
    pendingDays
  };
};

const resolveSalePeriodRange = (period = 'all', fromParam, toParam) => {
  const todayIst = toIstDateString(new Date());
  const today = dayjs(todayIst);
  if (period === 'this_month') {
    return { from: today.startOf('month').format('YYYY-MM-DD'), to: todayIst };
  }
  if (period === 'last_month') {
    const lm = today.subtract(1, 'month');
    return { from: lm.startOf('month').format('YYYY-MM-DD'), to: lm.endOf('month').format('YYYY-MM-DD') };
  }
  if (period === 'last_3_months') {
    return { from: today.subtract(2, 'month').startOf('month').format('YYYY-MM-DD'), to: todayIst };
  }
  if (period === 'this_fy') {
    const fyStartYear = today.month() >= 3 ? today.year() : today.year() - 1;
    return { from: `${fyStartYear}-04-01`, to: todayIst };
  }
  if (period === 'custom' && fromParam && toParam) {
    if (fromParam > toParam) throw createHttpError(400, 'From date cannot be after To date');
    return { from: fromParam, to: toParam };
  }
  return { from: null, to: null };
};

export const listStockSales = async (userId, query = {}) => {
  const { accountId, company, status, period = 'all', from, to } = query;

  const filter = { userId };
  if (accountId && accountId !== 'all') {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Invalid account ID');
    }
    const owned = await IpoAccount.findOne({ _id: accountId, userId }).select('_id').lean();
    if (!owned) throw createHttpError(404, 'Account not found');
    filter.accountId = owned._id;
  }
  if (company && company !== 'all') {
    filter.normalizedCompany = String(company).trim().toLowerCase();
  }
  if (status && status !== 'all') {
    filter.status = status;
  }

  const range = resolveSalePeriodRange(period, from, to);
  if (range.from && range.to) {
    filter.saleDate = { $gte: range.from, $lte: range.to };
  }

  const [sales, accounts] = await Promise.all([
    StockSale.find(filter).sort({ saleDate: -1, createdAt: -1 }).lean(),
    IpoAccount.find({ userId }).select('_id nickname brokerName').lean()
  ]);

  const accMap = new Map(accounts.map((a) => [String(a._id), a]));
  const items = sales.map((s) => formatSaleDto(s, accMap.get(String(s.accountId))));

  let pendingProceedsPaise = 0;
  let withdrawnSoFarPaise = 0;
  let totalRealisedPLPaise = 0;
  let totalGrossPaise = 0;
  let totalChargesPaise = 0;
  let totalNetPaise = 0;
  let totalCostPaise = 0;
  let totalShares = 0;
  let pendingCount = 0;

  for (const item of items) {
    pendingProceedsPaise += toPaise(item.pendingAmount);
    withdrawnSoFarPaise += toPaise(item.withdrawnAmount);
    totalRealisedPLPaise += toPaise(item.realisedPL);
    totalGrossPaise += toPaise(item.grossAmount);
    totalChargesPaise += toPaise(item.totalCharges);
    totalNetPaise += toPaise(item.netReceivable);
    totalCostPaise += toPaise(item.costOfShares);
    totalShares += Number(item.sharesSold) || 0;
    if (item.status === 'pending' || item.status === 'partly_withdrawn') {
      pendingCount += 1;
    }
  }

  return {
    items,
    summary: {
      pendingProceeds: fromPaise(pendingProceedsPaise),
      withdrawnSoFar: fromPaise(withdrawnSoFarPaise),
      totalRealisedPL: fromPaise(totalRealisedPLPaise),
      pendingCount,
      totalCount: items.length
    },
    totals: {
      sharesSold: totalShares,
      grossAmount: fromPaise(totalGrossPaise),
      totalCharges: fromPaise(totalChargesPaise),
      netReceivable: fromPaise(totalNetPaise),
      costOfShares: fromPaise(totalCostPaise),
      realisedPL: fromPaise(totalRealisedPLPaise),
      pendingAmount: fromPaise(pendingProceedsPaise),
      withdrawnAmount: fromPaise(withdrawnSoFarPaise)
    }
  };
};

export const editStockSale = async (userId, saleId, payload) => {
  if (!mongoose.Types.ObjectId.isValid(saleId)) {
    throw createHttpError(400, 'Invalid sale ID');
  }

  return await runAtomically(async (session) => {
    const sale = await withSession(StockSale.findOne({ _id: saleId, userId }), session);
    if (!sale) throw createHttpError(404, 'Sale record not found');

    if (sale.status === 'withdrawn') {
      throw createHttpError(
        400,
        'This sale is already fully withdrawn. Use "Reverse withdrawal" first before editing.'
      );
    }
    if (sale.isLegacyMigrated) {
      throw createHttpError(400, 'Legacy migrated sales cannot be edited directly.');
    }

    const oldSnapshot = {
      sharesSold: sale.sharesSold,
      sellPrice: sale.sellPrice,
      totalCharges: sale.totalCharges,
      netReceivable: sale.netReceivable,
      saleDate: sale.saleDate,
      notes: sale.notes
    };

    const nextShares = payload.sharesSold !== undefined ? Number(payload.sharesSold) : sale.sharesSold;
    const nextSellPrice = payload.sellPrice !== undefined ? Number(payload.sellPrice) : sale.sellPrice;
    const nextSaleDate = payload.saleDate !== undefined ? validateSaleDate(payload.saleDate) : sale.saleDate;
    const nextNotes = payload.notes !== undefined ? String(payload.notes || '').trim() : sale.notes;

    const pricing = computeChargesAndNet({
      sharesSold: nextShares,
      sellPrice: nextSellPrice,
      totalCharges: payload.totalCharges !== undefined ? payload.totalCharges : sale.totalCharges,
      chargesBreakdown: payload.chargesBreakdown !== undefined ? payload.chargesBreakdown : sale.chargesBreakdown,
      netAmountReceived: payload.netAmountReceived
    });

    const withdrawnPaise = toPaise(sale.withdrawnAmount);
    if (pricing.netPaise < withdrawnPaise) {
      throw createHttpError(
        400,
        `Net receivable (₹${pricing.netReceivable}) cannot be less than already withdrawn amount (₹${sale.withdrawnAmount}).`
      );
    }

    let allocations = sale.allocations;
    let totalCostPaise = toPaise(sale.costOfShares);
    let holdingDays = sale.holdingDays;
    let termType = sale.termType;
    let allocatedLots = [];

    if (nextShares !== sale.sharesSold || payload.allocationMethod === 'specific') {
      await restoreAllocationsToHoldings({
        userId,
        accountId: sale.accountId,
        allocations: sale.allocations,
        session
      });
      const realloc = await allocateHoldingsForSale({
        userId,
        accountId: sale.accountId,
        companyName: sale.companyName,
        sharesSold: nextShares,
        allocationMethod: payload.allocationMethod || sale.allocationMethod,
        specificAllocations: payload.specificAllocations || [],
        saleDate: nextSaleDate,
        session
      });
      allocations = realloc.allocations;
      totalCostPaise = realloc.totalCostPaise;
      holdingDays = realloc.holdingDays;
      termType = realloc.termType;
      allocatedLots = realloc.allocatedLots;
    }

    const warnings = await buildSaleWarnings({
      userId,
      companyName: sale.companyName,
      sellPrice: nextSellPrice,
      saleDate: nextSaleDate,
      allocatedLots,
      session
    });

    const realisedPaise = pricing.netPaise - totalCostPaise;
    const pendingPaise = pricing.netPaise - withdrawnPaise;

    sale.sharesSold = nextShares;
    sale.sellPrice = nextSellPrice;
    sale.grossAmount = pricing.grossAmount;
    sale.chargesBreakdown = pricing.chargesBreakdown;
    sale.totalCharges = pricing.totalCharges;
    sale.netReceivable = pricing.netReceivable;
    sale.costOfShares = fromPaise(totalCostPaise);
    sale.realisedPL = fromPaise(realisedPaise);
    sale.realisedPLPct =
      totalCostPaise > 0 ? Math.round((realisedPaise / totalCostPaise) * 10000) / 100 : 0;
    sale.saleDate = nextSaleDate;
    sale.holdingDays = holdingDays;
    sale.termType = termType;
    sale.allocations = allocations;
    sale.pendingAmount = fromPaise(pendingPaise);
    sale.status =
      pendingPaise === 0 ? 'withdrawn' : withdrawnPaise > 0 ? 'partly_withdrawn' : 'pending';
    sale.notes = nextNotes;
    sale.warnings = warnings;
    sale.auditLog.push({
      action: 'edited',
      byUserId: userId,
      at: new Date(),
      note: 'Sale details updated',
      oldValues: oldSnapshot,
      newValues: {
        sharesSold: nextShares,
        sellPrice: nextSellPrice,
        totalCharges: pricing.totalCharges,
        netReceivable: pricing.netReceivable,
        saleDate: nextSaleDate,
        notes: nextNotes
      }
    });

    await sale.save(session ? { session } : undefined);
    const account = await withSession(IpoAccount.findOne({ _id: sale.accountId, userId }).lean(), session);

    return {
      sale: formatSaleDto(sale, account),
      warnings
    };
  });
};

export const withdrawSaleProceeds = async (userId, saleId, payload = {}) => {
  if (!mongoose.Types.ObjectId.isValid(saleId)) {
    throw createHttpError(400, 'Invalid sale ID');
  }

  const withdrawDate = validateSaleDate(payload.date);
  const notes = String(payload.notes || '').trim();
  const idempotencyKey = payload.idempotencyKey ? String(payload.idempotencyKey).trim() : null;

  return await runAtomically(async (session) => {
    const sale = await withSession(StockSale.findOne({ _id: saleId, userId }), session);
    if (!sale) throw createHttpError(404, 'Sale record not found');

    if (idempotencyKey && sale.withdrawals.some((w) => w.idempotencyKey === idempotencyKey)) {
      const account = await getEnrichedIpoAccounts(userId, { accountId: sale.accountId, session });
      return { sale: formatSaleDto(sale, account), account, idempotentHit: true };
    }

    const pendingPaise = toPaise(sale.pendingAmount);
    if (pendingPaise <= 0 || sale.status === 'withdrawn') {
      throw createHttpError(400, 'No pending proceeds left to withdraw for this sale');
    }

    const requestedPaise =
      payload.amount !== undefined && payload.amount !== null && payload.amount !== ''
        ? toPaise(Number(payload.amount))
        : pendingPaise;

    if (!Number.isFinite(requestedPaise) || requestedPaise <= 0) {
      throw createHttpError(400, 'Withdrawal amount must be greater than 0');
    }
    if (requestedPaise > pendingPaise) {
      throw createHttpError(
        400,
        `Cannot withdraw ₹${fromPaise(requestedPaise)}. Only ₹${fromPaise(pendingPaise)} is pending.`
      );
    }

    const newPendingPaise = pendingPaise - requestedPaise;
    const newWithdrawnPaise = toPaise(sale.withdrawnAmount) + requestedPaise;
    const newStatus = newPendingPaise === 0 ? 'withdrawn' : 'partly_withdrawn';
    const withdrawAmount = fromPaise(requestedPaise);

    // Atomic conditional update prevents concurrent double-withdrawal
    const updatedSale = await StockSale.findOneAndUpdate(
      {
        _id: sale._id,
        userId,
        pendingAmount: { $gte: withdrawAmount }
      },
      {
        $set: {
          withdrawnAmount: fromPaise(newWithdrawnPaise),
          pendingAmount: fromPaise(newPendingPaise),
          status: newStatus
        },
        $push: {
          withdrawals: {
            amount: withdrawAmount,
            date: withdrawDate,
            notes,
            withdrawnAt: new Date(),
            idempotencyKey
          },
          auditLog: {
            action: 'withdrawn',
            byUserId: userId,
            at: new Date(),
            note: `Withdrew ₹${withdrawAmount} to account`,
            oldValues: { withdrawnAmount: sale.withdrawnAmount, pendingAmount: sale.pendingAmount, status: sale.status },
            newValues: {
              withdrawnAmount: fromPaise(newWithdrawnPaise),
              pendingAmount: fromPaise(newPendingPaise),
              status: newStatus
            }
          }
        }
      },
      { session, new: true }
    );

    if (!updatedSale) {
      throw createHttpError(409, 'Withdrawal already processed or concurrent update occurred');
    }

    const accountDoc = await withSession(
      IpoAccount.findOne({ _id: sale.accountId, userId }),
      session
    );
    if (!accountDoc) throw createHttpError(404, 'Account not found');

    accountDoc.balance = fromPaise(toPaise(accountDoc.balance) + requestedPaise);
    await accountDoc.save(session ? { session } : undefined);

    await IpoLedgerEntry.create(
      [
        {
          userId,
          accountId: accountDoc._id,
          saleId: sale._id,
          ipoName: sale.companyName,
          type: 'Sale proceeds withdrawn',
          amount: withdrawAmount,
          lots: sale.sharesSold,
          note: notes || `Withdrew sale proceeds for ${sale.companyName} (${sale.saleDate})`,
          entryDate: new Date(`${withdrawDate}T12:00:00+05:30`)
        }
      ],
      session ? { session } : undefined
    );

    const enrichedAccount = await getEnrichedIpoAccounts(userId, {
      accountId: accountDoc._id,
      session
    });

    return {
      sale: formatSaleDto(updatedSale, enrichedAccount),
      account: enrichedAccount
    };
  });
};

export const bulkWithdrawSaleProceeds = async (userId, { saleIds = [], date, notes = '' }) => {
  if (!Array.isArray(saleIds) || saleIds.length === 0) {
    throw createHttpError(400, 'Select at least one pending sale to withdraw');
  }

  const results = [];
  for (const id of saleIds) {
    const res = await withdrawSaleProceeds(userId, id, { date, notes });
    results.push(res.sale);
  }
  return { withdrawnCount: results.length, sales: results };
};

export const reverseSaleWithdrawal = async (userId, saleId, { withdrawalId = null, note = '' } = {}) => {
  if (!mongoose.Types.ObjectId.isValid(saleId)) {
    throw createHttpError(400, 'Invalid sale ID');
  }

  return await runAtomically(async (session) => {
    const sale = await withSession(StockSale.findOne({ _id: saleId, userId }), session);
    if (!sale) throw createHttpError(404, 'Sale record not found');

    const withdrawnPaise = toPaise(sale.withdrawnAmount);
    if (withdrawnPaise <= 0) {
      throw createHttpError(400, 'This sale has no withdrawn proceeds to reverse');
    }

    let reversePaise = withdrawnPaise;
    let remainingWithdrawals = [];

    if (withdrawalId) {
      const target = sale.withdrawals.find((w) => String(w._id) === String(withdrawalId));
      if (!target) throw createHttpError(404, 'Withdrawal entry not found');
      reversePaise = toPaise(target.amount);
      remainingWithdrawals = sale.withdrawals.filter((w) => String(w._id) !== String(withdrawalId));
    }

    const reverseAmount = fromPaise(reversePaise);
    const accountDoc = await withSession(
      IpoAccount.findOne({ _id: sale.accountId, userId }),
      session
    );
    if (!accountDoc) throw createHttpError(404, 'Account not found');

    const currentBalancePaise = toPaise(accountDoc.balance);
    if (currentBalancePaise < reversePaise) {
      throw createHttpError(
        400,
        `Cannot reverse ₹${reverseAmount}: ${accountDoc.nickname} balance (₹${fromPaise(currentBalancePaise)}) would become negative.`
      );
    }

    accountDoc.balance = fromPaise(currentBalancePaise - reversePaise);
    await accountDoc.save(session ? { session } : undefined);

    const newWithdrawnPaise = Math.max(0, withdrawnPaise - reversePaise);
    const newPendingPaise = toPaise(sale.netReceivable) - newWithdrawnPaise;
    const newStatus =
      newWithdrawnPaise === 0 ? 'pending' : newPendingPaise > 0 ? 'partly_withdrawn' : 'withdrawn';

    const oldSnapshot = {
      withdrawnAmount: sale.withdrawnAmount,
      pendingAmount: sale.pendingAmount,
      status: sale.status
    };

    sale.withdrawnAmount = fromPaise(newWithdrawnPaise);
    sale.pendingAmount = fromPaise(newPendingPaise);
    sale.status = newStatus;
    sale.withdrawals = remainingWithdrawals;
    sale.auditLog.push({
      action: 'withdrawal_reversed',
      byUserId: userId,
      at: new Date(),
      note: note || `Reversed withdrawal of ₹${reverseAmount}`,
      oldValues: oldSnapshot,
      newValues: {
        withdrawnAmount: sale.withdrawnAmount,
        pendingAmount: sale.pendingAmount,
        status: newStatus
      }
    });

    await sale.save(session ? { session } : undefined);

    await IpoLedgerEntry.create(
      [
        {
          userId,
          accountId: accountDoc._id,
          saleId: sale._id,
          ipoName: sale.companyName,
          type: 'Sale withdrawal reversed',
          amount: reverseAmount,
          lots: sale.sharesSold,
          note: note || `Reversed withdrawal of ₹${reverseAmount} for ${sale.companyName}`,
          entryDate: new Date()
        }
      ],
      session ? { session } : undefined
    );

    const enrichedAccount = await getEnrichedIpoAccounts(userId, {
      accountId: accountDoc._id,
      session
    });

    return {
      sale: formatSaleDto(sale, enrichedAccount),
      account: enrichedAccount
    };
  });
};

export const deleteStockSale = async (userId, saleId) => {
  if (!mongoose.Types.ObjectId.isValid(saleId)) {
    throw createHttpError(400, 'Invalid sale ID');
  }

  return await runAtomically(async (session) => {
    const sale = await withSession(StockSale.findOne({ _id: saleId, userId }), session);
    if (!sale) throw createHttpError(404, 'Sale record not found');

    if (toPaise(sale.withdrawnAmount) > 0) {
      throw createHttpError(
        400,
        'Cannot undo/delete a sale that has withdrawn proceeds. Reverse the withdrawal first.'
      );
    }

    if (!sale.isLegacyMigrated && Array.isArray(sale.allocations) && sale.allocations.length > 0) {
      await restoreAllocationsToHoldings({
        userId,
        accountId: sale.accountId,
        allocations: sale.allocations,
        session
      });
    }

    await IpoLedgerEntry.deleteMany({ userId, saleId: sale._id }, session ? { session } : undefined);
    await StockSale.deleteOne({ _id: sale._id, userId }, session ? { session } : undefined);

    return { deleted: true, saleId: String(sale._id) };
  });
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

export const generateSoldSharesPdfBuffer = async (user, salesReport) => {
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

  doc.font('Bold').fontSize(15).fillColor('#00236f').text('Sold Shares & Proceeds Report', 28, 26);
  doc
    .font('Regular')
    .fontSize(9)
    .fillColor('#555555')
    .text(
      `Generated on ${dayjs().format('DD MMM YYYY')} | Account holder: ${user?.name || user?.email || 'User'}`,
      28,
      46
    );

  // Summary strip
  const s = salesReport.summary;
  const cardW = 185;
  const cards = [
    { label: 'Pending Proceeds', val: formatINR(s.pendingProceeds, false, sym), color: '#b45309' },
    { label: 'Withdrawn So Far', val: formatINR(s.withdrawnSoFar, false, sym), color: '#15803d' },
    { label: 'Total Realised P/L', val: formatINR(s.totalRealisedPL, true, sym), color: s.totalRealisedPL >= 0 ? '#15803d' : '#b91c1c' },
    { label: 'Pending Sales', val: `${s.pendingCount} of ${s.totalCount}`, color: '#00236f' }
  ];
  cards.forEach((c, idx) => {
    const x = 28 + idx * (cardW + 14);
    doc.rect(x, 66, cardW, 42).fillAndStroke('#f8fafc', '#e2e8f0');
    doc.font('Regular').fontSize(7.5).fillColor('#64748b').text(c.label, x + 8, 72);
    doc.font('Bold').fontSize(11).fillColor(c.color).text(c.val, x + 8, 86);
  });

  const cols = [
    { label: 'Sale Date', w: 62, align: 'left' },
    { label: 'Company', w: 112, align: 'left' },
    { label: 'Account', w: 96, align: 'left' },
    { label: 'Qty', w: 36, align: 'right' },
    { label: 'Price', w: 56, align: 'right' },
    { label: 'Gross', w: 70, align: 'right' },
    { label: 'Charges', w: 58, align: 'right' },
    { label: 'Net Recv.', w: 72, align: 'right' },
    { label: 'Cost', w: 68, align: 'right' },
    { label: 'Realised P/L', w: 76, align: 'right' },
    { label: 'Status', w: 80, align: 'left' }
  ];

  const drawHeader = (yPos) => {
    let x = 28;
    doc.rect(28, yPos, 786, 22).fill('#00236f');
    doc.font('Bold').fontSize(7.5).fillColor('#ffffff');
    cols.forEach((col) => {
      doc.text(col.label, x + 4, yPos + 7, { width: col.w - 8, align: col.align });
      x += col.w;
    });
    return yPos + 22;
  };

  let y = drawHeader(120);
  const pageBottom = doc.page.height - 36;

  salesReport.items.forEach((row, idx) => {
    if (y + 20 > pageBottom) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = drawHeader(28);
    }
    if (idx % 2 === 1) {
      doc.rect(28, y, 786, 20).fill('#f8fafc');
    }
    const vals = [
      dayjs(row.saleDate).format('DD MMM YY'),
      row.companyName,
      row.accountName || '-',
      String(row.sharesSold),
      formatINR(row.sellPrice, false, sym),
      formatINR(row.grossAmount, false, sym),
      formatINR(row.totalCharges, false, sym),
      formatINR(row.netReceivable, false, sym),
      formatINR(row.costOfShares, false, sym),
      { text: formatINR(row.realisedPL, true, sym), color: row.realisedPL >= 0 ? '#15803d' : '#b91c1c' },
      row.status === 'withdrawn' ? 'Withdrawn' : row.status === 'partly_withdrawn' ? 'Partly withdrawn' : 'Pending'
    ];
    let x = 28;
    doc.font('Regular').fontSize(7.2);
    vals.forEach((v, cIdx) => {
      const col = cols[cIdx];
      const txt = typeof v === 'object' ? v.text : v;
      const color = typeof v === 'object' ? v.color : '#1e293b';
      doc.fillColor(color).text(txt, x + 4, y + 6, { width: col.w - 8, align: col.align, lineBreak: false });
      x += col.w;
    });
    y += 20;
  });

  // Total row
  if (y + 22 > pageBottom) {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
    y = drawHeader(28);
  }
  const t = salesReport.totals;
  doc.rect(28, y, 786, 22).fill('#e2e8f0');
  const totVals = [
    'TOTAL',
    `${salesReport.items.length} sales`,
    '',
    String(t.sharesSold),
    '',
    formatINR(t.grossAmount, false, sym),
    formatINR(t.totalCharges, false, sym),
    formatINR(t.netReceivable, false, sym),
    formatINR(t.costOfShares, false, sym),
    formatINR(t.realisedPL, true, sym),
    ''
  ];
  let x = 28;
  doc.font('Bold').fontSize(7.5).fillColor('#0f172a');
  totVals.forEach((txt, cIdx) => {
    const col = cols[cIdx];
    doc.text(txt, x + 4, y + 7, { width: col.w - 8, align: col.align, lineBreak: false });
    x += col.w;
  });

  doc.end();
  return await donePromise;
};

export const emailSoldSharesReport = async (userId, { recipients = [], message = '', filters = {} } = {}) => {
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

  const report = await listStockSales(userId, filters);
  const pdfBuffer = await generateSoldSharesPdfBuffer(user, report);
  const dateTag = dayjs().format('YYYY-MM-DD');
  const fileName = `Sold_Shares_Report_${dateTag}.pdf`;

  const safeMsg = String(message || '').replace(/[<>]/g, '').trim();
  await transporter.sendMail({
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: cleanRecipients.join(', '),
    subject: `Spendly Sold Shares & Proceeds Report (${dateTag})`,
    text: `${safeMsg ? `${safeMsg}\n\n` : ''}Attached is your Sold Shares & Proceeds Report (${report.items.length} sales, Pending: ₹${report.summary.pendingProceeds}).`,
    attachments: [{ filename: fileName, content: pdfBuffer }]
  });

  return { recipients: cleanRecipients, fileName };
};
