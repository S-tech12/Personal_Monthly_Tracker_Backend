import mongoose from 'mongoose';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import DailyReturn from '../models/DailyReturn.model.js';
import Expense from '../models/Expense.model.js';
import { getEnrichedIpoAccounts } from '../utils/accountBalance.js';
import {
  getIstMarketWindowInfo,
  fetchTejhqClosingPrice,
  fetchTejhqLatestPreviousClosingPrice,
  shiftIsoDateDays,
  MARKET_HOURS_RESTRICTED_MESSAGE,
  DATA_NOT_AVAILABLE_MESSAGE
} from './tejhq.service.js';

const normalizeSymbolAndExchange = (rawSymbol, rawExchange, { required = false } = {}) => {
  const symbol = typeof rawSymbol === 'string' ? rawSymbol.trim().toUpperCase() : '';
  const exchange = typeof rawExchange === 'string' ? rawExchange.trim().toUpperCase() : '';

  if (required && !symbol) {
    throw createHttpError(400, 'Stock Symbol is required (e.g. RELIANCE, TCS, AONESTEELS)');
  }
  if (symbol && !/^[A-Z0-9][A-Z0-9._&-]{0,24}$/.test(symbol)) {
    throw createHttpError(400, 'Stock Symbol can only contain letters, numbers, ., _, &, or -');
  }
  if (required && !exchange) {
    throw createHttpError(400, 'Stock Exchange is required (NSE or BSE)');
  }
  if (exchange && exchange !== 'NSE' && exchange !== 'BSE') {
    throw createHttpError(400, 'Stock Exchange must be NSE or BSE');
  }

  return { symbol, exchange };
};

const serializeHolding = (h, latestPriceDateMap = null) => {
  const norm = String(h.stockName || '').trim().toLowerCase();
  return {
    ...h,
    id: String(h._id),
    accountId: String(h.accountId),
    symbol: String(h.symbol || h.tradingSymbol || '').trim().toUpperCase(),
    exchange: h.exchange ? String(h.exchange).trim().toUpperCase() : '',
    latestPriceDate: latestPriceDateMap ? latestPriceDateMap.get(norm) || null : null
  };
};

const buildLatestPriceDateMap = async (userId) => {
  const rows = await StockPriceHistory.find({ user: userId })
    .select('normalizedCompany date')
    .sort({ date: -1 })
    .lean();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.normalizedCompany)) {
      map.set(r.normalizedCompany, r.date);
    }
  }
  return map;
};

