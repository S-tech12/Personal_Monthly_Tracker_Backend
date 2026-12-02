import {
  getStockAccountsSummary,
  getStockAccountDetail as getStockAccountDetailService,
  createStockHolding as createStockHoldingService,
  updateStockHolding as updateStockHoldingService,
  deleteStockHolding as deleteStockHoldingService,
  recordStockTransaction as recordStockTransactionService
} from '../services/stockAccount.service.js';
import { generateAndEmailStockReport } from '../services/stockReport.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const getStockAccounts = async (req, res, next) => {
  try {
    const accounts = await getStockAccountsSummary(req.user._id);
    return apiResponse(res, 200, 'Stock accounts retrieved successfully', accounts);
  } catch (error) {
    next(error);
  }
};

export const getStockAccountDetail = async (req, res, next) => {
  try {
    const detail = await getStockAccountDetailService(req.user._id, req.params.accountId);
    return apiResponse(res, 200, 'Stock account detail retrieved successfully', detail);
  } catch (error) {
    next(error);
  }
};

export const createStockHolding = async (req, res, next) => {
  try {
    const holding = await createStockHoldingService(req.user._id, req.body);
    return apiResponse(res, 201, 'Stock holding added successfully', holding);
  } catch (error) {
    next(error);
  }
};

export const updateStockHolding = async (req, res, next) => {
  try {
    const updated = await updateStockHoldingService(req.user._id, req.params.id, req.body);
    return apiResponse(res, 200, 'Stock holding updated successfully', updated);
  } catch (error) {
    next(error);
  }
};

export const deleteStockHolding = async (req, res, next) => {
  try {
    const deleted = await deleteStockHoldingService(req.user._id, req.params.id);
    if (!deleted) {
      return apiResponse(res, 404, 'Stock holding not found');
    }
    return apiResponse(res, 200, 'Stock holding deleted successfully');
  } catch (error) {
    next(error);
  }
};

export const recordStockTransaction = async (req, res, next) => {
  try {
    const result = await recordStockTransactionService(req.user._id, req.body);
    return apiResponse(res, 200, 'Account & stock entry updated successfully', result);
  } catch (error) {
    next(error);
  }
};

export const emailStockReport = async (req, res, next) => {
  try {
    const result = await generateAndEmailStockReport(req.user._id, req.body || {});
    return apiResponse(
      res,
      200,
      `Stock report (${result.periodLabel}) sent to ${result.email}`,
      result
    );
  } catch (error) {
    next(error);
  }
};

