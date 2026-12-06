import {
  applyIpo as applyIpoService,
  getApplications as getApplicationsService,
  getApplicationSections as getApplicationSectionsService,
  getNeedsActionApplications as getNeedsActionApplicationsService,
  updateApplicationLots as updateApplicationLotsService,
  deleteApplication as deleteApplicationService,
  updateApplicationStatus as updateApplicationStatusService,
  bulkUpdateResults as bulkUpdateResultsService
} from '../services/ipoApplication.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const applyIpo = async (req, res, next) => {
  try {
    const { ipoName, entries, accountIds, amountPerAccount } = req.body;
    const errors = {};

    if (!ipoName || typeof ipoName !== 'string' || !ipoName.trim()) {
      errors.ipoName = 'IPO name is required';
    }

    const hasEntries = Array.isArray(entries) && entries.length > 0;
    const hasLegacy = Array.isArray(accountIds) && accountIds.length > 0;
    if (!hasEntries && !hasLegacy) {
      errors.accountIds = 'Select at least one account';
    }

    if (hasLegacy && !hasEntries) {
      const numAmount = Number(amountPerAccount);
      if (!amountPerAccount || isNaN(numAmount) || numAmount <= 0) {
        errors.amountPerAccount = 'Amount per account must be greater than 0';
      }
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

export const getApplicationSections = async (req, res, next) => {
  try {
    const sections = await getApplicationSectionsService(req.user._id);
    return apiResponse(res, 200, 'Application sections retrieved successfully', sections);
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

export const updateApplicationLots = async (req, res, next) => {
  try {
    const { lots } = req.body || {};
    const updated = await updateApplicationLotsService(req.user._id, req.params.id, lots);
    return apiResponse(res, 200, 'Application lots updated successfully', updated);
  } catch (error) {
    next(error);
  }
};

export const deleteApplication = async (req, res, next) => {
  try {
    const result = await deleteApplicationService(req.user._id, req.params.id);
    return apiResponse(res, 200, 'Application deleted and blocked funds released', result);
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


