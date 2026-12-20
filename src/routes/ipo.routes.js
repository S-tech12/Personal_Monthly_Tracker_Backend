import { Router } from 'express';
import {
  createAccount,
  getAccounts,
  getAccountsSummary,
  getAccount,
  updateAccount,
  deleteAccount,
  verifyAccount
} from '../controllers/ipoAccount.controller.js';
import {
  createUpcomingIpo,
  getUpcomingIpos,
  getUpcomingIpo,
  updateUpcomingIpo,
  deleteUpcomingIpo
} from '../controllers/upcomingIpo.controller.js';
import {
  applyIpo,
  getApplications,
  getApplicationSections,
  getNeedsAction,
  updateApplicationLots,
  deleteApplication,
  updateStatus,
  updateResultsBulk
} from '../controllers/ipoApplication.controller.js';
import {
  getStockAccounts,
  getStockAccountDetail,
  createStockHolding,
  updateStockHolding,
  deleteStockHolding,
  recordStockTransaction,
  emailStockReport,
  upsertCompanyPrice,
  getCompaniesSummaryReport,
  getCompanyMonthWiseReport,
  getCompanyDateWiseReport,
  downloadCompanyReportPdf,
  emailCompanyReportHandler
} from '../controllers/stockAccount.controller.js';
import { emailReportRateLimiter } from '../middlewares/rateLimiter.middleware.js';
import {
  upsertTodayReturns,
  getTodayReturns,
  getCurrentWeekReturns,
  getHistoryReturns
} from '../controllers/dailyReturn.controller.js';
import {
  getMonthlyReport,
  downloadMonthlyReportPdf,
  emailMonthlyReport
} from '../controllers/monthlyReport.controller.js';
import {
  getFinalStatement,
  downloadFinalStatementPdf
} from '../controllers/finalStatement.controller.js';
import { protect } from '../middlewares/auth.middleware.js';

const router = Router();

// Accounts CRUD
router.post('/accounts', protect, createAccount);
router.get('/accounts', protect, getAccounts);
router.get('/accounts/summary', protect, getAccountsSummary);
router.get('/accounts/:id', protect, getAccount);
router.put('/accounts/:id', protect, updateAccount);
router.delete('/accounts/:id', protect, deleteAccount);
router.post('/accounts/:id/verify', protect, verifyAccount);

// Upcoming IPOs CRUD
router.post('/upcoming', protect, createUpcomingIpo);
router.get('/upcoming', protect, getUpcomingIpos);
router.get('/upcoming/:id', protect, getUpcomingIpo);
router.put('/upcoming/:id', protect, updateUpcomingIpo);
router.delete('/upcoming/:id', protect, deleteUpcomingIpo);

// Applications & Needs Action
router.post('/applications', protect, applyIpo);
router.get('/applications', protect, getApplications);
router.get('/applications/sections', protect, getApplicationSections);
router.get('/applications/needs-action', protect, getNeedsAction);
router.post('/applications/update-results', protect, updateResultsBulk);
router.put('/applications/:id', protect, updateApplicationLots);
router.delete('/applications/:id', protect, deleteApplication);
router.put('/applications/:id/status', protect, updateStatus);

// Stock Accounts & Holdings
router.get('/stock-accounts', protect, getStockAccounts);
router.post('/stock-accounts/prices', protect, upsertCompanyPrice);
router.get('/stock-accounts/company-report/summary', protect, getCompaniesSummaryReport);
router.get('/stock-accounts/company-report/monthly', protect, getCompanyMonthWiseReport);
router.get('/stock-accounts/company-report/daily', protect, getCompanyDateWiseReport);
router.get('/stock-accounts/company-report/pdf', protect, downloadCompanyReportPdf);
router.post('/stock-accounts/company-report/email', protect, emailReportRateLimiter, emailCompanyReportHandler);
router.post('/stock-accounts/email-report', protect, emailStockReport);
router.post('/stock-accounts/transaction', protect, recordStockTransaction);
router.post('/stock-accounts/holdings', protect, createStockHolding);
router.put('/stock-accounts/holdings/:id', protect, updateStockHolding);
router.delete('/stock-accounts/holdings/:id', protect, deleteStockHolding);
router.get('/stock-accounts/:accountId', protect, getStockAccountDetail);

// Daily Returns & History
router.post('/daily-returns/today', protect, upsertTodayReturns);
router.get('/daily-returns/today', protect, getTodayReturns);
router.get('/daily-returns/current-week', protect, getCurrentWeekReturns);
router.get('/daily-returns/history', protect, getHistoryReturns);

// Monthly Report
router.get('/monthly-report', protect, getMonthlyReport);
router.get('/monthly-report/pdf', protect, downloadMonthlyReportPdf);
router.post('/monthly-report/email', protect, emailMonthlyReport);

// Final Statement of Account
router.get('/final-statement', protect, getFinalStatement);
router.get('/final-statement/pdf', protect, downloadFinalStatementPdf);

export default router;

