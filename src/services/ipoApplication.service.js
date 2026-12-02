import IpoApplication from '../models/IpoApplication.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import Expense from '../models/Expense.model.js';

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
  const results = [];

  for (const item of updates) {
    const { applicationId, status } = item;
    const app = await IpoApplication.findOne({ _id: applicationId, userId });
    if (!app) continue;

    const account = await IpoAccount.findOne({ _id: app.accountId, userId });
    const amount = app.amountBlocked || 0;
    const prevStatus = app.status;

    if (prevStatus === 'applied' && status === 'allotted') {
      if (account) {
        account.balance = Math.max(0, account.balance - amount);
        await account.save();
      }
      app.amountBlocked = 0;
      app.status = 'allotted';
      await app.save();

      if (amount > 0) {
        await Expense.create({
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
      await app.save();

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
      await app.save();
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
};


