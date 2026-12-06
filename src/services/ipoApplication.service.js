import mongoose from 'mongoose';
import IpoApplication from '../models/IpoApplication.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import UpcomingIpo from '../models/UpcomingIpo.model.js';
import IpoLedgerEntry from '../models/IpoLedgerEntry.model.js';
import { getEnrichedIpoAccounts, toPaise, fromPaise } from '../utils/accountBalance.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const parseUpperPriceFromBand = (priceBand) => {
  if (!priceBand || typeof priceBand !== 'string') return 0;
  const matches = priceBand.replace(/,/g, '').match(/\d+(\.\d+)?/g);
  if (!matches || matches.length === 0) return 0;
  return Number(matches[matches.length - 1]) || 0;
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

const getEffectiveAccountBlockedPaise = async (userId, accountId, session) => {
  const q = IpoApplication.find({ userId, accountId, status: 'applied' }).select('amountBlocked appliedAmount').lean();
  if (session) q.session(session);
  const activeApps = await q;
  return activeApps.reduce(
    (sum, a) => sum + toPaise(a.appliedAmount > 0 ? a.appliedAmount : a.amountBlocked),
    0
  );
};

export const applyIpo = async (userId, payload) => {
  const {
    ipoId,
    ipoName,
    entries,
    accountIds,
    amountPerAccount,
    lots: globalLots,
    sharesPerLot: rawSharesPerLot,
    pricePerShare: rawPricePerShare,
    appliedDate,
    allotmentDate,
    resultDate,
    refundDate,
    notes
  } = payload;

  const trimmedName = (ipoName || '').trim();
  if (!trimmedName) {
    throw createHttpError(400, 'IPO name is required');
  }

  const normalizedEntries = Array.isArray(entries) && entries.length > 0
    ? entries.map((e) => ({ accountId: e.accountId, lots: Number(e.lots) }))
    : Array.isArray(accountIds) && accountIds.length > 0
      ? accountIds.map((accountId) => ({ accountId, lots: Number(globalLots) || 1 }))
      : [];

  if (normalizedEntries.length === 0) {
    throw createHttpError(400, 'Select at least one account');
  }

  for (const entry of normalizedEntries) {
    if (!entry.accountId || !mongoose.Types.ObjectId.isValid(entry.accountId)) {
      throw createHttpError(400, 'Invalid account ID in selection');
    }
    if (!Number.isInteger(entry.lots) || entry.lots < 1) {
      throw createHttpError(400, 'Lots must be an integer of at least 1 for every account');
    }
  }

  const seenAccounts = new Set();
  for (const entry of normalizedEntries) {
    const key = String(entry.accountId);
    if (seenAccounts.has(key)) {
      throw createHttpError(400, 'Duplicate account in application request');
    }
    seenAccounts.add(key);
  }

  return runAtomically(async (session, registerRollback) => {
    let sharesPerLot = Number(rawSharesPerLot) || 0;
    let pricePerShare = Number(rawPricePerShare) || 0;

    if (sharesPerLot < 1 || pricePerShare <= 0) {
      const upQuery = ipoId && mongoose.Types.ObjectId.isValid(ipoId)
        ? UpcomingIpo.findOne({ _id: ipoId, userId }).lean()
        : UpcomingIpo.findOne({ userId, companyName: trimmedName }).lean();
      if (session) upQuery.session(session);
      const upcoming = await upQuery;
      if (upcoming) {
        if (sharesPerLot < 1) sharesPerLot = Number(upcoming.shares) || 1;
        if (pricePerShare <= 0) pricePerShare = parseUpperPriceFromBand(upcoming.priceBand);
      }
    }

    if (sharesPerLot < 1) sharesPerLot = 1;

    const legacyLotAmountPaise =
      pricePerShare <= 0 && Number(amountPerAccount) > 0 && (Number(globalLots) || 1) > 0
        ? Math.round(toPaise(amountPerAccount) / (Number(globalLots) || 1))
        : 0;
    const lotValuePaise =
      pricePerShare > 0
        ? sharesPerLot * toPaise(pricePerShare)
        : legacyLotAmountPaise;

    if (lotValuePaise <= 0) {
      throw createHttpError(400, 'Lot value must be greater than 0');
    }

    const resolvedResultDate = (resultDate || allotmentDate || '').trim();
    const resolvedAllotmentDate = (allotmentDate || resolvedResultDate).trim();
    const resolvedRefundDate = (refundDate || resolvedAllotmentDate).trim();
    const resolvedAppliedDate = (appliedDate || new Date().toISOString().slice(0, 10)).trim();

    const docsToCreate = [];

    for (const entry of normalizedEntries) {
      const accQuery = IpoAccount.findOne({ _id: entry.accountId, userId });
      if (session) accQuery.session(session);
      const account = await accQuery;
      if (!account) {
        throw createHttpError(404, 'One or more selected accounts were not found');
      }

      const dupQuery = IpoApplication.findOne({
        userId,
        accountId: account._id,
        ipoName: trimmedName,
        status: 'applied'
      }).lean();
      if (session) dupQuery.session(session);
      const existingDup = await dupQuery;
      if (existingDup) {
        throw createHttpError(
          400,
          `${account.nickname} already has an active application for ${trimmedName}`
        );
      }

      const currentBlockedPaise = await getEffectiveAccountBlockedPaise(userId, account._id, session);
      const freePaise = toPaise(account.balance) - currentBlockedPaise;
      const appliedAmountPaise = entry.lots * lotValuePaise;

      if (appliedAmountPaise > freePaise) {
        throw createHttpError(
          400,
          `Not enough free balance in ${account.nickname}. Required: ₹${fromPaise(appliedAmountPaise).toLocaleString('en-IN')}, Free: ₹${fromPaise(Math.max(0, freePaise)).toLocaleString('en-IN')}`
        );
      }

      const appliedAmount = fromPaise(appliedAmountPaise);
      const prevAccountBlocked = account.blocked || 0;
      account.blocked = fromPaise(currentBlockedPaise + appliedAmountPaise);

      registerRollback(async () => {
        await IpoAccount.updateOne({ _id: account._id, userId }, { $set: { blocked: prevAccountBlocked } });
      });
      await account.save(session ? { session } : {});

      docsToCreate.push({
        userId,
        ipoName: trimmedName,
        accountId: account._id,
        amountBlocked: appliedAmount,
        lots: entry.lots,
        appliedLots: entry.lots,
        sharesPerLot,
        pricePerShare: pricePerShare > 0 ? pricePerShare : fromPaise(lotValuePaise) / sharesPerLot,
        appliedAmount,
        appliedDate: resolvedAppliedDate,
        resultDate: resolvedResultDate,
        allotmentDate: resolvedAllotmentDate,
        refundDate: resolvedRefundDate,
        status: 'applied',
        notes: notes ? notes.trim() : `Applied for ${trimmedName} (${entry.lots} lot${entry.lots > 1 ? 's' : ''})`
      });
    }

    const created = await IpoApplication.insertMany(docsToCreate, session ? { session } : {});
    registerRollback(async () => {
      const ids = created.map((c) => c._id);
      if (ids.length > 0) {
        await IpoApplication.deleteMany({ _id: { $in: ids }, userId });
      }
    });

    return created;
  });
};

