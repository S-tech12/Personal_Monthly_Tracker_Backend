import mongoose from 'mongoose';
import Expense from '../models/Expense.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import WithdrawalReturn from '../models/WithdrawalReturn.model.js';
import { enrichWithdrawalsWithReturns } from './withdrawalReturn.service.js';
import { parseExpenseFromText } from './gemini.service.js';
import dayjs from 'dayjs';

import User from '../models/User.model.js';
import Category from '../models/Category.model.js';
import Subcategory from '../models/Subcategory.model.js';
import { ensureUncategorizedCategory } from './category.service.js';
import { familyService } from './family.service.js';

const createHttpError = (statusCode, message, data = null) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (data) err.data = data;
  return err;
};

const isReplicaSetUnsupportedError = (err) => {
  const msg = `${err?.message || ''} ${err?.originalError?.message || ''}`;
  return (
    err?.code === 20 ||
    err?.originalError?.code === 20 ||
    /Transaction numbers are only allowed on a replica set|does not support retryable writes/i.test(msg)
  );
};

/**
 * Executes `work(session, registerRollback)` inside a MongoDB session transaction
 * when supported (replica set / mongos). On a standalone MongoDB server without
 * replica set support, falls back to executing compensating rollback handlers
 * in reverse order if any step fails.
 */
const runAtomically = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session, () => {});
    });
    return result;
  } catch (err) {
    if (!isReplicaSetUnsupportedError(err)) {
      throw err;
    }
    const rollbacks = [];
    const registerRollback = (fn) => rollbacks.push(fn);
    try {
      return await work(null, registerRollback);
    } catch (innerErr) {
      for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
        try {
          await rollbacks[i]();
        } catch (rollbackErr) {
          console.error('[Rollback Error]:', rollbackErr.message);
        }
      }
      throw innerErr;
    }
  } finally {
    await session.endSession();
  }
};

const getTodayIstDateString = (now = new Date()) => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
};

const resolveEntryDateTime = (rawDate) => {
  const todayIst = getTodayIstDateString();
  if (!rawDate) {
    return { expenseDateTime: new Date(), transactionDate: todayIst };
  }
  if (typeof rawDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
    throw createHttpError(400, 'Date must be in YYYY-MM-DD format');
  }
  const dateStr = rawDate.trim();
  const parsed = new Date(`${dateStr}T12:00:00+05:30`);
  if (Number.isNaN(parsed.getTime())) {
    throw createHttpError(400, 'Invalid date provided');
  }
  // Policy: block future dates later than today (IST)
  if (dateStr > todayIst) {
    throw createHttpError(400, 'Future dates are not allowed. Please select today or an earlier date.');
  }
  // If today in IST, preserve current timestamp for intra-day ordering; otherwise anchor at noon IST on selected date
  const expenseDateTime = dateStr === todayIst ? new Date() : parsed;
  return { expenseDateTime, transactionDate: dateStr };
};

const normalizeOptionalAccountId = (rawId) => {
  if (rawId === undefined || rawId === null || rawId === '') return null;
  if (typeof rawId !== 'string' || !mongoose.Types.ObjectId.isValid(rawId)) {
    throw createHttpError(400, 'Invalid IPO account ID');
  }
  return rawId;
};

