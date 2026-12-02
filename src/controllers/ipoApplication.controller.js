import {
  applyIpo as applyIpoService,
  getApplications as getApplicationsService,
  getNeedsActionApplications as getNeedsActionApplicationsService,
  updateApplicationStatus as updateApplicationStatusService,
  bulkUpdateResults as bulkUpdateResultsService
} from '../services/ipoApplication.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const applyIpo = async (req, res, next) => {
  try {
    const { ipoName, accountIds, amountPerAccount } = req.body;
    const errors = {};

    if (!ipoName || typeof ipoName !== 'string' || !ipoName.trim()) {
      errors.ipoName = 'IPO name is required';
    }

    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      errors.accountIds = 'Select at least one account';
    }

    const numAmount = Number(amountPerAccount);
    if (!amountPerAccount || isNaN(numAmount) || numAmount <= 0) {
      errors.amountPerAccount = 'Amount per account must be greater than 0';
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        data: errors
      });
    }

    const applications = await applyIpoService(req.user._id, req.body);
    return apiResponse(res, 201, 'IPO applications submitted successfully', applications);
  } catch (error) {
    next(error);
  }
};

export const getApplications = async (req, res, next) => {
  try {
    const filter = req.query.status || 'all';
    const applications = await getApplicationsService(req.user._id, filter);
    return apiResponse(res, 200, 'Applications retrieved successfully', applications);
  } catch (error) {
    next(error);
  }
};

export const getNeedsAction = async (req, res, next) => {
  try {
    const applications = await getNeedsActionApplicationsService(req.user._id);
    return apiResponse(res, 200, 'Needs action applications retrieved successfully', applications);
  } catch (error) {
    next(error);
  }
};

export const updateStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required'
      });
    }

    const updated = await updateApplicationStatusService(req.user._id, req.params.id, status);
    if (!updated) {
      return apiResponse(res, 404, 'Application not found');
    }

    return apiResponse(res, 200, 'Application status updated successfully', updated);
  } catch (error) {
    next(error);
  }
};

export const updateResultsBulk = async (req, res, next) => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Updates list is required'
      });
    }

    const results = await bulkUpdateResultsService(req.user._id, updates);
    return apiResponse(res, 200, 'IPO results updated and balances adjusted successfully', results);
  } catch (error) {
    next(error);
  }
};