export const updateApplicationLots = async (userId, applicationId, rawLots) => {
  const newLots = Number(rawLots);
  if (!Number.isInteger(newLots) || newLots < 1) {
    throw createHttpError(400, 'Lots must be an integer of at least 1');
  }

  return runAtomically(async (session, registerRollback) => {
    const appQuery = IpoApplication.findOne({ _id: applicationId, userId });
    if (session) appQuery.session(session);
    const app = await appQuery;
    if (!app) throw createHttpError(404, 'Application not found');
    if (app.status !== 'applied') {
      throw createHttpError(400, 'Only pending (Applied) applications can have their lots edited');
    }

    const accQuery = IpoAccount.findOne({ _id: app.accountId, userId });
    if (session) accQuery.session(session);
    const account = await accQuery;
    if (!account) throw createHttpError(404, 'Account not found');

    const oldLots = app.appliedLots || app.lots || 1;
    const oldAmountPaise = toPaise(app.appliedAmount > 0 ? app.appliedAmount : app.amountBlocked);
    const lotValuePaise =
      app.sharesPerLot > 0 && app.pricePerShare > 0
        ? app.sharesPerLot * toPaise(app.pricePerShare)
        : Math.round(oldAmountPaise / oldLots);

    const newAmountPaise = newLots * lotValuePaise;
    const diffPaise = newAmountPaise - oldAmountPaise;
    const currentBlockedPaise = await getEffectiveAccountBlockedPaise(userId, account._id, session);
    const freePaise = toPaise(account.balance) - currentBlockedPaise;

    if (diffPaise > 0 && diffPaise > freePaise) {
      throw createHttpError(
        400,
        `Not enough free balance in ${account.nickname}. Additional required: ₹${fromPaise(diffPaise).toLocaleString('en-IN')}, Free: ₹${fromPaise(Math.max(0, freePaise)).toLocaleString('en-IN')}`
      );
    }

    const oldAppSnap = app.toObject();
    const prevBlocked = account.blocked || 0;
    const newAmount = fromPaise(newAmountPaise);

    app.lots = newLots;
    app.appliedLots = newLots;
    app.appliedAmount = newAmount;
    app.amountBlocked = newAmount;
    registerRollback(async () => {
      await IpoApplication.updateOne({ _id: app._id, userId }, { $set: oldAppSnap });
    });
    await app.save(session ? { session } : {});

    account.blocked = Math.max(0, fromPaise(currentBlockedPaise + diffPaise));
    registerRollback(async () => {
      await IpoAccount.updateOne({ _id: account._id, userId }, { $set: { blocked: prevBlocked } });
    });
    await account.save(session ? { session } : {});

    return app;
  });
};

