import dotenv from 'dotenv';
import path from 'node:path';
import mongoose from 'mongoose';
import User from '../src/models/User.model.js';
import Category from '../src/models/Category.model.js';
import Expense from '../src/models/Expense.model.js';
import Budget from '../src/models/Budget.model.js';
import { DEFAULT_EXPENSE_CATEGORIES } from '../src/services/category.service.js';

dotenv.config({ path: path.resolve('src/.env') });

const applyChanges = process.argv.includes('--apply');

export const runCategoryMigration = async ({ apply = false, log = console.log } = {}) => {
  const users = await User.find({}).select('_id email name').lean();
  const summary = {
    usersProcessed: users.length,
    categoriesCreated: 0,
    expensesUpdated: 0,
    budgetsUpdated: 0,
    uncategorizedExpenses: 0
  };

  log(`\n=== Category Migration (${apply ? 'APPLY' : 'DRY-RUN'}) ===`);
  log(`Users found: ${users.length}`);

  for (const user of users) {
    const userId = user._id;
    const [existingCats, expenses, budgets] = await Promise.all([
      Category.find({ userId }).lean(),
      Expense.find({
        userId,
        type: { $ne: 'Credit' },
        isWithdrawal: { $ne: true },
        isDeleted: { $ne: true }
      }).lean(),
      Budget.find({ userId }).lean()
    ]);

    const catByNorm = new Map(existingCats.map((c) => [c.normalizedName, c]));
    const neededNames = new Map();

    for (const def of DEFAULT_EXPENSE_CATEGORIES) {
      const norm = def.name.toLowerCase();
      if (!catByNorm.has(norm) && !neededNames.has(norm)) {
        neededNames.set(norm, def);
      }
    }

    for (const exp of expenses) {
      const raw = typeof exp.category === 'string' ? exp.category.trim() : '';
      if (!raw) continue;
      const norm = raw.toLowerCase();
      if (!catByNorm.has(norm) && !neededNames.has(norm)) {
        neededNames.set(norm, { name: raw, icon: 'category', color: '#64748b' });
      }
    }

    for (const b of budgets) {
      const raw = typeof b.category === 'string' ? b.category.trim() : '';
      if (!raw) continue;
      const norm = raw.toLowerCase();
      if (!catByNorm.has(norm) && !neededNames.has(norm)) {
        neededNames.set(norm, { name: raw, icon: 'category', color: '#64748b' });
      }
    }

    const needsUncategorized = expenses.some(
      (e) => !e.categoryId && (!e.category || !String(e.category).trim())
    );
    if (needsUncategorized && !catByNorm.has('uncategorized') && !neededNames.has('uncategorized')) {
      neededNames.set('uncategorized', {
        name: 'Uncategorized',
        icon: 'help_outline',
        color: '#64748b'
      });
    }

    let nextOrder = existingCats.reduce((max, c) => Math.max(max, c.sortOrder || 0), -1) + 1;
    const simulatedIdMap = new Map(existingCats.map((c) => [c.normalizedName, c._id]));

    for (const [norm, spec] of neededNames.entries()) {
      summary.categoriesCreated += 1;
      if (apply) {
        const created = await Category.create({
          userId,
          name: spec.name,
          normalizedName: norm,
          icon: spec.icon || 'category',
          color: spec.color || '#64748b',
          sortOrder: nextOrder,
          isArchived: false
        });
        simulatedIdMap.set(norm, created._id);
        nextOrder += 1;
      } else {
        simulatedIdMap.set(norm, new mongoose.Types.ObjectId());
      }
    }

    const expensesNeedingMigration = expenses.filter((e) => !e.categoryId);
    const budgetsNeedingMigration = budgets.filter((b) => !b.categoryId);

    for (const exp of expensesNeedingMigration) {
      const raw = typeof exp.category === 'string' ? exp.category.trim() : '';
      const norm = raw ? raw.toLowerCase() : 'uncategorized';
      const targetCatId = simulatedIdMap.get(norm) || simulatedIdMap.get('uncategorized');
      if (!raw || norm === 'uncategorized') summary.uncategorizedExpenses += 1;
      summary.expensesUpdated += 1;

      if (apply && targetCatId) {
        await Expense.updateOne(
          { _id: exp._id },
          {
            $set: {
              categoryId: targetCatId,
              category: raw || 'Uncategorized'
            }
          }
        );
      }
    }

    for (const b of budgetsNeedingMigration) {
      const raw = typeof b.category === 'string' ? b.category.trim() : '';
      const norm = raw.toLowerCase();
      const targetCatId = simulatedIdMap.get(norm);
      if (!targetCatId) continue;
      summary.budgetsUpdated += 1;
      if (apply) {
        await Budget.updateOne({ _id: b._id }, { $set: { categoryId: targetCatId } });
      }
    }

    const totalsBefore = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    log(
      `User ${user.email}: existingCats=${existingCats.length}, newCats=${neededNames.size}, expensesToMigrate=${expensesNeedingMigration.length}/${expenses.length}, budgetsToMigrate=${budgetsNeedingMigration.length}/${budgets.length}, totalExpenseAmount=${totalsBefore}`
    );
  }

  log(
    `\n${apply ? 'Migration applied' : 'Dry-run complete'}: categoriesCreated=${summary.categoriesCreated}, expensesUpdated=${summary.expensesUpdated}, budgetsUpdated=${summary.budgetsUpdated}, uncategorized=${summary.uncategorizedExpenses}`
  );
  return summary;
};

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('migrateCategories.mjs')) {
  mongoose
    .connect(process.env.MONGO_URI)
    .then(async () => {
      await runCategoryMigration({ apply: applyChanges });
      await mongoose.disconnect();
    })
    .catch(async (err) => {
      console.error('Migration error:', err);
      await mongoose.disconnect();
      process.exit(1);
    });
}
