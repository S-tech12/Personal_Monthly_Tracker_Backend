import IpoAccount from '../models/IpoAccount.model.js';

export const createIpoAccount = async (userId, accountData) => {
  const { nickname, brokerName, balance } = accountData;

  const newAccount = new IpoAccount({
    userId,
    nickname: nickname.trim(),
    brokerName: brokerName.trim(),
    balance: Number(balance) || 0,
    lastVerifiedAt: new Date()
  });

  return await newAccount.save();
};

export const getIpoAccounts = async (userId) => {
  return await IpoAccount.find({ userId }).sort({ createdAt: -1 });
};

export const getIpoAccountById = async (userId, accountId) => {
  return await IpoAccount.findOne({ _id: accountId, userId });
};

export const updateIpoAccount = async (userId, accountId, updates) => {
  const allowedUpdates = {};
  if (updates.nickname !== undefined) allowedUpdates.nickname = updates.nickname.trim();
  if (updates.brokerName !== undefined) allowedUpdates.brokerName = updates.brokerName.trim();
  if (updates.balance !== undefined) allowedUpdates.balance = Number(updates.balance);
  if (updates.lastVerifiedAt !== undefined) allowedUpdates.lastVerifiedAt = updates.lastVerifiedAt;

  return await IpoAccount.findOneAndUpdate(
    { _id: accountId, userId },
    { $set: allowedUpdates },
    { new: true, runValidators: true }
  );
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

  return {
    account,
    difference,
    adjusted: Boolean(adjustToActual)
  };
};

