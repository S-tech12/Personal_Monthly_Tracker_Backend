import mongoose from 'mongoose';
import DailyReturn from '../models/DailyReturn.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import CompanyAlias from '../models/CompanyAlias.model.js';
import { upsertStockPriceHistory } from './stockAccount.service.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/**
 * Returns the current date string (YYYY-MM-DD) in India Standard Time (Asia/Kolkata).
 */
export const getTodayIstDateString = (now = new Date()) => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
};

/**
 * Returns { mondayStr, todayStr } in IST (week starts on Monday).
 */
export const getIstWeekRange = (now = new Date()) => {
  const todayStr = getTodayIstDateString(now);
  const [y, m, d] = todayStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = utcDate.getUTCDay(); // 0 = Sun, 1 = Mon, ...
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  utcDate.setUTCDate(utcDate.getUTCDate() - daysSinceMonday);
  const mondayStr = utcDate.toISOString().slice(0, 10);
  return { mondayStr, todayStr };
};

const parseStrictNumber = (val, fieldLabel) => {
  if (val === undefined || val === null || val === '') {
    throw createHttpError(400, `${fieldLabel} is required`);
  }
  if (typeof val === 'string' && val.trim() === '') {
    throw createHttpError(400, `${fieldLabel} cannot be empty`);
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw createHttpError(400, `${fieldLabel} must be a valid number`);
  }
  return num;
};

export const saveTodayDailyReturns = async (userId, entries, targetDate = null) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw createHttpError(400, 'At least one account entry is required');
  }

  const dateStr = targetDate || getTodayIstDateString();
  const seenAccounts = new Set();
  const validated = [];

  for (const item of entries) {
    const accountId = item?.accountId;
    if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Valid accountId is required for every row');
    }
    if (seenAccounts.has(String(accountId))) {
      throw createHttpError(400, 'Duplicate account entry in request');
    }
    seenAccounts.add(String(accountId));

    const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
    if (!account) {
      throw createHttpError(404, 'Account not found or does not belong to the user');
    }

    const totalInvested = parseStrictNumber(item.totalInvested, `Total Invested (${account.nickname})`);
    if (totalInvested < 0) {
      throw createHttpError(400, `Total Invested cannot be negative (${account.nickname})`);
    }
    const totalReturns = parseStrictNumber(item.totalReturns, `Total Returns (${account.nickname})`);
    const oneDayReturns = parseStrictNumber(item.oneDayReturns, `1D Returns (${account.nickname})`);

    validated.push({
      accountId: account._id,
      totalInvested,
      totalReturns,
      oneDayReturns
    });
  }

  const saved = [];
  for (const row of validated) {
    const doc = await DailyReturn.findOneAndUpdate(
      { user: userId, account: row.accountId, date: dateStr },
      {
        $set: {
          totalInvested: row.totalInvested,
          totalReturns: row.totalReturns,
          oneDayReturns: row.oneDayReturns
        }
      },
      { upsert: true, new: true, runValidators: true }
    );
    saved.push(doc);
  }

  const weekData = await getCurrentWeekDailyReturns(userId);
  return { date: dateStr, entries: saved, weekData };
};

export const getTodayDailyReturns = async (userId) => {
  const todayStr = getTodayIstDateString();
  const [entries, accounts, allHoldings, latestReturns] = await Promise.all([
    DailyReturn.find({ user: userId, date: todayStr }).lean(),
    IpoAccount.find({ userId }).lean(),
    StockHolding.find({ userId }).lean(),
    DailyReturn.find({ user: userId }).sort({ date: -1 }).lean()
  ]);

  const accountDefaults = accounts.map((acc) => {
    const accId = String(acc._id);
    const accHoldings = allHoldings.filter((h) => String(h.accountId) === accId);

    if (accHoldings.length > 0) {
      const activeInvested = accHoldings
        .filter((h) => h.status === 'holding' && !h.isWithdrawn)
        .reduce((sum, h) => sum + (Number(h.investedAmount) || 0), 0);
      return { accountId: accId, totalInvested: activeInvested };
    }

    const latestForAcc = latestReturns.find((r) => String(r.account) === accId);
    return {
      accountId: accId,
      totalInvested: latestForAcc ? Number(latestForAcc.totalInvested) || 0 : 0
    };
  });

  return {
    date: todayStr,
    entries: entries.map((e) => ({
      id: String(e._id),
      accountId: String(e.account),
      date: e.date,
      totalInvested: e.totalInvested,
      totalReturns: e.totalReturns,
      oneDayReturns: e.oneDayReturns
    })),
    accountDefaults
  };
};