const validateExpenseItem = (item, source = 'voice') => {
  if (!item || typeof item !== 'object') {
    throw createHttpError(400, 'Each transaction must be an object');
  }
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title) {
    throw createHttpError(400, 'Transaction description/title is required');
  }
  const category = typeof item.category === 'string' ? item.category.trim() : '';
  const categoryId = item.categoryId ? String(item.categoryId).trim() : null;
  const subcategoryId = item.subcategoryId ? String(item.subcategoryId).trim() : null;
  const subcategory = typeof item.subcategory === 'string' ? item.subcategory.trim() : null;

  if (!category && !categoryId) {
    throw createHttpError(400, 'Transaction category is required');
  }
  const amount = Number(item.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw createHttpError(400, 'Amount must be a positive number');
  }
  const type = item.type || 'Debit';
  if (type !== 'Debit' && type !== 'Credit') {
    throw createHttpError(400, 'Transaction type must be either Debit or Credit');
  }

  let paymentMethod = item.paymentMethod;
  let ipoAccountId = null;

  if (item.ipoAccountId === 'cash' || paymentMethod === 'cash') {
    paymentMethod = 'cash';
    ipoAccountId = null;
  } else {
    ipoAccountId = normalizeOptionalAccountId(item.ipoAccountId);
    if (ipoAccountId) {
      paymentMethod = 'account';
    } else if (source === 'manual') {
      throw createHttpError(400, 'Please select Cash or a valid Account');
    } else {
      paymentMethod = 'cash';
    }
  }

  return {
    title,
    category,
    categoryId,
    subcategoryId,
    subcategory,
    amount,
    currency: item.currency || 'INR',
    type,
    description: item.description,
    person: item.person || null,
    transactionDate: item.date || item.transactionDate || null,
    ipoAccountId,
    paymentMethod
  };
};

const resolveCategoryRefs = async (userId, item, session, existingExpense = null) => {
  // Credits (income) and withdrawals are not categorized under user expense categories
  if (item.type === 'Credit' || item.isWithdrawal) {
    return {
      category: item.category || 'Other',
      categoryId: null,
      subcategoryId: null,
      subcategory: null
    };
  }

  if (item.categoryId) {
    if (!mongoose.Types.ObjectId.isValid(item.categoryId)) {
      throw createHttpError(400, 'Invalid category ID');
    }
    const catQ = Category.findOne({ _id: item.categoryId, userId });
    if (session) catQ.session(session);
    const cat = await catQ;
    if (!cat) {
      throw createHttpError(404, 'Category not found or does not belong to the user');
    }
    const isSameExistingCat = existingExpense && String(existingExpense.categoryId) === String(cat._id);
    if (cat.isArchived && !isSameExistingCat) {
      throw createHttpError(400, `Archived category "${cat.name}" cannot be used for new expenses`);
    }

    let resolvedSub = null;
    if (item.subcategoryId) {
      if (!mongoose.Types.ObjectId.isValid(item.subcategoryId)) {
        throw createHttpError(400, 'Invalid subcategory ID');
      }
      const subQ = Subcategory.findOne({ _id: item.subcategoryId, userId });
      if (session) subQ.session(session);
      const sub = await subQ;
      if (!sub) {
        throw createHttpError(404, 'Subcategory not found or does not belong to the user');
      }
      if (String(sub.categoryId) !== String(cat._id)) {
        throw createHttpError(400, 'Selected subcategory does not belong to the chosen category');
      }
      const isSameExistingSub = existingExpense && String(existingExpense.subcategoryId) === String(sub._id);
      if (sub.isArchived && !isSameExistingSub) {
        throw createHttpError(400, `Archived subcategory "${sub.name}" cannot be used for new expenses`);
      }
      resolvedSub = sub;
    }

    return {
      category: cat.name,
      categoryId: cat._id,
      subcategoryId: resolvedSub ? resolvedSub._id : null,
      subcategory: resolvedSub ? resolvedSub.name : null
    };
  }

  // Fallback by name (used by voice entry or legacy callers)
  const rawCat = (item.category || '').trim().toLowerCase();
  let matchedCat = null;
  let matchedSub = null;

  if (rawCat) {
    const catQ = Category.findOne({ userId, normalizedName: rawCat, isArchived: false });
    if (session) catQ.session(session);
    matchedCat = await catQ;

    if (!matchedCat) {
      const subQ = Subcategory.findOne({ userId, normalizedName: rawCat, isArchived: false });
      if (session) subQ.session(session);
      const foundSub = await subQ;
      if (foundSub) {
        const parentQ = Category.findOne({ _id: foundSub.categoryId, userId, isArchived: false });
        if (session) parentQ.session(session);
        const parentCat = await parentQ;
        if (parentCat) {
          matchedCat = parentCat;
          matchedSub = foundSub;
        }
      }
    }
  }

  if (!matchedCat) {
    matchedCat = await ensureUncategorizedCategory(userId, session);
  }

  if (!matchedSub && item.subcategory) {
    const rawSub = item.subcategory.trim().toLowerCase();
    const subQ = Subcategory.findOne({
      userId,
      categoryId: matchedCat._id,
      normalizedName: rawSub,
      isArchived: false
    });
    if (session) subQ.session(session);
    matchedSub = await subQ;
  }

  return {
    category: matchedCat.name,
    categoryId: matchedCat._id,
    subcategoryId: matchedSub ? matchedSub._id : null,
    subcategory: matchedSub ? matchedSub.name : null
  };
};

