import mongoose from 'mongoose';
import Expense from '../models/Expense.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import WithdrawalReturn from '../models/WithdrawalReturn.model.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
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

export const computeWithdrawalSummary = (withdrawal, activeReturns, purposeAccount = null) => {
  const withdrawnAmount = Number(withdrawal.amount) || 0;
  const returnedAmount = activeReturns.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const netAmount = Math.max(0, withdrawnAmount - returnedAmount);
  const remainingUnreturned = Math.max(0, withdrawnAmount - returnedAmount);
  const purposeBalance = purposeAccount ? Number(purposeAccount.balance) || 0 : 0;
  const returnableAmount = purposeAccount
    ? Math.min(remainingUnreturned, Math.max(0, purposeBalance))
    : remainingUnreturned;

  let status = 'Open';
  if (returnedAmount > 0 && returnableAmount > 0) status = 'Partly returned';
  else if (returnedAmount > 0 && returnableAmount === 0) status = 'Settled';

  return {
    withdrawnAmount,
    returnedAmount,
    netAmount,
    returnableAmount,
    status,
    purposeAccountId: withdrawal.purposeAccountId ? String(withdrawal.purposeAccountId) : null,
    purposeAccountName: purposeAccount?.nickname || 'Cupboard',
    purposeAccountBalance: purposeBalance,
    returns: activeReturns.map((r) => ({
      id: String(r._id),
      _id: String(r._id),
      withdrawalId: String(r.withdrawalId),
      amount: Number(r.amount) || 0,
      date: r.date,
      note: r.note || '',
      createdBy: r.createdBy ? String(r.createdBy) : null,
      updatedBy: r.updatedBy ? String(r.updatedBy) : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    }))
  };
};

export const enrichWithdrawalsWithReturns = async (expenses) => {
  if (!Array.isArray(expenses) || expenses.length === 0) return expenses;

  const withdrawals = expenses.filter((e) => e.isWithdrawal);
  if (withdrawals.length === 0) return expenses;

  const withdrawalIds = withdrawals.map((w) => w._id);
  const purposeIds = withdrawals
    .map((w) => w.purposeAccountId)
    .filter(Boolean);

  const [returnsList, purposeAccounts] = await Promise.all([
    WithdrawalReturn.find({
      withdrawalId: { $in: withdrawalIds },
      isDeleted: { $ne: true }
    })
      .sort({ date: -1, createdAt: -1 })
      .lean(),
    purposeIds.length > 0
      ? IpoAccount.find({ _id: { $in: purposeIds } }).lean()
      : Promise.resolve([])
  ]);

  const returnsByWithdrawal = new Map();
  for (const r of returnsList) {
    const key = String(r.withdrawalId);
    const arr = returnsByWithdrawal.get(key) || [];
    arr.push(r);
    returnsByWithdrawal.set(key, arr);
  }

  const purposeMap = new Map(purposeAccounts.map((a) => [String(a._id), a]));

  return expenses.map((exp) => {
    if (!exp.isWithdrawal) return exp;
    const key = String(exp._id);
    const activeReturns = returnsByWithdrawal.get(key) || [];
    const purposeAcc = exp.purposeAccountId
      ? purposeMap.get(String(exp.purposeAccountId)) || null
      : null;

    return {
      ...exp,
      withdrawalSummary: computeWithdrawalSummary(exp, activeReturns, purposeAcc)
    };
  });
};