const aggregateByDate = (docs) => {
  const byDate = new Map();
  for (const doc of docs) {
    const existing = byDate.get(doc.date) || {
      date: doc.date,
      totalInvested: 0,
      totalReturns: 0,
      oneDayReturns: 0
    };
    existing.totalInvested += Number(doc.totalInvested) || 0;
    existing.totalReturns += Number(doc.totalReturns) || 0;
    existing.oneDayReturns += Number(doc.oneDayReturns) || 0;
    byDate.set(doc.date, existing);
  }

  return Array.from(byDate.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((row) => ({
      ...row,
      returnPct: row.totalInvested > 0 ? (row.totalReturns / row.totalInvested) * 100 : 0
    }));
};

export const getCurrentWeekDailyReturns = async (userId, now = new Date()) => {
  const { mondayStr, todayStr } = getIstWeekRange(now);
  const docs = await DailyReturn.find({
    user: userId,
    date: { $gte: mondayStr, $lte: todayStr }
  }).lean();

  const rows = aggregateByDate(docs);
  const weekGainLoss = rows.reduce((sum, r) => sum + r.oneDayReturns, 0);

  return {
    weekStart: mondayStr,
    today: todayStr,
    weekGainLoss,
    rows
  };
};

export const getDailyReturnsHistory = async (userId, accountId = null) => {
  const query = { user: userId };

  if (accountId && accountId !== 'all') {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Invalid account ID');
    }
    const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
    if (!account) {
      throw createHttpError(404, 'Account not found');
    }
    query.account = account._id;
  }

  const docs = await DailyReturn.find(query).lean();
  const rows = aggregateByDate(docs);

  const latest = rows[0] || null;
  let bestDay = null;
  for (const row of rows) {
    if (!bestDay || row.oneDayReturns > bestDay.oneDayReturns) {
      bestDay = row;
    }
  }

  return {
    rows,
    summary: {
      latestInvested: latest ? latest.totalInvested : 0,
      latestTotalReturn: latest ? latest.totalReturns : 0,
      latestTotalReturnPct: latest ? latest.returnPct : 0,
      bestDay: bestDay
        ? { date: bestDay.date, oneDayReturns: bestDay.oneDayReturns }
        : null
    }
  };
};

export const saveBulkImportedDailyReturns = async (
  userId,
  { entries = [], companyPrices = [], savePrices = true, learnedAliases = [] } = {}
) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw createHttpError(400, 'At least one account summary row is required');
  }

  const validatedEntries = [];
  const seenAccDate = new Set();

  for (const item of entries) {
    const accountId = item?.accountId;
    if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Valid accountId is required for every row');
    }
    const dateStr = item?.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : getTodayIstDateString();
    const key = `${accountId}::${dateStr}`;
    if (seenAccDate.has(key)) {
      throw createHttpError(400, 'Duplicate account and date row in import');
    }
    seenAccDate.add(key);

    const account = await IpoAccount.findOne({ _id: accountId, userId }).lean();
    if (!account) {
      throw createHttpError(404, 'Account not found or does not belong to the user');
    }

    const totalInvested = parseStrictNumber(item.totalInvested, `Total Invested (${account.nickname})`);
    if (totalInvested < 0) {
      throw createHttpError(400, `Total Invested cannot be negative (${account.nickname})`);
    }
    const totalReturns = parseStrictNumber(item.totalReturns, `Total Returns (${account.nickname})`);
    const oneDayReturns = parseStrictNumber(item.oneDayReturns, `1D Returns (${account.nickname})`);

    validatedEntries.push({ accountId: account._id, date: dateStr, totalInvested, totalReturns, oneDayReturns });
  }

  const validatedPrices = [];
  if (savePrices && Array.isArray(companyPrices)) {
    for (const cp of companyPrices) {
      if (!cp?.company || !cp?.accountId || !mongoose.Types.ObjectId.isValid(cp.accountId)) continue;
      const holding = await StockHolding.findOne({
        userId,
        accountId: cp.accountId,
        status: 'holding',
        quantity: { $gt: 0 },
        stockName: { $regex: new RegExp(`^${String(cp.company).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
      }).lean();
      if (!holding) {
        throw createHttpError(400, `Company "${cp.company}" is not held in the selected account`);
      }
      const price = parseStrictNumber(cp.price, `Price (${cp.company})`);
      if (price < 0) throw createHttpError(400, `Price cannot be negative (${cp.company})`);
      const dateStr = cp.date && /^\d{4}-\d{2}-\d{2}$/.test(cp.date) ? cp.date : getTodayIstDateString();
      validatedPrices.push({ company: holding.stockName, date: dateStr, price });
    }
  }

  const runWork = async (session) => {
    const savedEntries = [];
    for (const row of validatedEntries) {
      const doc = await DailyReturn.findOneAndUpdate(
        { user: userId, account: row.accountId, date: row.date },
        {
          $set: {
            totalInvested: row.totalInvested,
            totalReturns: row.totalReturns,
            oneDayReturns: row.oneDayReturns
          }
        },
        { upsert: true, new: true, runValidators: true, ...(session ? { session } : {}) }
      );
      savedEntries.push(doc);
    }

    if (savePrices) {
      for (const cp of validatedPrices) {
        await upsertStockPriceHistory(userId, cp.company, cp.date, cp.price);
      }
    }

    if (Array.isArray(learnedAliases)) {
      for (const al of learnedAliases) {
        if (!al?.readName || !al?.targetCompany) continue;
        const norm = String(al.readName).trim().toLowerCase();
        if (!norm || norm === String(al.targetCompany).trim().toLowerCase()) continue;
        await CompanyAlias.findOneAndUpdate(
          { userId, aliasNormalized: norm },
          { $set: { targetCompany: String(al.targetCompany).trim() } },
          { upsert: true, ...(session ? { session } : {}) }
        );
      }
    }

    return { savedEntriesCount: savedEntries.length, savedPricesCount: validatedPrices.length };
  };

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await runWork(session);
    });
    const weekData = await getCurrentWeekDailyReturns(userId);
    return { ...result, weekData };
  } catch (err) {
    const msg = String(err?.message || '');
    if (err?.code === 20 || /replica set|retryable writes/i.test(msg)) {
      const result = await runWork(null);
      const weekData = await getCurrentWeekDailyReturns(userId);
      return { ...result, weekData };
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

