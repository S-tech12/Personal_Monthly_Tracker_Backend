import { Router } from 'express';
import {
  sendCurrentMonthReport,
  sendVoiceRequestedReport,
  sendCrDrReport,
  getCategorySpending,
  getCategorySpendingDrilldown,
  downloadCategorySpendingPdf,
  emailCategorySpending
} from '../controllers/report.controller.js';
import { protect } from '../middlewares/auth.middleware.js';
import { emailReportRateLimiter } from '../middlewares/rateLimiter.middleware.js';

const router = Router();

router.post('/current-month', protect, sendCurrentMonthReport);
router.post('/voice-request', protect, sendVoiceRequestedReport);
router.post('/cr-dr', protect, sendCrDrReport);
router.get('/category-spending', protect, getCategorySpending);
router.get('/category-spending/expenses', protect, getCategorySpendingDrilldown);
router.get('/category-spending/pdf', protect, downloadCategorySpendingPdf);
router.post('/category-spending/email', protect, emailReportRateLimiter, emailCategorySpending);

export default router;
