import mongoose from 'mongoose';
import IpoApplication from '../models/IpoApplication.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import Expense from '../models/Expense.model.js';
import StockHolding from '../models/StockHolding.model.js';
import UpcomingIpo from '../models/UpcomingIpo.model.js';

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
    if (!isReplicaSetUnsupportedError(err)) throw err;
    const rollbacks = [];
    const registerRollback = (fn) => rollbacks.push(fn);
    try {
      return await work(null, registerRollback);
    } catch (innerErr) {
      for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
        try {
          await rollbacks[i]();
        } catch (rbErr) {
          console.error('[Rollback Error]:', rbErr.message);
        }
      }
      throw innerErr;
    }
  } finally {
    await session.endSession();
  }
};

export const applyIpo = async (userId, payload) => {
  const {
    ipoName,
    accountIds,
    amountPerAccount,
    lots,
    appliedDate,
    allotmentDate,
    resultDate,
    refundDate,
    notes
  } = payload;

  const resolvedResultDate = resultDate || allotmentDate;

  const docs = accountIds.map((accountId) => ({
    userId,
    ipoName: ipoName.trim(),
    accountId,
    amountBlocked: Number(amountPerAccount) || 0,
    lots: Number(lots) || 1,
    appliedDate: appliedDate.trim(),
    resultDate: resolvedResultDate.trim(),
    allotmentDate: allotmentDate.trim(),
    refundDate: refundDate.trim(),
    status: 'applied',
    notes: notes ? notes.trim() : ''
  }));

  return await IpoApplication.insertMany(docs);
};

export const getApplications = async (userId, filter = 'all') => {
  const query = { userId };
  if (filter && filter !== 'all') {
    query.status = filter;
  }

  const apps = await IpoApplication.find(query)
    .populate('accountId', 'nickname brokerName balance')
    .sort({ createdAt: -1 });

  return apps.map((app) => ({
    ...app.toObject(),
    id: app._id.toString(),
    accountNickname: app.accountId?.nickname || 'Account',
    brokerName: app.accountId?.brokerName || 'Broker'
  }));
};

export const getNeedsActionApplications = async (userId) => {
  const today = new Date().toISOString().split('T')[0];

  const apps = await IpoApplication.find({
    userId,
    status: 'applied',
    $or: [
      { allotmentDate: { $lte: today } },
      { resultDate: { $lte: today } },
      { refundDate: { $lte: today } }
    ]
  })
    .populate('accountId', 'nickname brokerName balance')
    .sort({ allotmentDate: 1 });

  return apps.map((app) => ({
    ...app.toObject(),
    id: app._id.toString(),
    accountNickname: app.accountId?.nickname || 'Account',
    brokerName: app.accountId?.brokerName || 'Broker'
  }));
};

export const updateApplicationStatus = async (userId, applicationId, status) => {
  if (status === 'allotted' || status === 'not_allotted') {
    await bulkUpdateResults(userId, [{ applicationId, status }]);
    return await IpoApplication.findOne({ _id: applicationId, userId });
  }
  return await IpoApplication.findOneAndUpdate(
    { _id: applicationId, userId },
    { $set: { status } },
    { new: true, runValidators: true }
  );
};