const computeBalanceDelta = (type, amount) => (type === 'Credit' ? amount : -amount);

const applyAccountDelta = (account, delta, warnings) => {
  const nextBalance = account.balance + delta;
  if (nextBalance < 0) {
    account.balance = 0;
    warnings.push(
      `Account "${account.nickname}" balance was clamped to 0 because the debit exceeded the available balance.`
    );
  } else {
    account.balance = nextBalance;
  }
};

const fetchOwnedAccount = async (userId, accountId, session) => {
  const query = IpoAccount.findOne({ _id: accountId, userId });
  if (session) query.session(session);
  const account = await query;
  if (!account) {
    throw createHttpError(404, 'IPO account not found or does not belong to the user');
  }
  return account;
};

export const createExpenseFromVoice = async (userId, transcript, ipoAccountId = null) => {
  const user = await User.findById(userId);
  if (!user) {
    throw createHttpError(404, 'User not found');
  }

  const userCats = await Category.find({ userId, isArchived: false }).select('name').lean();
  const userSubs = await Subcategory.find({ userId, isArchived: false }).select('name categoryId').lean();
  const parsedExpenses = await parseExpenseFromText(transcript, user.defaultCurrency, userCats, userSubs);
  const normalizedAccountId = normalizeOptionalAccountId(ipoAccountId);

  const { expenses } = await createExpenses(
    userId,
    parsedExpenses.map((parsedData) => ({
      ...parsedData,
      ipoAccountId: normalizedAccountId
    })),
    'voice'
  );
  return expenses;
};

export const parseExpensesFromVoice = async (userId, transcript) => {
  const user = await User.findById(userId);
  if (!user) throw createHttpError(404, 'User not found');
  const userCats = await Category.find({ userId, isArchived: false }).select('name _id').lean();
  const userSubs = await Subcategory.find({ userId, isArchived: false }).select('name categoryId _id').lean();
  return parseExpenseFromText(transcript, user.defaultCurrency, userCats, userSubs);
};

export const createExpenses = async (userId, expenses, source = 'voice', options = {}) => {
  if (!Array.isArray(expenses) || expenses.length === 0) {
    throw createHttpError(400, 'At least one transaction is required');
  }

  const validatedItems = expenses.map((item) => validateExpenseItem(item, source));
  const expenseDateTime = new Date();

  return runAtomically(async (session, registerRollback) => {
    const warnings = [];
    const accountMap = new Map();

    for (const item of validatedItems) {
      if (item.ipoAccountId && !accountMap.has(item.ipoAccountId)) {
        const account = await fetchOwnedAccount(userId, item.ipoAccountId, session);
        accountMap.set(item.ipoAccountId, {
          account,
          initialBalance: account.balance
        });
      }
    }

    const docsToInsert = [];
    for (const item of validatedItems) {
      const { expenseDateTime: resolvedDt, transactionDate: resolvedTxDate } = resolveEntryDateTime(
        item.transactionDate
      );
      const catRefs = await resolveCategoryRefs(userId, item, session);
      docsToInsert.push({
        userId,
        title: item.title,
        category: catRefs.category,
        categoryId: catRefs.categoryId,
        subcategoryId: catRefs.subcategoryId,
        subcategory: catRefs.subcategory,
        amount: item.amount,
        currency: item.currency,
        type: item.type,
        description: item.description,
        person: item.person,
        transactionDate: resolvedTxDate,
        ipoAccountId: item.ipoAccountId,
        paymentMethod: item.paymentMethod,
        expenseDateTime: resolvedDt,
        source
      });
    }

    const savedExpenses = await Expense.insertMany(
      docsToInsert,
      session ? { session } : {}
    );

    registerRollback(async () => {
      const ids = savedExpenses.map((doc) => doc._id);
      await Expense.deleteMany({ _id: { $in: ids }, userId });
    });

    if (typeof options.afterExpenseSaveHook === 'function') {
      await options.afterExpenseSaveHook(savedExpenses);
    }

    for (const item of validatedItems) {
      if (item.ipoAccountId) {
        const entry = accountMap.get(item.ipoAccountId);
        const delta = computeBalanceDelta(item.type, item.amount);
        applyAccountDelta(entry.account, delta, warnings);
      }
    }

    for (const entry of accountMap.values()) {
      const { account, initialBalance } = entry;
      registerRollback(async () => {
        await IpoAccount.updateOne(
          { _id: account._id, userId },
          { $set: { balance: initialBalance } }
        );
      });
      await account.save(session ? { session } : {});
    }

    return { expenses: savedExpenses, warnings };
  });
};

