import {
  getStockAccountsSummary,
  getStockAccountDetail as getStockAccountDetailService,
  createStockHolding as createStockHoldingService,
  updateStockHolding as updateStockHoldingService,
  deleteStockHolding as deleteStockHoldingService,
  recordStockTransaction as recordStockTransactionService,
  upsertStockPriceHistory,
  updateAccountTodayPrices as updateAccountTodayPricesService,
  addPreviousTradingData as addPreviousTradingDataService
} from '../services/stockAccount.service.js';
import { generateAndEmailStockReport } from '../services/stockReport.service.js';
import * as companyReportService from '../services/companyReport.service.js';
import User from '../models/User.model.js';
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

export const upsertCompanyPrice = async (req, res, next) => {
  try {
    const { company, date, price } = req.body || {};
    const record = await upsertStockPriceHistory(req.user._id, company, date, price);
    return apiResponse(res, 200, 'Company closing price saved', record);
  } catch (error) {
    next(error);
  }
};

export const updateTodayStockPrices = async (req, res, next) => {
  try {
    const usePreviousDay = Boolean(req.body?.usePreviousDay);
    const result = await updateAccountTodayPricesService(req.user._id, req.params.accountId, {
      usePreviousDay
    });
    return apiResponse(res, 200, result.message, result);
  } catch (error) {
    next(error);
  }
};

export const addPreviousTradingDataHandler = async (req, res, next) => {
  try {
    const result = await addPreviousTradingDataService(req.user._id, {
      ...(req.body || {}),
      accountId: req.params.accountId || req.body?.accountId
    });
    const priceMsg = result.priceSync.savedCount > 0
      ? ` & ${result.priceSync.savedCount} historical price(s) synced`
      : result.priceSync.error
        ? ` (price sync skipped: ${result.priceSync.error})`
        : '';
    return apiResponse(
      res,
      201,
      `Previous trading data saved for ${result.stockName}${priceMsg}`,
      result
    );
  } catch (error) {
    next(error);
  }
};

export const getCompaniesSummaryReport = async (req, res, next) => {
  try {
    const companies = await companyReportService.getCompaniesReportSummary(req.user._id, {
      accountId: req.query.accountId,
      combine: req.query.combine
    });
    return apiResponse(res, 200, 'Companies summary retrieved', { companies });
  } catch (error) {
    next(error);
  }
};

export const getCompanyMonthWiseReport = async (req, res, next) => {
  try {
    const data = await companyReportService.getCompanyMonthReport(req.user._id, req.query);
    return apiResponse(res, 200, 'Company month-wise report retrieved', data);
  } catch (error) {
    next(error);
  }
};

export const getCompanyDateWiseReport = async (req, res, next) => {
  try {
    const data = await companyReportService.getCompanyDateReport(req.user._id, req.query);
    return apiResponse(res, 200, 'Company date-wise report retrieved', data);
  } catch (error) {
    next(error);
  }
};

export const downloadCompanyReportPdf = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).lean();
    const [monthReport, dateReport] = await Promise.all([
      companyReportService.getCompanyMonthReport(req.user._id, {
        company: req.query.company,
        accountId: req.query.accountId,
        accountIds: req.query.accountIds,
        from: req.query.monthFrom,
        to: req.query.monthTo
      }),
      companyReportService.getCompanyDateReport(req.user._id, {
        company: req.query.company,
        accountId: req.query.accountId,
        accountIds: req.query.accountIds,
        from: req.query.dateFrom,
        to: req.query.dateTo,
        onlyWithPrice: req.query.onlyWithPrice,
        includeAll: 'true'
      })
    ]);
    const pdfBuffer = await companyReportService.generateCompanyReportPdfBuffer(user, monthReport, dateReport);
    const safeName = monthReport.company.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Company_Report_${safeName}_${monthReport.accountFilePart}_${dateReport.range.from}_to_${dateReport.range.to}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(pdfBuffer);
  } catch (error) {
    next(error);
  }
};

export const emailCompanyReportHandler = async (req, res, next) => {
  try {
    const { recipients, message, ...query } = req.body || {};
    const result = await companyReportService.emailCompanyReport(req.user._id, query, {
      recipients,
      message
    });
    return apiResponse(res, 200, `Company report sent to ${result.recipients.join(', ')}`, result);
  } catch (error) {
    next(error);
  }
};

