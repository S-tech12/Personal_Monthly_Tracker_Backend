import {
  createIpoAccount,
  getIpoAccounts,
  getIpoAccountById,
  getIpoSummaryStats,
  updateIpoAccount,
  deleteIpoAccount,
  verifyIpoAccount
} from '../services/ipoAccount.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const createAccount = async (req, res, next) => {
  try {
    const { nickname, brokerName, balance } = req.body;
    const errors = {};

    if (!nickname || typeof nickname !== 'string' || !nickname.trim()) {
      errors.nickname = 'Account nickname is required';
    }

    if (!brokerName || typeof brokerName !== 'string' || !brokerName.trim()) {
      errors.brokerName = 'Broker or Bank name is required';
    }

    const numBalance = Number(balance);
    if (balance === undefined || balance === null || isNaN(numBalance)) {
      errors.balance = 'Current balance must be a valid number';
    } else if (numBalance < 0) {
      errors.balance = 'Balance cannot be negative';
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        data: errors
      });
    }

    const account = await createIpoAccount(req.user._id, {
      nickname,
      brokerName,
      balance: numBalance
    });

    return apiResponse(res, 201, 'Account created successfully', account);
  } catch (error) {
    next(error);
  }
};

export const getAccounts = async (req, res, next) => {
  try {
    const accounts = await getIpoAccounts(req.user._id);
    return apiResponse(res, 200, 'Accounts retrieved successfully', accounts);
  } catch (error) {
    next(error);
  }
};

export const getAccountsSummary = async (req, res, next) => {
  try {
    const summary = await getIpoSummaryStats(req.user._id);
    return apiResponse(res, 200, 'Account summary retrieved successfully', summary);
  } catch (error) {
    next(error);
  }
};

export const getAccount = async (req, res, next) => {
  try {
    const account = await getIpoAccountById(req.user._id, req.params.id);
    if (!account) {
      return apiResponse(res, 404, 'Account not found');
    }
    return apiResponse(res, 200, 'Account retrieved successfully', account);
  } catch (error) {
    next(error);
  }
};

export const updateAccount = async (req, res, next) => {
  try {
    const account = await updateIpoAccount(req.user._id, req.params.id, req.body);
    if (!account) {
      return apiResponse(res, 404, 'Account not found');
    }
    return apiResponse(res, 200, 'Account updated successfully', account);
  } catch (error) {
    next(error);
  }
};

export const deleteAccount = async (req, res, next) => {
  try {
    const account = await deleteIpoAccount(req.user._id, req.params.id);
    if (!account) {
      return apiResponse(res, 404, 'Account not found');
    }
    return apiResponse(res, 200, 'Account deleted successfully');
  } catch (error) {
    next(error);
  }
};

export const verifyAccount = async (req, res, next) => {
  try {
    const { actualBalance, adjustToActual } = req.body || {};
    const result = await verifyIpoAccount(req.user._id, req.params.id, {
      actualBalance,
      adjustToActual
    });
    if (!result) {
      return apiResponse(res, 404, 'Account not found');
    }
    return apiResponse(res, 200, 'Account verified successfully', result);
  } catch (error) {
    next(error);
  }
};