export const updateExpenseById = async (userId, expenseId, updates = {}) => {
  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw createHttpError(400, 'Invalid transaction ID');
  }

  if (updates.amount !== undefined) {
    const amt = Number(updates.amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw createHttpError(400, 'Amount must be a positive number');
    }
  }
  if (updates.type !== undefined && updates.type !== 'Debit' && updates.type !== 'Credit') {
    throw createHttpError(400, 'Transaction type must be either Debit or Credit');
  }
  if (updates.title !== undefined && (typeof updates.title !== 'string' || !updates.title.trim())) {
    throw createHttpError(400, 'Transaction description/title cannot be empty');
  }
  if (updates.category !== undefined && (typeof updates.category !== 'string' || !updates.category.trim())) {
    throw createHttpError(400, 'Transaction category cannot be empty');
  }

  const hasAccountUpdate = Object.prototype.hasOwnProperty.call(updates, 'ipoAccountId');
  const requestedAccountId = hasAccountUpdate ? normalizeOptionalAccountId(updates.ipoAccountId) : undefined;

  return runAtomically(async (session, registerRollback) => {
    const warnings = [];
    const existingQuery = Expense.findOne({ _id: expenseId, userId });
    if (session) existingQuery.session(session);
    const existing = await existingQuery;

    if (!existing) {
      throw createHttpError(404, 'Transaction not found');
    }

    if (existing.isWithdrawal) {
      const hasReturns = await WithdrawalReturn.exists({
        withdrawalId: existing._id,
        user: userId,
        isDeleted: { $ne: true }
      });
      if (hasReturns) {
        throw createHttpError(
          400,
          'Cannot edit a withdrawal that has return adjustments. Delete the return adjustments first.'
        );
      }
    }

    const oldSnapshot = existing.toObject();
    const oldAccountId = existing.ipoAccountId ? String(existing.ipoAccountId) : null;
    const oldType = existing.type || 'Debit';
    const oldAmount = existing.amount;

    const newAccountId = hasAccountUpdate ? requestedAccountId : oldAccountId;
    const newType = updates.type ?? oldType;
    const newAmount = updates.amount !== undefined ? Number(updates.amount) : oldAmount;

    const accountMap = new Map();
    if (oldAccountId) {
      const oldAcc = await fetchOwnedAccount(userId, oldAccountId, session);
      accountMap.set(oldAccountId, { account: oldAcc, initialBalance: oldAcc.balance });
    }
    if (newAccountId && !accountMap.has(newAccountId)) {
      const newAcc = await fetchOwnedAccount(userId, newAccountId, session);
      accountMap.set(newAccountId, { account: newAcc, initialBalance: newAcc.balance });
    }

    // 1. Reverse old effect on old account
    if (oldAccountId) {
      const oldEntry = accountMap.get(oldAccountId);
      const reverseDelta = -computeBalanceDelta(oldType, oldAmount);
      applyAccountDelta(oldEntry.account, reverseDelta, warnings);
    }

    // 2. Apply new effect on new account
    if (newAccountId) {
      const newEntry = accountMap.get(newAccountId);
      const newDelta = computeBalanceDelta(newType, newAmount);
      applyAccountDelta(newEntry.account, newDelta, warnings);
    }

    // 3. Persist updated account(s)
    for (const entry of accountMap.values()) {
      const { account, initialBalance } = entry;
      registerRollback(async () => {
        await IpoAccount.updateOne(
          { _id: account._id, userId },
          { $set: { balance: initialBalance } }
        );
      });
      await account.save(session ? { session } : {});
    }

    // 4. Update expense fields
    if (updates.title !== undefined) existing.title = updates.title.trim();
    if (
      updates.categoryId !== undefined ||
      updates.subcategoryId !== undefined ||
      updates.category !== undefined
    ) {
      const catRefs = await resolveCategoryRefs(
        userId,
        {
          type: newType,
          isWithdrawal: existing.isWithdrawal,
          categoryId: updates.categoryId,
          subcategoryId: updates.subcategoryId,
          category: updates.category ?? existing.category
        },
        session,
        existing
      );
      existing.category = catRefs.category;
      existing.categoryId = catRefs.categoryId;
      existing.subcategoryId = catRefs.subcategoryId;
      existing.subcategory = catRefs.subcategory;
    }
    if (updates.amount !== undefined) existing.amount = newAmount;
    if (updates.currency !== undefined) existing.currency = updates.currency;
    if (updates.type !== undefined) existing.type = newType;
    if (updates.description !== undefined) existing.description = updates.description;
    if (updates.person !== undefined) existing.person = updates.person;
    if (updates.date !== undefined) {
      const { expenseDateTime: resolvedDt, transactionDate: resolvedTxDate } = resolveEntryDateTime(
        updates.date
      );
      existing.expenseDateTime = resolvedDt;
      existing.transactionDate = resolvedTxDate;
    }
    if (hasAccountUpdate) existing.ipoAccountId = newAccountId;

    registerRollback(async () => {
      await Expense.updateOne({ _id: existing._id, userId }, { $set: oldSnapshot });
    });
    const updatedExpense = await existing.save(session ? { session } : {});

    return { expense: updatedExpense, warnings };
  });
};

