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
  getMarketUpcomingIpos,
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
  updateTodayStockPrices,
  addPreviousTradingDataHandler,
  getCompaniesSummaryReport,
  getCompanyMonthWiseReport,
  getCompanyDateWiseReport,
  downloadCompanyReportPdf,
  emailCompanyReportHandler
} from '../controllers/stockAccount.controller.js';
import {
  listStockSales,
  createStockSale,
  editStockSale,
  deleteStockSale,
  withdrawSaleProceeds,
  bulkWithdrawSaleProceeds,
  reverseSaleWithdrawal,
  downloadSoldSharesPdf,
  emailSoldSharesReport,
  getAccountLedger
} from '../controllers/stockSale.controller.js';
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
  downloadFinalStatementPdf,
  saveFinalStatementSnapshotHandler,
  listFinalStatementSnapshotsHandler,
  downloadFinalStatementHistoryPdf
} from '../controllers/finalStatement.controller.js';
import {
  getProfitLossSummary,
  downloadProfitLossPdf,
  emailProfitLossReport
} from '../controllers/profitLossSummary.controller.js';
import {
  aiUpload,
  extractUpcomingIpo,
  extractDailyReturns,
  extractStockPrices,
  getAiUsageHandler,
  getAiStatusHandler,
  testAiConnectionHandler,
  saveUpcomingIposBulkHandler,
  saveDailyReturnsImportHandler,
  saveStockPricesBulkHandler
} from '../controllers/ai.controller.js';
import { aiPerMinuteRateLimiter } from '../middlewares/rateLimiter.middleware.js';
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
router.get('/upcoming/market', protect, getMarketUpcomingIpos);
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
router.get('/accounts/:id/ledger', protect, getAccountLedger);
router.get('/stock-accounts', protect, getStockAccounts);
router.get('/stock-accounts/sales', protect, listStockSales);
router.post('/stock-accounts/sales', protect, createStockSale);
router.put('/stock-accounts/sales/:id', protect, editStockSale);
router.delete('/stock-accounts/sales/:id', protect, deleteStockSale);
router.post('/stock-accounts/sales/bulk-withdraw', protect, bulkWithdrawSaleProceeds);
router.post('/stock-accounts/sales/:id/withdraw', protect, withdrawSaleProceeds);
router.post('/stock-accounts/sales/:id/reverse-withdrawal', protect, reverseSaleWithdrawal);
router.get('/stock-accounts/sales/pdf', protect, downloadSoldSharesPdf);
router.post('/stock-accounts/sales/email', protect, emailReportRateLimiter, emailSoldSharesReport);
router.post('/stock-accounts/prices', protect, upsertCompanyPrice);
router.post('/stock-accounts/:accountId/update-today-prices', protect, updateTodayStockPrices);
router.post('/stock-accounts/:accountId/previous-trading-data', protect, addPreviousTradingDataHandler);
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
router.post('/final-statement/snapshot', protect, saveFinalStatementSnapshotHandler);
router.get('/final-statement/snapshots', protect, listFinalStatementSnapshotsHandler);
router.get('/final-statement/history-pdf', protect, downloadFinalStatementHistoryPdf);

// Profit & Loss Summary
router.get('/profit-loss-summary', protect, getProfitLossSummary);
router.get('/profit-loss-summary/pdf', protect, downloadProfitLossPdf);
router.post('/profit-loss-summary/email', protect, emailReportRateLimiter, emailProfitLossReport);

// AI Screenshot Import & Usage Diagnostics
router.post('/extract/upcoming-ipo', protect, aiPerMinuteRateLimiter, aiUpload.array('images', 4), extractUpcomingIpo);
router.post('/extract/daily-returns', protect, aiPerMinuteRateLimiter, aiUpload.array('images', 4), extractDailyReturns);
router.post('/extract/stock-prices', protect, aiPerMinuteRateLimiter, aiUpload.array('images', 4), extractStockPrices);
router.get('/ai/usage', protect, getAiUsageHandler);
router.get('/ai/status/:requestId', protect, getAiStatusHandler);
router.post('/ai/test-connection', protect, aiPerMinuteRateLimiter, testAiConnectionHandler);
router.post('/upcoming/bulk', protect, saveUpcomingIposBulkHandler);
router.post('/daily-returns/import-save', protect, saveDailyReturnsImportHandler);
router.post('/stock-accounts/prices/bulk', protect, saveStockPricesBulkHandler);

export default router;