export const createWithdrawalReturn = async (userId, withdrawalId, payload = {}, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(withdrawalId)) {
    throw createHttpError(400, 'Invalid withdrawal ID');
  }

  const numAmount = Number(payload.amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    throw createHttpError(400, 'Return amount must be a positive number');
  }

  const parsedDate = payload.date ? new Date(payload.date) : new Date();
  if (Number.isNaN(parsedDate.getTime())) {
    throw createHttpError(400, 'Valid return date is required');
  }

  const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, 200) : '';

  return runAtomically(async (session, registerRollback) => {
    const wQuery = Expense.findOne({ _id: withdrawalId, userId, isWithdrawal: true });
    if (session) wQuery.session(session);
    const withdrawal = await wQuery;

    if (!withdrawal) {
      throw createHttpError(404, 'Withdrawal not found');
    }
    if (!withdrawal.purposeAccountId || !withdrawal.ipoAccountId) {
      throw createHttpError(400, 'This withdrawal is not linked to a purpose account');
    }

    const rQuery = WithdrawalReturn.find({
      withdrawalId: withdrawal._id,
      user: userId,
      isDeleted: { $ne: true }
    }).sort({ date: -1, createdAt: -1 });
    if (session) rQuery.session(session);
    const activeReturns = await rQuery;

    const alreadyReturned = activeReturns.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const returnable = Math.max(0, withdrawal.amount - alreadyReturned);
    if (numAmount > returnable) {
      throw createHttpError(
        400,
        `Return amount exceeds returnable amount (₹${returnable.toLocaleString('en-IN')})`
      );
    }

    const pQuery = IpoAccount.findOne({ _id: withdrawal.purposeAccountId, userId });
    const sQuery = IpoAccount.findOne({ _id: withdrawal.ipoAccountId, userId });
    if (session) {
      pQuery.session(session);
      sQuery.session(session);
    }
    const [purposeAccount, sourceAccount] = await Promise.all([pQuery, sQuery]);

    if (!purposeAccount) {
      throw createHttpError(404, 'Purpose account not found');
    }
    if (!sourceAccount) {
      throw createHttpError(404, 'Source account not found');
    }

    if (purposeAccount.balance < numAmount) {
      throw createHttpError(
        400,
        `Insufficient balance in ${purposeAccount.nickname} (available: ₹${purposeAccount.balance.toLocaleString('en-IN')})`
      );
    }

    const initialPurposeBal = purposeAccount.balance;
    const initialSourceBal = sourceAccount.balance;

    // 1. Decrease purpose account balance
    purposeAccount.balance = initialPurposeBal - numAmount;
    registerRollback(async () => {
      await IpoAccount.updateOne(
        { _id: purposeAccount._id, userId },
        { $set: { balance: initialPurposeBal } }
      );
    });
    await purposeAccount.save(session ? { session } : {});

    // Hook for simulating mid-transaction failure in tests
    if (typeof options.afterPurposeDebitHook === 'function') {
      await options.afterPurposeDebitHook();
    }

    // 2. Increase source account balance
    sourceAccount.balance = initialSourceBal + numAmount;
    registerRollback(async () => {
      await IpoAccount.updateOne(
        { _id: sourceAccount._id, userId },
        { $set: { balance: initialSourceBal } }
      );
    });
    await sourceAccount.save(session ? { session } : {});

    // 3. Store return adjustment record (not a Credit Expense)
    const created = await WithdrawalReturn.create(
      [
        {
          withdrawalId: withdrawal._id,
          user: userId,
          sourceAccountId: sourceAccount._id,
          purposeAccountId: purposeAccount._id,
          amount: numAmount,
          date: parsedDate,
          note,
          createdBy: userId
        }
      ],
      session ? { session } : {}
    );
    const savedReturn = created[0];

    registerRollback(async () => {
      await WithdrawalReturn.deleteOne({ _id: savedReturn._id, user: userId });
    });

    const updatedReturns = [savedReturn.toObject(), ...activeReturns.map((r) => r.toObject())];

    return {
      returnRecord: savedReturn,
      withdrawalSummary: computeWithdrawalSummary(withdrawal, updatedReturns, purposeAccount),
      sourceAccount,
      purposeAccount
    };
  });
};