export const deleteExpenseById = async (userId, expenseId) => {
  if (!mongoose.Types.ObjectId.isValid(expenseId)) {
    throw createHttpError(400, 'Invalid transaction ID');
  }

  return runAtomically(async (session, registerRollback) => {
    const warnings = [];
    const existingQuery = Expense.findOne({ _id: expenseId, userId });
    if (session) existingQuery.session(session);
    const existing = await existingQuery;

    if (!existing) {
      throw createHttpError(404, 'Transaction not found');
    }

    if (existing.isWithdrawal) {
      const hasReturns = await WithdrawalReturn.exists({
        withdrawalId: existing._id,
        user: userId,
        isDeleted: { $ne: true }
      });
      if (hasReturns) {
        throw createHttpError(
          400,
          'Cannot edit a withdrawal that has return adjustments. Delete the return adjustments first.'
        );
      }
    }

    const oldSnapshot = existing.toObject();
    if (existing.ipoAccountId) {
      const account = await fetchOwnedAccount(userId, String(existing.ipoAccountId), session);
      const initialBalance = account.balance;
      const reverseDelta = -computeBalanceDelta(existing.type || 'Debit', existing.amount);
      applyAccountDelta(account, reverseDelta, warnings);

      registerRollback(async () => {
        await IpoAccount.updateOne(
          { _id: account._id, userId },
          { $set: { balance: initialBalance } }
        );
      });
      await account.save(session ? { session } : {});
    }

    registerRollback(async () => {
      await Expense.create([oldSnapshot]);
    });
    await Expense.deleteOne({ _id: existing._id, userId }, session ? { session } : {});

    return { deleted: true, warnings };
  });
};

