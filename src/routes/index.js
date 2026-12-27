import express from 'express';
import authRoutes from './auth.routes.js';
import expenseRoutes from './expense.routes.js';
import settingsRoutes from './settings.routes.js';
import budgetRoutes from './budget.routes.js';
import reportRoutes from './report.routes.js';
import familyRoutes from './family.routes.js';
import voiceCommandRoutes from './voiceCommand.routes.js';
import ipoRoutes from './ipo.routes.js';
import categoryRoutes from './category.routes.js';

const router = express.Router();

router.get('/health', (req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

router.use('/auth', authRoutes);
router.use('/expenses', expenseRoutes);
router.use('/settings', settingsRoutes);

// Other routes will be mounted here later
router.use('/budgets', budgetRoutes);
router.use('/reports', reportRoutes);
router.use('/family', familyRoutes);
router.use('/voice-command', voiceCommandRoutes);
router.use('/ipo', ipoRoutes);
router.use('/categories', categoryRoutes);

export default router;