export const bulkUpdateResults = async (userId, updates) => {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw createHttpError(400, 'Select at least one application to update');
  }

  return runAtomically(async (session, registerRollback) => {
    const results = [];

    for (const item of updates) {
      const { applicationId, status } = item;
      if (!applicationId || !mongoose.Types.ObjectId.isValid(applicationId)) {
        throw createHttpError(400, 'Invalid application ID');
      }
      if (status !== 'allotted' && status !== 'not_allotted') {
        throw createHttpError(400, 'Status must be allotted or not_allotted');
      }

      const appQuery = IpoApplication.findOne({ _id: applicationId, userId });
      if (session) appQuery.session(session);
      const app = await appQuery;
      if (!app) {
        throw createHttpError(404, 'Application not found or does not belong to the user');
      }

      const accQuery = IpoAccount.findOne({ _id: app.accountId, userId });
      if (session) accQuery.session(session);
      const account = await accQuery;

      const amount = app.amountBlocked || 0;
      const prevStatus = app.status;
      const oldAppSnapshot = app.toObject();

      if (prevStatus === 'applied' && status === 'allotted') {
        if (account) {
          const initialBal = account.balance;
          account.balance = Math.max(0, account.balance - amount);
          registerRollback(async () => {
            await IpoAccount.updateOne({ _id: account._id, userId }, { $set: { balance: initialBal } });
          });
          await account.save(session ? { session } : {});
        }
        app.amountBlocked = 0;
        app.status = 'allotted';
        registerRollback(async () => {
          await IpoApplication.updateOne({ _id: app._id, userId }, { $set: oldAppSnapshot });
        });
        await app.save(session ? { session } : {});

        if (amount > 0) {
          const createdExp = await Expense.create(
            [
              {
                userId,
                title: `${app.ipoName} (IPO Allotted)`,
                category: 'Stock Market',
                amount,
                currency: 'INR',
                type: 'Debit',
                ipoAccountId: app.accountId || null,
                expenseDateTime: new Date(),
                source: 'manual',
                description: `IPO allotment (${app.lots || 1} lot${(app.lots || 1) > 1 ? 's' : ''}) - ${account?.nickname || 'Account'}`
              }
            ],
            session ? { session } : {}
          );
          registerRollback(async () => {
            await Expense.deleteOne({ _id: createdExp[0]._id, userId });
          });

          const upcomingQuery = UpcomingIpo.findOne({ userId, companyName: app.ipoName }).lean();
          if (session) upcomingQuery.session(session);
          const upcoming = await upcomingQuery;
          const qty = (upcoming?.shares || 1) * (app.lots || 1);
          const unitPrice = qty > 0 ? amount / qty : amount;
          const createdHolding = await StockHolding.create(
            [
              {
                userId,
                accountId: app.accountId,
                stockName: app.ipoName,
                quantity: qty,
                buyPrice: unitPrice,
                currentPrice: unitPrice,
                investedAmount: amount,
                currentValue: amount,
                status: 'holding',
                purchaseDate: new Date(),
                notes: 'IPO Allotted'
              }
            ],
            session ? { session } : {}
          );
          registerRollback(async () => {
            await StockHolding.deleteOne({ _id: createdHolding[0]._id, userId });
          });
        }

        results.push({
          applicationId,
          accountNickname: account?.nickname || 'Account',
          brokerName: account?.brokerName || 'Broker',
          status: 'allotted',
          amount,
          action: 'deducted',
          message: `₹${amount.toLocaleString('en-IN')} deducted from ${account?.nickname || 'Account'}`
        });
      } else if (prevStatus === 'applied' && status === 'not_allotted') {
        app.amountBlocked = 0;
        app.status = 'not_allotted';
        registerRollback(async () => {
          await IpoApplication.updateOne({ _id: app._id, userId }, { $set: oldAppSnapshot });
        });
        await app.save(session ? { session } : {});

        results.push({
          applicationId,
          accountNickname: account?.nickname || 'Account',
          brokerName: account?.brokerName || 'Broker',
          status: 'not_allotted',
          amount,
          action: 'released',
          message: `₹${amount.toLocaleString('en-IN')} unblocked & released in ${account?.nickname || 'Account'}`
        });
      } else {
        app.status = status;
        registerRollback(async () => {
          await IpoApplication.updateOne({ _id: app._id, userId }, { $set: oldAppSnapshot });
        });
        await app.save(session ? { session } : {});
        results.push({
          applicationId,
          accountNickname: account?.nickname || 'Account',
          brokerName: account?.brokerName || 'Broker',
          status,
          amount,
          action: 'updated',
          message: `Status updated for ${account?.nickname || 'Account'}`
        });
      }
    }

    return results;
  });
};