export const withdrawMoneyFromAccount = async (userId, payload = {}) => {
  const { amount, accountId, purpose, description, date } = payload;

  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    throw createHttpError(400, 'Amount must be a positive number');
  }
  if (!accountId || typeof accountId !== 'string' || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw createHttpError(400, 'Please select a valid account');
  }
  const trimmedPurpose = typeof purpose === 'string' ? purpose.trim() : '';
  if (!trimmedPurpose) {
    throw createHttpError(400, 'Please select a purpose');
  }
  const trimmedDesc = typeof description === 'string' ? description.trim() : '';
  if (!trimmedDesc) {
    throw createHttpError(400, 'Description is required');
  }
  const { expenseDateTime: resolvedDt, transactionDate: resolvedTxDate } = resolveEntryDateTime(date);

  const user = await User.findById(userId).lean();
  const isCupboardPurpose = trimmedPurpose.toLowerCase() === 'cupboard';

  return runAtomically(async (session, registerRollback) => {
    const warnings = [];
    const sourceAccount = await fetchOwnedAccount(userId, accountId, session);
    const initialSourceBalance = sourceAccount.balance;

    if (isCupboardPurpose && /^cupboard$/i.test(sourceAccount.nickname)) {
      throw createHttpError(400, 'Source account cannot be Cupboard when withdrawing to Cupboard');
    }

    applyAccountDelta(sourceAccount, -numAmount, warnings);
    registerRollback(async () => {
      await IpoAccount.updateOne(
        { _id: sourceAccount._id, userId },
        { $set: { balance: initialSourceBalance } }
      );
    });
    await sourceAccount.save(session ? { session } : {});

    let cupboardAccount = null;
    if (isCupboardPurpose) {
      const existingQuery = IpoAccount.findOne({ userId, nickname: /^cupboard$/i });
      if (session) existingQuery.session(session);
      cupboardAccount = await existingQuery;

      if (cupboardAccount) {
        const initialCupboardBalance = cupboardAccount.balance;
        cupboardAccount.balance = initialCupboardBalance + numAmount;
        registerRollback(async () => {
          await IpoAccount.updateOne(
            { _id: cupboardAccount._id, userId },
            { $set: { balance: initialCupboardBalance } }
          );
        });
        await cupboardAccount.save(session ? { session } : {});
      } else {
        const created = await IpoAccount.create(
          [
            {
              userId,
              nickname: 'Cupboard',
              brokerName: 'Home / Cash',
              balance: numAmount,
              lastVerifiedAt: new Date()
            }
          ],
          session ? { session } : {}
        );
        cupboardAccount = created[0];
        registerRollback(async () => {
          await IpoAccount.deleteOne({ _id: cupboardAccount._id, userId });
        });
      }
    }

    const createdExpenses = await Expense.create(
      [
        {
          userId,
          title: trimmedDesc,
          category: 'Other',
          amount: numAmount,
          currency: user?.defaultCurrency || 'INR',
          type: 'Debit',
          ipoAccountId: sourceAccount._id,
          paymentMethod: 'account',
          isWithdrawal: true,
          purposeAccountId: cupboardAccount?._id || null,
          withdrawalPurpose: trimmedPurpose,
          description: `Withdraw (${trimmedPurpose})`,
          transactionDate: resolvedTxDate,
          expenseDateTime: resolvedDt,
          source: 'manual'
        }
      ],
      session ? { session } : {}
    );
    const savedExpense = createdExpenses[0];

    registerRollback(async () => {
      await Expense.deleteOne({ _id: savedExpense._id, userId });
    });

    return {
      expense: savedExpense,
      sourceAccount,
      cupboardAccount,
      warnings
    };
  });
};

const formatExpenseRow = (exp) => {
  const { userId: addedBy, categoryId: popCat, subcategoryId: popSub, ...rest } = exp;
  const catObj = popCat && typeof popCat === 'object' && popCat._id ? popCat : null;
  const subObj = popSub && typeof popSub === 'object' && popSub._id ? popSub : null;

  return {
    ...rest,
    categoryId: catObj ? String(catObj._id) : popCat ? String(popCat) : null,
    category: catObj ? catObj.name : rest.category,
    categoryIcon: catObj ? catObj.icon : null,
    categoryColor: catObj ? catObj.color : null,
    categoryArchived: catObj ? Boolean(catObj.isArchived) : false,
    subcategoryId: subObj ? String(subObj._id) : popSub ? String(popSub) : null,
    subcategory: subObj ? subObj.name : rest.subcategory || null,
    subcategoryArchived: subObj ? Boolean(subObj.isArchived) : false,
    addedBy: addedBy
      ? { id: addedBy._id, name: addedBy.name, profilePictureUrl: addedBy.profilePictureUrl }
      : null
  };
};

