import IpoAccount from '../models/IpoAccount.model.js';
import { getEnrichedIpoAccounts, getIpoAccountsSummary } from '../utils/accountBalance.js';

export const createIpoAccount = async (userId, accountData) => {
  const { nickname, brokerName, balance } = accountData;
  const initialBalance = Number(balance) || 0;

  const newAccount = new IpoAccount({
    userId,
    nickname: nickname.trim(),
    brokerName: brokerName.trim(),
    balance: initialBalance,
    openingBalance: initialBalance,
    lastVerifiedAt: new Date()
  });

  const saved = await newAccount.save();
  return await getEnrichedIpoAccounts(userId, { accountId: saved._id });
};

export const getIpoAccounts = async (userId) => {
  return await getEnrichedIpoAccounts(userId);
};

export const getIpoAccountById = async (userId, accountId) => {
  return await getEnrichedIpoAccounts(userId, { accountId });
};

export const getIpoSummaryStats = async (userId) => {
  return await getIpoAccountsSummary(userId);
};

export const updateIpoAccount = async (userId, accountId, updates) => {
  const allowedUpdates = {};
  if (updates.nickname !== undefined) allowedUpdates.nickname = updates.nickname.trim();
  if (updates.brokerName !== undefined) allowedUpdates.brokerName = updates.brokerName.trim();
  if (updates.balance !== undefined) allowedUpdates.balance = Number(updates.balance);
  if (updates.lastVerifiedAt !== undefined) allowedUpdates.lastVerifiedAt = updates.lastVerifiedAt;

  const updated = await IpoAccount.findOneAndUpdate(
    { _id: accountId, userId },
    { $set: allowedUpdates },
    { new: true, runValidators: true }
  );
  if (!updated) return null;
  return await getEnrichedIpoAccounts(userId, { accountId: updated._id });
};

export const deleteIpoAccount = async (userId, accountId) => {
  return await IpoAccount.findOneAndDelete({ _id: accountId, userId });
};

export const verifyIpoAccount = async (userId, accountId, { actualBalance, adjustToActual = false } = {}) => {
  const account = await IpoAccount.findOne({ _id: accountId, userId });
  if (!account) return null;

  const hasActual = actualBalance !== undefined && actualBalance !== null && !isNaN(Number(actualBalance));
  const numActual = hasActual ? Number(actualBalance) : account.balance;
  if (numActual < 0) {
    const err = new Error('Balance cannot be negative');
    err.statusCode = 400;
    throw err;
  }

  const difference = numActual - account.balance;
  if (adjustToActual && hasActual) {
    account.balance = numActual;
  }

  account.lastVerifiedAt = new Date();
  await account.save();

  const enrichedAccount = await getEnrichedIpoAccounts(userId, { accountId: account._id });

  return {
    account: enrichedAccount,
    difference,
    adjusted: Boolean(adjustToActual)
  };
};

