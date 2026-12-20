import mongoose from 'mongoose';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockPriceHistory from '../models/StockPriceHistory.model.js';
import Expense from '../models/Expense.model.js';
import { getEnrichedIpoAccounts } from '../utils/accountBalance.js';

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
  const [accounts, holdings] = await Promise.all([
    getEnrichedIpoAccounts(userId),
    StockHolding.find({ userId, status: 'holding', quantity: { $gt: 0 } }).sort({ purchaseDate: -1, createdAt: -1 }).lean()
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
      holdings: accHoldings.map((h) => ({
        ...h,
        id: String(h._id),
        accountId: String(h.accountId)
      }))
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

  const holdings = await StockHolding.find({ userId, accountId, status: 'holding', quantity: { $gt: 0 } })
    .sort({ purchaseDate: -1, createdAt: -1 })
    .lean();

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
    holdings: holdings.map((h) => ({
      ...h,
      id: String(h._id),
      accountId: String(h.accountId)
    }))
  };
};

export const createStockHolding = async (userId, data) => {
  const { accountId, stockName, quantity, buyPrice, currentPrice, status, notes, date, purchaseDate } = data;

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

  const holding = await StockHolding.create({
    userId,
    accountId,
    stockName: stockName.trim(),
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