const applyCategoryFilter = (queryObj, filters = {}) => {
  if (filters.categoryId && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    queryObj.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (filters.subcategoryId && mongoose.Types.ObjectId.isValid(filters.subcategoryId)) {
    queryObj.subcategoryId = new mongoose.Types.ObjectId(filters.subcategoryId);
  }
  return queryObj;
};

export const getExpensesByDate = async (userId, dateString, filters = {}) => {
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  const startOfDay = new Date(dateString);
  startOfDay.setUTCHours(0, 0, 0, 0);
  const endOfDay = new Date(dateString);
  endOfDay.setUTCHours(23, 59, 59, 999);

  const query = applyCategoryFilter(
    {
      userId: { $in: visibleUserIds },
      isDeleted: { $ne: true },
      expenseDateTime: { $gte: startOfDay, $lte: endOfDay }
    },
    filters
  );

  const expenses = await Expense.find(query)
    .populate('userId', 'name profilePictureUrl')
    .populate('categoryId', 'name icon color isArchived')
    .populate('subcategoryId', 'name icon color isArchived')
    .sort({ expenseDateTime: -1 })
    .lean();

  return await enrichWithdrawalsWithReturns(expenses.map(formatExpenseRow));
};

export const getExpenseSummary = async (userId) => {

  // first it will fetch all the users from the family
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  
  // now it will create the date object of today
  const now = new Date();

  // Start and end of today
  const startOfToday = new Date(now);
  startOfToday.setUTCHours(0, 0, 0, 0);
  const endOfToday = new Date(now);
  endOfToday.setUTCHours(23, 59, 59, 999);

  // Start and end of this month
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  startOfMonth.setUTCHours(0, 0, 0, 0);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  endOfMonth.setUTCHours(23, 59, 59, 999);


  const summarize = async (start, end) => {
    const rows = await Expense.aggregate([
      {
        $match: {
          userId: { $in: visibleUserIds },
          isWithdrawal: { $ne: true },
          expenseDateTime: { $gte: start, $lte: end }
        }
      },
      { $group: { _id: { currency: '$currency', type: '$type' }, total: { $sum: '$amount' } } },
      { $project: { _id: 0, currency: '$_id.currency', type: '$_id.type', total: 1 } }
    ]);
    const grouped = (predicate) => rows.filter(predicate).reduce((result, row) => {
      const existing = result.find(item => item.currency === row.currency);
      if (existing) existing.total += row.total;
      else result.push({ currency: row.currency, total: row.total });
      return result;
    }, []);
    const income = grouped(row => row.type === 'Credit');
    const expenses = grouped(row => row.type !== 'Credit');
    const currencies = [...new Set([...income, ...expenses].map(item => item.currency))];
    const net = currencies.map(currency => ({
      currency,
      total: (income.find(item => item.currency === currency)?.total || 0) - (expenses.find(item => item.currency === currency)?.total || 0)
    }));
    return { income, expenses, net };
  };

  const [todaySummary, monthSummary] = await Promise.all([
    summarize(startOfToday, endOfToday),
    summarize(startOfMonth, endOfMonth)
  ]);

  return {
    // These legacy fields represent spending and must not include income.
    // Keep them for existing frontend consumers while exposing the separated
    // income/expense totals below.
    today: todaySummary.expenses,
    thisMonth: monthSummary.expenses,
    income: { today: todaySummary.income, thisMonth: monthSummary.income },
    expenses: { today: todaySummary.expenses, thisMonth: monthSummary.expenses },
    net: { today: todaySummary.net, thisMonth: monthSummary.net }
  };
};

export const getCategoryBreakdown = async (userId) => {
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  const startOfMonth = dayjs().startOf('month').toDate();
  const endOfMonth = dayjs().endOf('month').toDate();

  const expenses = await Expense.find({
    userId: { $in: visibleUserIds },
    type: { $ne: 'Credit' },
    isWithdrawal: { $ne: true },
    isDeleted: { $ne: true },
    expenseDateTime: { $gte: startOfMonth, $lte: endOfMonth }
  })
    .populate('categoryId', 'name color icon')
    .populate('subcategoryId', 'name')
    .lean();

  const byCategory = new Map();
  for (const exp of expenses) {
    const catName = exp.categoryId?.name || exp.category || 'Uncategorized';
    const catId = exp.categoryId?._id ? String(exp.categoryId._id) : null;
    const currency = exp.currency || 'INR';
    const key = `${catId || catName}::${currency}`;

    if (!byCategory.has(key)) {
      byCategory.set(key, {
        categoryId: catId,
        category: catName,
        color: exp.categoryId?.color || null,
        icon: exp.categoryId?.icon || null,
        currency,
        total: 0,
        count: 0,
        subMap: new Map()
      });
    }
    const bucket = byCategory.get(key);
    bucket.total += Number(exp.amount) || 0;
    bucket.count += 1;

    if (exp.subcategoryId || exp.subcategory) {
      const subId = exp.subcategoryId?._id ? String(exp.subcategoryId._id) : null;
      const subName = exp.subcategoryId?.name || exp.subcategory;
      const subKey = subId || subName;
      if (!bucket.subMap.has(subKey)) {
        bucket.subMap.set(subKey, {
          subcategoryId: subId,
          subcategory: subName,
          total: 0,
          count: 0
        });
      }
      const subBucket = bucket.subMap.get(subKey);
      subBucket.total += Number(exp.amount) || 0;
      subBucket.count += 1;
    }
  }

  return Array.from(byCategory.values()).map(({ subMap, ...rest }) => ({
    ...rest,
    subcategories: Array.from(subMap.values()).sort((a, b) => b.total - a.total)
  }));
};

export const getRecentExpenses = async (userId, limit = 10, filters = {}) => {
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  const query = applyCategoryFilter(
    { userId: { $in: visibleUserIds }, isDeleted: { $ne: true } },
    filters
  );

  const expenses = await Expense.find(query)
    .populate('userId', 'name profilePictureUrl')
    .populate('categoryId', 'name icon color isArchived')
    .populate('subcategoryId', 'name icon color isArchived')
    .sort({ expenseDateTime: -1 })
    .limit(limit)
    .lean();

  return await enrichWithdrawalsWithReturns(expenses.map(formatExpenseRow));
};

export const getCurrentMonthExpenses = async (userId, filters = {}) => {
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  const startOfMonth = dayjs().startOf('month').toDate();
  const endOfMonth = dayjs().endOf('month').toDate();
  const query = applyCategoryFilter(
    {
      userId: { $in: visibleUserIds },
      isDeleted: { $ne: true },
      expenseDateTime: { $gte: startOfMonth, $lte: endOfMonth }
    },
    filters
  );

  const expenses = await Expense.find(query)
    .populate('userId', 'name profilePictureUrl')
    .populate('categoryId', 'name icon color isArchived')
    .populate('subcategoryId', 'name icon color isArchived')
    .sort({ expenseDateTime: -1 })
    .lean();

  return await enrichWithdrawalsWithReturns(expenses.map(formatExpenseRow));
};

export const getCurrentWeekExpenses = async (userId) => {
  const visibleUserIds = await familyService.getVisibleUserIds(userId);
  const startOfWeek = dayjs().startOf('week').toDate();
  const endOfWeek = dayjs().endOf('week').toDate();

  const expenses = await Expense.find({
    userId: { $in: visibleUserIds },
    isDeleted: { $ne: true },
    expenseDateTime: { $gte: startOfWeek, $lte: endOfWeek }
  })
    .populate('userId', 'name profilePictureUrl')
    .populate('categoryId', 'name icon color isArchived')
    .populate('subcategoryId', 'name icon color isArchived')
    .sort({ expenseDateTime: -1 })
    .lean();

  return await enrichWithdrawalsWithReturns(expenses.map(formatExpenseRow));
};