export const updateWithdrawalReturn = async (userId, returnId, payload = {}) => {
  if (!mongoose.Types.ObjectId.isValid(returnId)) {
    throw createHttpError(400, 'Invalid return ID');
  }

  const newAmount = payload.amount !== undefined ? Number(payload.amount) : undefined;
  if (newAmount !== undefined && (!Number.isFinite(newAmount) || newAmount <= 0)) {
    throw createHttpError(400, 'Return amount must be a positive number');
  }

  let newDate;
  if (payload.date !== undefined) {
    newDate = new Date(payload.date);
    if (Number.isNaN(newDate.getTime())) {
      throw createHttpError(400, 'Valid return date is required');
    }
  }

  return runAtomically(async (session, registerRollback) => {
    const retQuery = WithdrawalReturn.findOne({ _id: returnId, user: userId, isDeleted: { $ne: true } });
    if (session) retQuery.session(session);
    const ret = await retQuery;

    if (!ret) {
      throw createHttpError(404, 'Return adjustment not found');
    }

    const wQuery = Expense.findOne({ _id: ret.withdrawalId, userId, isWithdrawal: true });
    if (session) wQuery.session(session);
    const withdrawal = await wQuery;
    if (!withdrawal) {
      throw createHttpError(404, 'Parent withdrawal not found');
    }

    const effectiveNewAmount = newAmount !== undefined ? newAmount : ret.amount;
    const oldAmount = ret.amount;

    const othersQuery = WithdrawalReturn.find({
      withdrawalId: withdrawal._id,
      user: userId,
      isDeleted: { $ne: true },
      _id: { $ne: ret._id }
    });
    if (session) othersQuery.session(session);
    const otherReturns = await othersQuery;

    const othersSum = otherReturns.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const maxAllowed = Math.max(0, withdrawal.amount - othersSum);
    if (effectiveNewAmount > maxAllowed) {
      throw createHttpError(
        400,
        `Return amount exceeds remaining returnable amount (₹${maxAllowed.toLocaleString('en-IN')})`
      );
    }

    const pQuery = IpoAccount.findOne({ _id: ret.purposeAccountId, userId });
    const sQuery = IpoAccount.findOne({ _id: ret.sourceAccountId, userId });
    if (session) {
      pQuery.session(session);
      sQuery.session(session);
    }
    const [purposeAccount, sourceAccount] = await Promise.all([pQuery, sQuery]);
    if (!purposeAccount || !sourceAccount) {
      throw createHttpError(404, 'Linked account not found');
    }

    const initialPurposeBal = purposeAccount.balance;
    const initialSourceBal = sourceAccount.balance;
    const oldRetSnapshot = ret.toObject();

    // Reverse old effect, then apply new effect
    const restoredPurposeBal = initialPurposeBal + oldAmount;
    if (restoredPurposeBal < effectiveNewAmount) {
      throw createHttpError(
        400,
        `Insufficient balance in ${purposeAccount.nickname} for updated return`
      );
    }
    const nextPurposeBal = restoredPurposeBal - effectiveNewAmount;
    const nextSourceBal = Math.max(0, initialSourceBal - oldAmount + effectiveNewAmount);

    purposeAccount.balance = nextPurposeBal;
    sourceAccount.balance = nextSourceBal;

    registerRollback(async () => {
      await IpoAccount.updateOne({ _id: purposeAccount._id, userId }, { $set: { balance: initialPurposeBal } });
      await IpoAccount.updateOne({ _id: sourceAccount._id, userId }, { $set: { balance: initialSourceBal } });
    });

    await purposeAccount.save(session ? { session } : {});
    await sourceAccount.save(session ? { session } : {});

    ret.amount = effectiveNewAmount;
    if (newDate) ret.date = newDate;
    if (payload.note !== undefined) ret.note = String(payload.note).trim().slice(0, 200);
    ret.updatedBy = userId;

    registerRollback(async () => {
      await WithdrawalReturn.updateOne({ _id: ret._id, user: userId }, { $set: oldRetSnapshot });
    });
    await ret.save(session ? { session } : {});

    const allReturns = [ret.toObject(), ...otherReturns.map((r) => r.toObject())];

    return {
      returnRecord: ret,
      withdrawalSummary: computeWithdrawalSummary(withdrawal, allReturns, purposeAccount),
      sourceAccount,
      purposeAccount
    };
  });
};

export const deleteWithdrawalReturn = async (userId, returnId) => {
  if (!mongoose.Types.ObjectId.isValid(returnId)) {
    throw createHttpError(400, 'Invalid return ID');
  }

  return runAtomically(async (session, registerRollback) => {
    const retQuery = WithdrawalReturn.findOne({ _id: returnId, user: userId, isDeleted: { $ne: true } });
    if (session) retQuery.session(session);
    const ret = await retQuery;

    if (!ret) {
      throw createHttpError(404, 'Return adjustment not found');
    }

    const pQuery = IpoAccount.findOne({ _id: ret.purposeAccountId, userId });
    const sQuery = IpoAccount.findOne({ _id: ret.sourceAccountId, userId });
    if (session) {
      pQuery.session(session);
      sQuery.session(session);
    }
    const [purposeAccount, sourceAccount] = await Promise.all([pQuery, sQuery]);

    if (purposeAccount && sourceAccount) {
      const initialPurposeBal = purposeAccount.balance;
      const initialSourceBal = sourceAccount.balance;

      purposeAccount.balance = initialPurposeBal + ret.amount;
      sourceAccount.balance = Math.max(0, initialSourceBal - ret.amount);

      registerRollback(async () => {
        await IpoAccount.updateOne({ _id: purposeAccount._id, userId }, { $set: { balance: initialPurposeBal } });
        await IpoAccount.updateOne({ _id: sourceAccount._id, userId }, { $set: { balance: initialSourceBal } });
      });

      await purposeAccount.save(session ? { session } : {});
      await sourceAccount.save(session ? { session } : {});
    }

    // Soft-delete to preserve audit trail
    ret.isDeleted = true;
    ret.deletedAt = new Date();
    ret.deletedBy = userId;
    registerRollback(async () => {
      await WithdrawalReturn.updateOne(
        { _id: ret._id, user: userId },
        { $set: { isDeleted: false, deletedAt: null, deletedBy: null } }
      );
    });
    await ret.save(session ? { session } : {});

    return { deleted: true, returnId: String(ret._id) };
  });
};