export const deleteApplication = async (userId, applicationId) => {
  return runAtomically(async (session, registerRollback) => {
    const appQuery = IpoApplication.findOne({ _id: applicationId, userId });
    if (session) appQuery.session(session);
    const app = await appQuery;
    if (!app) throw createHttpError(404, 'Application not found');
    if (app.status !== 'applied') {
      throw createHttpError(400, 'Only pending (Applied) applications can be deleted');
    }

    const accQuery = IpoAccount.findOne({ _id: app.accountId, userId });
    if (session) accQuery.session(session);
    const account = await accQuery;

    const oldAppSnap = app.toObject();
    if (account) {
      const currentBlockedPaise = await getEffectiveAccountBlockedPaise(userId, account._id, session);
      const releasePaise = toPaise(app.appliedAmount > 0 ? app.appliedAmount : app.amountBlocked);
      const prevBlocked = account.blocked || 0;
      account.blocked = Math.max(0, fromPaise(currentBlockedPaise - releasePaise));
      registerRollback(async () => {
        await IpoAccount.updateOne({ _id: account._id, userId }, { $set: { blocked: prevBlocked } });
      });
      await account.save(session ? { session } : {});
    }

    await IpoApplication.deleteOne({ _id: app._id, userId }, session ? { session } : {});
    registerRollback(async () => {
      await IpoApplication.create([oldAppSnap]);
    });

    return { deleted: true, id: applicationId };
  });
};

const formatAppDto = (app) => {
  const obj = typeof app.toObject === 'function' ? app.toObject() : app;
  const appliedLots = obj.appliedLots || obj.lots || 1;
  const appliedAmount = obj.appliedAmount > 0 ? obj.appliedAmount : obj.amountBlocked || 0;
  const allottedLots =
    obj.allottedLots !== null && obj.allottedLots !== undefined
      ? obj.allottedLots
      : obj.status === 'allotted'
        ? appliedLots
        : obj.status === 'not_allotted'
          ? 0
          : null;

  return {
    ...obj,
    id: obj._id.toString(),
    appliedLots,
    appliedAmount,
    allottedLots,
    accountNickname: obj.accountId?.nickname || 'Account',
    brokerName: obj.accountId?.brokerName || 'Broker'
  };
};

export const getApplications = async (userId, filter = 'all') => {
  const query = { userId };
  if (filter && filter !== 'all') {
    if (filter === 'allotted') {
      query.status = { $in: ['allotted', 'partly_allotted'] };
    } else {
      query.status = filter;
    }
  }

  const apps = await IpoApplication.find(query)
    .populate('accountId', 'nickname brokerName balance')
    .sort({ createdAt: -1 });

  return apps.map(formatAppDto);
};