export const toIstDateString = (dateInput = new Date()) => {
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
  if (Number.isNaN(dt.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(dt);
};

export const upsertStockPriceHistory = async (userId, company, dateInput, price) => {
  const cleanCompany = typeof company === 'string' ? company.trim() : '';
  if (!cleanCompany) throw createHttpError(400, 'Company name is required');
  const numPrice = Number(price);
  if (!Number.isFinite(numPrice) || numPrice < 0) {
    throw createHttpError(400, 'Price must be 0 or greater');
  }

  const dateStr = toIstDateString(dateInput);
  const normalizedCompany = cleanCompany.toLowerCase();

  const record = await StockPriceHistory.findOneAndUpdate(
    { user: userId, normalizedCompany, date: dateStr },
    { $set: { company: cleanCompany, price: numPrice } },
    { upsert: true, returnDocument: 'after', runValidators: true }
  );

  // Sync currentPrice on active holdings from the latest price history record
  const latest = await StockPriceHistory.findOne({ user: userId, normalizedCompany })
    .sort({ date: -1 })
    .lean();

  if (latest) {
    const activeHoldings = await StockHolding.find({
      userId,
      status: 'holding',
      stockName: { $regex: new RegExp(`^${cleanCompany.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    });
    for (const h of activeHoldings) {
      h.currentPrice = latest.price;
      h.currentValue = h.quantity * latest.price;
      await h.save();
    }
  }

  return record;
};

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const computeTotals = (holdings) => {
  const totalInvested = holdings.reduce((sum, h) => sum + (Number(h.investedAmount) || 0), 0);
  const totalReturns = holdings.reduce((sum, h) => sum + (Number(h.currentValue) || 0), 0);
  const netProfit = totalReturns - totalInvested;
  const profitPct = totalInvested > 0 ? (netProfit / totalInvested) * 100 : 0;

  return {
    totalInvested,
    totalReturns,
    netProfit,
    profitPct,
    holdingsCount: holdings.length
  };
};

export const getStockAccountsSummary = async (userId) => {
  const [accounts, holdings, latestPriceDateMap] = await Promise.all([
    getEnrichedIpoAccounts(userId),
    StockHolding.find({ userId, status: 'holding', quantity: { $gt: 0 } }).sort({ purchaseDate: -1, createdAt: -1 }).lean(),
    buildLatestPriceDateMap(userId)
  ]);

  return accounts.map((acc) => {
    const accId = String(acc._id);
    const accHoldings = holdings.filter((h) => String(h.accountId) === accId);
    const metrics = computeTotals(accHoldings);

    return {
      id: accId,
      _id: acc._id,
      nickname: acc.nickname,
      brokerName: acc.brokerName,
      balance: acc.totalBalance,
      totalBalance: acc.totalBalance,
      blockedAmount: acc.blockedAmount,
      freeAmount: acc.freeAmount,
      pendingProceeds: acc.pendingProceeds || 0,
      lastVerifiedAt: acc.lastVerifiedAt,
      ...metrics,
      holdings: accHoldings.map((h) => serializeHolding(h, latestPriceDateMap))
    };
  });
};

export const getStockAccountDetail = async (userId, accountId) => {
  if (!mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Invalid account ID');
  }

  const account = await getEnrichedIpoAccounts(userId, { accountId });
  if (!account) {
    throw createHttpError(404, 'Account not found');
  }

  const [holdings, latestPriceDateMap] = await Promise.all([
    StockHolding.find({ userId, accountId, status: 'holding', quantity: { $gt: 0 } })
      .sort({ purchaseDate: -1, createdAt: -1 })
      .lean(),
    buildLatestPriceDateMap(userId)
  ]);

  const metrics = computeTotals(holdings);

  return {
    id: String(account._id),
    _id: account._id,
    nickname: account.nickname,
    brokerName: account.brokerName,
    balance: account.totalBalance,
    totalBalance: account.totalBalance,
    blockedAmount: account.blockedAmount,
    freeAmount: account.freeAmount,
    pendingProceeds: account.pendingProceeds || 0,
    lastVerifiedAt: account.lastVerifiedAt,
    ...metrics,
    holdings: holdings.map((h) => serializeHolding(h, latestPriceDateMap))
  };
};

export const createStockHolding = async (userId, data) => {
  const { accountId, stockName, symbol: rawSymbol, tradingSymbol: legacySymbol, exchange: rawExchange, quantity, buyPrice, currentPrice, status, notes, date, purchaseDate } = data;

  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Valid account ID is required');
  }

  const account = await IpoAccount.findOne({ _id: accountId, userId });
  if (!account) {
    throw createHttpError(404, 'Account not found');
  }

  const qty = Number(quantity);
  const buy = Number(buyPrice);
  const curr = Number(currentPrice ?? buyPrice);

  if (!stockName || typeof stockName !== 'string' || !stockName.trim()) {
    throw createHttpError(400, 'Stock name is required');
  }
  if (!Number.isFinite(qty) || qty < 1) {
    throw createHttpError(400, 'Quantity must be at least 1');
  }
  if (!Number.isFinite(buy) || buy < 0) {
    throw createHttpError(400, 'Buy price must be 0 or greater');
  }
  if (!Number.isFinite(curr) || curr < 0) {
    throw createHttpError(400, 'Current price must be 0 or greater');
  }

  const rawDate = date || purchaseDate;
  let parsedDate = new Date();
  if (rawDate) {
    parsedDate = new Date(rawDate);
    if (Number.isNaN(parsedDate.getTime())) {
      throw createHttpError(400, 'Valid date is required');
    }
  }

  const { symbol, exchange } = normalizeSymbolAndExchange(
    rawSymbol !== undefined ? rawSymbol : legacySymbol,
    rawExchange,
    { required: true }
  );

  const holding = await StockHolding.create({
    userId,
    accountId,
    stockName: stockName.trim(),
    symbol,
    exchange,
    quantity: qty,
    buyPrice: buy,
    currentPrice: curr,
    investedAmount: qty * buy,
    currentValue: qty * curr,
    status: status === 'sold' ? 'sold' : 'holding',
    purchaseDate: parsedDate,
    notes: typeof notes === 'string' ? notes.trim() : ''
  });

  if (currentPrice !== undefined && currentPrice !== '' && Number.isFinite(curr) && curr >= 0) {
    await upsertStockPriceHistory(userId, stockName.trim(), data.priceDate || new Date(), curr);
  }

  return holding;
};

export const updateStockHolding = async (userId, holdingId, updates) => {
  if (!mongoose.Types.ObjectId.isValid(holdingId)) {
    throw createHttpError(400, 'Invalid holding ID');
  }

  const existing = await StockHolding.findOne({ _id: holdingId, userId });
  if (!existing) {
    throw createHttpError(404, 'Stock holding not found');
  }

  if (updates.stockName !== undefined) {
    if (typeof updates.stockName !== 'string' || !updates.stockName.trim()) {
      throw createHttpError(400, 'Stock name cannot be empty');
    }
    existing.stockName = updates.stockName.trim();
  }
  const rawNextSymbol =
    updates.symbol !== undefined
      ? updates.symbol
      : updates.tradingSymbol !== undefined
        ? updates.tradingSymbol
        : existing.symbol || existing.tradingSymbol;
  const rawNextExchange =
    updates.exchange !== undefined ? updates.exchange : existing.exchange;
  const normalized = normalizeSymbolAndExchange(rawNextSymbol, rawNextExchange, {
    required: true
  });
  existing.symbol = normalized.symbol;
  existing.exchange = normalized.exchange;
  if (updates.quantity !== undefined) {
    const qty = Number(updates.quantity);
    if (!Number.isFinite(qty) || qty < 1) {
      throw createHttpError(400, 'Quantity must be at least 1');
    }
    existing.quantity = qty;
  }
  if (updates.buyPrice !== undefined) {
    const buy = Number(updates.buyPrice);
    if (!Number.isFinite(buy) || buy < 0) {
      throw createHttpError(400, 'Buy price must be 0 or greater');
    }
    existing.buyPrice = buy;
  }
  if (updates.currentPrice !== undefined) {
    const curr = Number(updates.currentPrice);
    if (!Number.isFinite(curr) || curr < 0) {
      throw createHttpError(400, 'Current price must be 0 or greater');
    }
    existing.currentPrice = curr;
  }
  if (updates.status !== undefined) {
    existing.status = updates.status === 'sold' ? 'sold' : 'holding';
  }
  if (updates.notes !== undefined) {
    existing.notes = String(updates.notes).trim();
  }
  const rawDate = updates.date ?? updates.purchaseDate;
  if (rawDate !== undefined && rawDate !== '') {
    const parsedDate = new Date(rawDate);
    if (Number.isNaN(parsedDate.getTime())) {
      throw createHttpError(400, 'Valid date is required');
    }
    existing.purchaseDate = parsedDate;
  }

  existing.investedAmount = existing.quantity * existing.buyPrice;
  existing.currentValue = existing.quantity * existing.currentPrice;

  const saved = await existing.save();
  if (updates.currentPrice !== undefined) {
    await upsertStockPriceHistory(
      userId,
      existing.stockName,
      updates.priceDate || new Date(),
      existing.currentPrice
    );
  }
  return saved;
};

export const deleteStockHolding = async (userId, holdingId) => {
  if (!mongoose.Types.ObjectId.isValid(holdingId)) {
    throw createHttpError(400, 'Invalid holding ID');
  }
  return await StockHolding.findOneAndDelete({ _id: holdingId, userId });
};

/**
 * Withdraws or adds money on an account for a stock trade (companyName, shares, price)
 * and updates both the account balance and the account's stock holdings.
 */
export const recordStockTransaction = async (userId, payload) => {
  const { accountId, action, companyName, shares, price, date } = payload;

  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Valid account is required');
  }
  if (action !== 'withdraw' && action !== 'add') {
    throw createHttpError(400, 'Action must be either withdraw or add');
  }
  if (!companyName || typeof companyName !== 'string' || !companyName.trim()) {
    throw createHttpError(400, 'Company name is required');
  }

  const qty = Number(shares);
  const unitPrice = Number(price);
  if (!Number.isFinite(qty) || qty < 1) {
    throw createHttpError(400, 'Shares must be at least 1');
  }
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw createHttpError(400, 'Price must be a positive number');
  }

  const account = await IpoAccount.findOne({ _id: accountId, userId });
  if (!account) {
    throw createHttpError(404, 'Account not found');
  }

  const trimmedCompany = companyName.trim();
  const escapedName = trimmedCompany.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const totalAmount = qty * unitPrice;
  const warnings = [];

  let txDate = new Date();
  if (date) {
    txDate = new Date(date);
    if (Number.isNaN(txDate.getTime())) {
      throw createHttpError(400, 'Valid date is required');
    }
  }

  const existingHolding = await StockHolding.findOne({
    userId,
    accountId,
    status: 'holding',
    stockName: { $regex: new RegExp(`^${escapedName}$`, 'i') }
  }).sort({ createdAt: -1 });

  if (action === 'add') {
    account.balance = account.balance + totalAmount;
    await account.save();

    let holding;
    if (existingHolding) {
      const newQty = existingHolding.quantity + qty;
      const newInvested = existingHolding.investedAmount + totalAmount;
      existingHolding.quantity = newQty;
      existingHolding.investedAmount = newInvested;
      existingHolding.buyPrice = newQty > 0 ? newInvested / newQty : unitPrice;
      existingHolding.currentPrice = unitPrice;
      existingHolding.currentValue = newQty * unitPrice;
      existingHolding.notes = 'Added to account';
      holding = await existingHolding.save();
    } else {
      holding = await StockHolding.create({
        userId,
        accountId,
        stockName: trimmedCompany,
        quantity: qty,
        buyPrice: unitPrice,
        currentPrice: unitPrice,
        investedAmount: totalAmount,
        currentValue: totalAmount,
        status: 'holding',
        purchaseDate: txDate,
        notes: 'Added to account'
      });
    }

    return { account, holding, totalAmount, action, warnings };
  }

  // action === 'withdraw': remove shares from stock account, credit amount to account & log Credit expense
  account.balance = account.balance + totalAmount;
  await account.save();

  let holding = null;
  if (existingHolding) {
    if (existingHolding.quantity > qty) {
      const remainingQty = existingHolding.quantity - qty;
      const withdrawnInvested = qty * existingHolding.buyPrice;
      existingHolding.quantity = remainingQty;
      existingHolding.investedAmount = Math.max(0, existingHolding.investedAmount - withdrawnInvested);
      existingHolding.currentPrice = unitPrice;
      existingHolding.currentValue = remainingQty * unitPrice;
      existingHolding.notes = 'Partial withdrawal';
      holding = await existingHolding.save();

      await StockHolding.create({
        userId,
        accountId,
        stockName: existingHolding.stockName,
        quantity: qty,
        buyPrice: existingHolding.buyPrice,
        currentPrice: unitPrice,
        sellPrice: unitPrice,
        investedAmount: withdrawnInvested,
        currentValue: totalAmount,
        status: 'sold',
        isWithdrawn: true,
        purchaseDate: existingHolding.purchaseDate || existingHolding.createdAt || txDate,
        withdrawnDate: txDate,
        notes: 'Withdrawn from account'
      });
    } else {
      existingHolding.currentPrice = unitPrice;
      existingHolding.sellPrice = unitPrice;
      existingHolding.currentValue = existingHolding.quantity * unitPrice;
      existingHolding.status = 'sold';
      existingHolding.isWithdrawn = true;
      existingHolding.withdrawnDate = txDate;
      existingHolding.notes = 'Withdrawn from account';
      await existingHolding.save();
    }
  } else {
    await StockHolding.create({
      userId,
      accountId,
      stockName: trimmedCompany,
      quantity: qty,
      buyPrice: 0,
      currentPrice: unitPrice,
      sellPrice: unitPrice,
      investedAmount: 0,
      currentValue: totalAmount,
      status: 'sold',
      isWithdrawn: true,
      purchaseDate: txDate,
      withdrawnDate: txDate,
      notes: 'Withdrawn from account'
    });
  }

  const creditExpense = await Expense.create({
    userId,
    title: `${trimmedCompany} (Stock Withdrawal)`,
    category: 'Stock Market',
    amount: totalAmount,
    currency: 'INR',
    type: 'Credit',
    ipoAccountId: account._id,
    expenseDateTime: new Date(),
    source: 'manual',
    description: `Withdrew ${qty} share${qty > 1 ? 's' : ''} @ ₹${unitPrice} into ${account.nickname}`
  });

  await upsertStockPriceHistory(userId, trimmedCompany, txDate, unitPrice);

  return { account, holding, expense: creditExpense, totalAmount, action, warnings };
};

/**
 * Fetches today's closing prices from TejHQ for every unique active stock in the
 * selected account using its exact stored NSE/BSE tradingSymbol & exchange, then
 * persists valid prices through the existing upsertStockPriceHistory service.
 * Enforces the 10:00 AM – 3:30 PM IST restricted window.
 */
export const updateAccountTodayPrices = async (
  userId,
  accountId,
  { now = new Date(), fetchImpl = globalThis.fetch, usePreviousDay = false } = {}
) => {
  const windowInfo = getIstMarketWindowInfo(now);
  if (!usePreviousDay && windowInfo.isRestrictedWindow) {
    const err = createHttpError(403, MARKET_HOURS_RESTRICTED_MESSAGE);
    err.data = {
      errorCode: 'MARKET_HOURS_RESTRICTED',
      currentTimeIst: windowInfo.timeLabel,
      date: windowInfo.dateStr
    };
    throw err;
  }

  if (!mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Invalid account ID');
  }

  const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
  if (!account) {
    throw createHttpError(404, 'Account not found');
  }

  const holdings = await StockHolding.find({
    userId,
    accountId: account._id,
    status: 'holding',
    quantity: { $gt: 0 }
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean();

  if (holdings.length === 0) {
    const accountDetail = await getStockAccountDetail(userId, String(account._id));
    return {
      date: windowInfo.dateStr,
      isWeekend: windowInfo.isWeekend,
      totalStocks: 0,
      updated: [],
      failed: [],
      skipped: [],
      message: 'No active stock holdings found in this account.',
      accountDetail
    };
  }

  // Group lots by normalized stockName so each company is fetched once.
  const companyMap = new Map();
  for (const h of holdings) {
    const key = h.stockName.trim().toLowerCase();
    const existing = companyMap.get(key);
    const sym = String(h.symbol || h.tradingSymbol || '').trim().toUpperCase();
    const ex = String(h.exchange || '').trim().toUpperCase();
    if (!existing) {
      companyMap.set(key, {
        stockName: h.stockName.trim(),
        symbol: sym,
        exchange: ex
      });
    } else if ((!existing.symbol && sym) || (!existing.exchange && ex)) {
      if (!existing.symbol && sym) existing.symbol = sym;
      if (!existing.exchange && ex) existing.exchange = ex;
    }
  }

  const companies = Array.from(companyMap.values());
  const updated = [];
  const failed = [];
  const skipped = [];

  for (const comp of companies) {
    if (!comp.symbol) {
      skipped.push({
        stockName: comp.stockName,
        symbol: '',
        exchange: comp.exchange || '',
        code: 'MISSING_SYMBOL',
        reason: 'Stock Symbol is not set. Edit this stock to add its official NSE/BSE symbol.'
      });
      continue;
    }
    if (comp.exchange !== 'NSE' && comp.exchange !== 'BSE') {
      skipped.push({
        stockName: comp.stockName,
        symbol: comp.symbol,
        exchange: comp.exchange || '',
        code: 'MISSING_EXCHANGE',
        reason: 'Stock Exchange is not set. Edit this stock to select NSE or BSE.'
      });
      continue;
    }

    const result = usePreviousDay
      ? await fetchTejhqLatestPreviousClosingPrice({
          exchange: comp.exchange.toLowerCase(),
          symbol: comp.symbol,
          beforeDate: windowInfo.dateStr,
          lookbackDays: 7,
          fetchImpl
        })
      : await fetchTejhqClosingPrice({
          exchange: comp.exchange.toLowerCase(),
          symbol: comp.symbol,
          date: windowInfo.dateStr,
          fetchImpl
        });

    if (!result.ok) {
      failed.push({
        stockName: comp.stockName,
        symbol: comp.symbol,
        exchange: comp.exchange,
        code: result.code,
        reason: result.reason
      });
      continue;
    }

    const priceDateToSave = result.date || windowInfo.dateStr;
    try {
      await upsertStockPriceHistory(userId, comp.stockName, priceDateToSave, result.close);
      updated.push({
        stockName: comp.stockName,
        symbol: result.symbol,
        exchange: comp.exchange,
        date: priceDateToSave,
        close: result.close
      });
    } catch (dbErr) {
      failed.push({
        stockName: comp.stockName,
        symbol: result.symbol,
        exchange: comp.exchange,
        code: 'DB_UPDATE_FAILED',
        reason: dbErr?.message || 'Failed to save closing price in database.'
      });
    }
  }

  const accountDetail = await getStockAccountDetail(userId, String(account._id));

  // Automatically upsert DailyReturn for this account & date whenever at least 1 stock updated
  let dailyReturnSaved = null;
  if (updated.length > 0) {
    const targetDate = updated.reduce(
      (max, u) => (u.date > max ? u.date : max),
      updated[0].date
    );
    const totalInvested = Math.round((Number(accountDetail.totalInvested) || 0) * 100) / 100;
    const totalReturns = Math.round((Number(accountDetail.netProfit) || 0) * 100) / 100;

    let oneDayReturns = 0;
    const prevDaily = await DailyReturn.findOne({
      user: userId,
      account: account._id,
      date: { $lt: targetDate }
    })
      .sort({ date: -1 })
      .lean();

    if (prevDaily) {
      oneDayReturns =
        Math.round((totalReturns - (Number(prevDaily.totalReturns) || 0)) * 100) / 100;
    } else {
      // Fallback: compute 1D change from previous StockPriceHistory records if available
      let deltaSum = 0;
      for (const h of accountDetail.holdings || []) {
        const norm = String(h.stockName || '').trim().toLowerCase();
        const prevPriceRec = await StockPriceHistory.findOne({
          user: userId,
          normalizedCompany: norm,
          date: { $lt: targetDate }
        })
          .sort({ date: -1 })
          .lean();
        if (prevPriceRec && Number.isFinite(Number(prevPriceRec.price))) {
          deltaSum += ((Number(h.currentPrice) || 0) - Number(prevPriceRec.price)) * (Number(h.quantity) || 0);
        }
      }
      oneDayReturns = Math.round(deltaSum * 100) / 100;
    }

    const doc = await DailyReturn.findOneAndUpdate(
      { user: userId, account: account._id, date: targetDate },
      {
        $set: {
          totalInvested,
          totalReturns,
          oneDayReturns
        }
      },
      { upsert: true, returnDocument: 'after', runValidators: true }
    ).lean();

    dailyReturnSaved = {
      id: String(doc._id),
      date: doc.date,
      totalInvested: doc.totalInvested,
      totalReturns: doc.totalReturns,
      oneDayReturns: doc.oneDayReturns
    };
  }

  let message;
  const allNoData =
    updated.length === 0 &&
    failed.length > 0 &&
    failed.every((f) => f.code === 'NO_DATA_FOR_DATE');

  const missingTodayData =
    !usePreviousDay &&
    updated.length === 0 &&
    failed.some((f) => f.code === 'NO_DATA_FOR_DATE');

  const previousDate = shiftIsoDateDays(windowInfo.dateStr, -1);

  if (updated.length > 0 && failed.length === 0 && skipped.length === 0) {
    message = usePreviousDay
      ? `Previous trading day's stock data (${updated[0].date}) & Daily Returns updated successfully.`
      : "Today's stock data & Daily Returns have been updated successfully.";
  } else if (updated.length > 0) {
    message = `Updated ${updated.length} stock(s) & Daily Returns; ${failed.length} failed; ${skipped.length} skipped.`;
  } else if (allNoData) {
    message = usePreviousDay
      ? 'No recent previous closing price data was found.'
      : windowInfo.isWeekend
        ? `Market is closed today (${windowInfo.weekday}). ${DATA_NOT_AVAILABLE_MESSAGE}`
        : DATA_NOT_AVAILABLE_MESSAGE;
  } else if (skipped.length > 0 && failed.length === 0) {
    message = `Skipped ${skipped.length} stock(s) missing an exact NSE/BSE trading symbol.`;
  } else {
    message = `Could not update ${usePreviousDay ? 'previous' : "today's"} stock data (${failed.length} failed, ${skipped.length} skipped).`;
  }

  return {
    date: windowInfo.dateStr,
    previousDate,
    usedPreviousDay: Boolean(usePreviousDay),
    missingTodayData,
    isWeekend: windowInfo.isWeekend,
    totalStocks: companies.length,
    updated,
    failed,
    skipped,
    dailyReturn: dailyReturnSaved,
    message,
    accountDetail
  };
};