const groupAppsByCompany = (apps) => {
  const byCompany = new Map();
  for (const app of apps) {
    const dto = formatAppDto(app);
    const companyName = (dto.ipoName || '').trim() || 'IPO';
    if (!byCompany.has(companyName)) {
      byCompany.set(companyName, {
        companyName,
        date: dto.appliedDate || dto.resultDate || dto.allotmentDate || '',
        totalLots: 0,
        accounts: []
      });
    }
    const group = byCompany.get(companyName);
    group.totalLots += Number(dto.appliedLots) || 0;
    group.accounts.push({
      id: dto.id,
      accountNickname: dto.accountNickname,
      brokerName: dto.brokerName,
      lots: dto.appliedLots,
      appliedLots: dto.appliedLots,
      allottedLots: dto.allottedLots,
      amountBlocked: dto.amountBlocked,
      appliedAmount: dto.appliedAmount,
      status: dto.status
    });
  }
  return Array.from(byCompany.values());
};

export const getApplicationSections = async (userId) => {
  const apps = await IpoApplication.find({
    userId,
    status: { $in: ['applied', 'allotted', 'partly_allotted', 'not_allotted'] }
  })
    .populate('accountId', 'nickname brokerName balance')
    .sort({ createdAt: -1 });

  const applied = groupAppsByCompany(apps.filter((a) => a.status === 'applied'));
  const allotted = groupAppsByCompany(
    apps.filter((a) => a.status === 'allotted' || a.status === 'partly_allotted')
  );
  const notAllotted = groupAppsByCompany(apps.filter((a) => a.status === 'not_allotted'));

  return { applied, allotted, notAllotted };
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

  return apps.map(formatAppDto);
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
    let totalDeductedPaise = 0;
    let totalReleasedPaise = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const item of updates) {
      const { applicationId, status: requestedStatus, allottedLots: rawAllottedLots } = item;
      if (!applicationId || !mongoose.Types.ObjectId.isValid(applicationId)) {
        throw createHttpError(400, 'Invalid application ID');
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
      if (!account) {
        throw createHttpError(404, 'Associated account not found');
      }

      const appliedLots = app.appliedLots || app.lots || 1;
      let allottedLots;
      if (rawAllottedLots !== undefined && rawAllottedLots !== null) {
        allottedLots = Number(rawAllottedLots);
      } else if (requestedStatus === 'allotted') {
        allottedLots = appliedLots;
      } else if (requestedStatus === 'not_allotted') {
        allottedLots = 0;
      } else {
        throw createHttpError(400, 'allottedLots or valid status is required');
      }

      if (!Number.isInteger(allottedLots) || allottedLots < 0 || allottedLots > appliedLots) {
        throw createHttpError(
          400,
          `Invalid allotted lots (${rawAllottedLots}) for ${account.nickname}. Must be an integer between 0 and ${appliedLots}.`
        );
      }

      const prevStatus = app.status;
      const existingAllottedLots =
        app.allottedLots !== null && app.allottedLots !== undefined
          ? app.allottedLots
          : prevStatus === 'allotted'
            ? appliedLots
            : prevStatus === 'not_allotted'
              ? 0
              : null;

      // Idempotency: same result already applied -> skip without deducting twice
      if (prevStatus !== 'applied' && existingAllottedLots === allottedLots) {
        skippedCount += 1;
        results.push({
          applicationId,
          accountNickname: account.nickname,
          brokerName: account.brokerName,
          status: prevStatus,
          allottedLots,
          appliedLots,
          deductedAmount: 0,
          releasedAmount: 0,
          action: 'skipped',
          message: `Skipped ${account.nickname} (already updated with ${allottedLots} allotted lot${allottedLots === 1 ? '' : 's'})`
        });
        continue;
      }

      const oldAppSnapshot = app.toObject();
      const prevAccountBalance = account.balance || 0;
      const prevAccountBlocked = account.blocked || 0;

      const appliedAmount = app.appliedAmount > 0 ? app.appliedAmount : app.amountBlocked || 0;
      const appliedAmountPaise = toPaise(appliedAmount);

      // If correcting an already-updated result, reverse previous effect first
      if (prevStatus !== 'applied') {
        const linkedHoldingQuery = app.holdingId
          ? StockHolding.findOne({ _id: app.holdingId, userId })
          : StockHolding.findOne({ ipoApplicationId: app._id, userId });
        if (session) linkedHoldingQuery.session(session);
        const linkedHolding = await linkedHoldingQuery;

        if (linkedHolding) {
          if (linkedHolding.status === 'sold' || linkedHolding.isWithdrawn) {
            throw createHttpError(
              400,
              `Cannot correct result for ${account.nickname}: shares from this allotment have already been sold or withdrawn.`
            );
          }
          const prevHoldingSnap = linkedHolding.toObject();
          await StockHolding.deleteOne({ _id: linkedHolding._id, userId }, session ? { session } : {});
          registerRollback(async () => {
            await StockHolding.create([prevHoldingSnap]);
          });
        }

        const prevAllottedAmount =
          Number(app.allottedAmount) > 0
            ? Number(app.allottedAmount)
            : prevStatus === 'allotted'
              ? appliedAmount
              : 0;
        const prevReleasedAmount =
          Number(app.releasedAmount) > 0
            ? Number(app.releasedAmount)
            : prevStatus === 'not_allotted'
              ? appliedAmount
              : Math.max(0, appliedAmount - prevAllottedAmount);
        const prevAllottedPaise = toPaise(prevAllottedAmount);
        const prevReleasedPaise = toPaise(prevReleasedAmount);
        account.balance = Math.max(
          0,
          fromPaise(toPaise(account.balance) + prevAllottedPaise - prevReleasedPaise)
        );

        const prevLedgerQuery = IpoLedgerEntry.find({ applicationId: app._id, userId }).lean();
        if (session) prevLedgerQuery.session(session);
        const prevLedgers = await prevLedgerQuery;
        if (prevLedgers.length > 0) {
          await IpoLedgerEntry.deleteMany({ applicationId: app._id, userId }, session ? { session } : {});
          registerRollback(async () => {
            await IpoLedgerEntry.insertMany(prevLedgers);
          });
        }
      }

      const lotValuePaise = appliedLots > 0 ? Math.round(appliedAmountPaise / appliedLots) : 0;
      const allottedAmountPaise = allottedLots * lotValuePaise;
      const releasedAmountPaise = Math.max(0, appliedAmountPaise - allottedAmountPaise);

      const allottedAmount = fromPaise(allottedAmountPaise);
      const releasedAmount = fromPaise(releasedAmountPaise);

      const newStatus =
        allottedLots === appliedLots
          ? 'allotted'
          : allottedLots > 0
            ? 'partly_allotted'
            : 'not_allotted';

      // Update account balances: deduct allottedAmount and add releasedAmount
      if (prevStatus === 'applied') {
        const currentBlockedPaise = await getEffectiveAccountBlockedPaise(userId, account._id, session);
        account.blocked = Math.max(0, fromPaise(currentBlockedPaise - appliedAmountPaise));
      }
      account.balance = Math.max(
        0,
        fromPaise(toPaise(account.balance) - allottedAmountPaise + releasedAmountPaise)
      );

      registerRollback(async () => {
        await IpoAccount.updateOne(
          { _id: account._id, userId },
          { $set: { balance: prevAccountBalance, blocked: prevAccountBlocked } }
        );
      });
      await account.save(session ? { session } : {});

      // Resolve sharesPerLot & pricePerShare for holding creation
      let sharesPerLot = app.sharesPerLot || 1;
      let pricePerShare = app.pricePerShare || 0;
      if (sharesPerLot <= 1 || pricePerShare <= 0) {
        const upQuery = UpcomingIpo.findOne({ userId, companyName: app.ipoName }).lean();
        if (session) upQuery.session(session);
        const upcoming = await upQuery;
        if (upcoming) {
          if (sharesPerLot <= 1 && upcoming.shares > 1) sharesPerLot = Number(upcoming.shares);
          if (pricePerShare <= 0) pricePerShare = parseUpperPriceFromBand(upcoming.priceBand);
        }
      }

      let newHoldingId = null;
      const resultDateObj = app.resultDate ? new Date(`${app.resultDate}T00:00:00Z`) : new Date();
      const safeResultDate = Number.isNaN(resultDateObj.getTime()) ? new Date() : resultDateObj;

      if (allottedLots > 0 && allottedAmountPaise > 0) {
        const qty = allottedLots * sharesPerLot;
        const unitPrice = pricePerShare > 0 ? pricePerShare : fromPaise(allottedAmountPaise) / qty;
        const createdHolding = await StockHolding.create(
          [
            {
              userId,
              accountId: app.accountId,
              stockName: app.ipoName,
              ipoName: app.ipoName,
              ipoApplicationId: app._id,
              quantity: qty,
              buyPrice: unitPrice,
              currentPrice: unitPrice,
              investedAmount: allottedAmount,
              currentValue: allottedAmount,
              status: 'holding',
              purchaseDate: safeResultDate,
              notes:
                newStatus === 'partly_allotted'
                  ? `IPO Partly Allotted (${allottedLots}/${appliedLots} lots)`
                  : `IPO Allotted (${allottedLots} lot${allottedLots > 1 ? 's' : ''})`
            }
          ],
          session ? { session } : {}
        );
        newHoldingId = createdHolding[0]._id;
        registerRollback(async () => {
          await StockHolding.deleteOne({ _id: createdHolding[0]._id, userId });
        });
      }

      // Record audit ledger entries (separate from Expense so budgets/expenses stay untouched)
      const ledgerDocs = [];
      if (allottedAmountPaise > 0) {
        ledgerDocs.push({
          userId,
          accountId: app.accountId,
          applicationId: app._id,
          ipoName: app.ipoName,
          type: 'IPO allotment',
          amount: allottedAmount,
          lots: allottedLots,
          note: `${allottedLots} of ${appliedLots} lot(s) allotted`,
          entryDate: safeResultDate
        });
      }
      if (releasedAmountPaise > 0) {
        ledgerDocs.push({
          userId,
          accountId: app.accountId,
          applicationId: app._id,
          ipoName: app.ipoName,
          type: 'IPO block released',
          amount: releasedAmount,
          lots: appliedLots - allottedLots,
          note: `Unblocked ${appliedLots - allottedLots} unallotted lot(s)`,
          entryDate: safeResultDate
        });
      }
      if (ledgerDocs.length > 0) {
        const createdLedgers = await IpoLedgerEntry.insertMany(ledgerDocs, session ? { session } : {});
        registerRollback(async () => {
          const ids = createdLedgers.map((l) => l._id);
          await IpoLedgerEntry.deleteMany({ _id: { $in: ids }, userId });
        });
      }

      app.status = newStatus;
      app.appliedLots = appliedLots;
      app.appliedAmount = appliedAmount;
      app.sharesPerLot = sharesPerLot;
      app.pricePerShare = pricePerShare;
      app.allottedLots = allottedLots;
      app.allottedAmount = allottedAmount;
      app.releasedAmount = releasedAmount;
      app.amountBlocked = 0;
      app.holdingId = newHoldingId;
      app.resultUpdatedAt = new Date();

      registerRollback(async () => {
        await IpoApplication.updateOne({ _id: app._id, userId }, { $set: oldAppSnapshot });
      });
      await app.save(session ? { session } : {});

      updatedCount += 1;
      totalDeductedPaise += allottedAmountPaise;
      totalReleasedPaise += releasedAmountPaise;

      results.push({
        applicationId,
        accountNickname: account.nickname,
        brokerName: account.brokerName,
        status: newStatus,
        appliedLots,
        allottedLots,
        amount: allottedAmount > 0 ? allottedAmount : releasedAmount,
        deductedAmount: allottedAmount,
        releasedAmount,
        action:
          newStatus === 'allotted'
            ? 'deducted'
            : newStatus === 'partly_allotted'
              ? 'partly_allotted'
              : 'released',
        message:
          newStatus === 'allotted'
            ? `₹${allottedAmount.toLocaleString('en-IN')} deducted from ${account.nickname}`
            : newStatus === 'partly_allotted'
              ? `Deducted ₹${allottedAmount.toLocaleString('en-IN')}, released ₹${releasedAmount.toLocaleString('en-IN')} in ${account.nickname}`
              : `₹${releasedAmount.toLocaleString('en-IN')} unblocked & released in ${account.nickname}`
      });
    }

    const accounts = await getEnrichedIpoAccounts(userId, { session });

    return {
      results,
      accounts,
      summary: {
        updated: updatedCount,
        skipped: skippedCount,
        totalDeducted: fromPaise(totalDeductedPaise),
        totalReleased: fromPaise(totalReleasedPaise)
      }
    };
  });
};
