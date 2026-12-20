import mongoose from 'mongoose';
import dayjs from 'dayjs';
import Category from '../models/Category.model.js';
import Subcategory from '../models/Subcategory.model.js';
import Expense from '../models/Expense.model.js';
import Budget from '../models/Budget.model.js';

const createHttpError = (statusCode, message, data = null) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (data) err.data = data;
  return err;
};

export const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Food', icon: 'restaurant', color: '#00236f' },
  { name: 'Transport', icon: 'directions_car', color: '#006a61' },
  { name: 'Rent', icon: 'home', color: '#1e3a8a' },
  { name: 'Shopping', icon: 'shopping_bag', color: '#8b5cf6' },
  { name: 'Entertainment', icon: 'movie', color: '#eab308' },
  { name: 'Bills', icon: 'receipt_long', color: '#ba1a1a' },
  { name: 'Health', icon: 'medical_services', color: '#10b981' },
  { name: 'Other', icon: 'category', color: '#64748b' }
];

export const SUGGESTED_STARTERS = [
  {
    key: 'vehicle',
    name: 'Vehicle',
    icon: 'directions_car',
    color: '#006a61',
    subcategories: ['Oil change', 'Battery change', 'Petrol filling']
  },
  {
    key: 'household',
    name: 'Household',
    icon: 'home',
    color: '#00236f',
    subcategories: ['Mobile plan', 'Floor finishing', 'Groceries']
  }
];

const isReplicaSetUnsupportedError = (err) => {
  const msg = `${err?.message || ''} ${err?.originalError?.message || ''}`;
  return (
    err?.code === 20 ||
    err?.originalError?.code === 20 ||
    /Transaction numbers are only allowed on a replica set|does not support retryable writes/i.test(msg)
  );
};

const runAtomically = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session, () => {});
    });
    return result;
  } catch (err) {
    if (!isReplicaSetUnsupportedError(err)) throw err;
    const rollbacks = [];
    const registerRollback = (fn) => rollbacks.push(fn);
    try {
      return await work(null, registerRollback);
    } catch (innerErr) {
      for (let i = rollbacks.length - 1; i >= 0; i -= 1) {
        try {
          await rollbacks[i]();
        } catch (rbErr) {
          console.error('[Category Rollback Error]:', rbErr.message);
        }
      }
      throw innerErr;
    }
  } finally {
    await session.endSession();
  }
};

export const validateName = (rawName, label = 'Category') => {
  if (typeof rawName !== 'string') {
    throw createHttpError(400, `${label} name is required`);
  }
  const trimmed = rawName.trim();
  if (trimmed.length < 1) {
    throw createHttpError(400, `${label} name is required`);
  }
  if (trimmed.length > 40) {
    throw createHttpError(400, `${label} name cannot exceed 40 characters`);
  }
  return trimmed;
};

export const ensureDefaultCategoriesForUser = async (userId) => {
  const existingCount = await Category.countDocuments({ userId });
  if (existingCount > 0) return;

  const docs = DEFAULT_EXPENSE_CATEGORIES.map((cat, idx) => ({
    userId,
    name: cat.name,
    normalizedName: cat.name.toLowerCase(),
    icon: cat.icon,
    color: cat.color,
    sortOrder: idx,
    isArchived: false
  }));

  try {
    await Category.insertMany(docs, { ordered: false });
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
};

export const ensureUncategorizedCategory = async (userId, session = null) => {
  const q = Category.findOne({ userId, normalizedName: 'uncategorized' });
  if (session) q.session(session);
  let cat = await q;
  if (!cat) {
    const created = await Category.create(
      [
        {
          userId,
          name: 'Uncategorized',
          normalizedName: 'uncategorized',
          icon: 'help_outline',
          color: '#64748b',
          sortOrder: 999,
          isArchived: false
        }
      ],
      session ? { session } : {}
    );
    cat = created[0];
  } else if (cat.isArchived) {
    cat.isArchived = false;
    await cat.save(session ? { session } : {});
  }
  return cat;
};

export const listCategories = async (userId, { includeArchived = false, search = '' } = {}) => {
  const showArchived = includeArchived === true || includeArchived === 'true';
  const catFilter = { userId, ...(showArchived ? {} : { isArchived: false }) };
  const subFilter = { userId, ...(showArchived ? {} : { isArchived: false }) };

  const startOfMonth = dayjs().startOf('month').toDate();
  const endOfMonth = dayjs().endOf('month').toDate();
  const userObjId = new mongoose.Types.ObjectId(userId);

  const [categories, subcategories, catStats, subStats] = await Promise.all([
    Category.find(catFilter).sort({ sortOrder: 1, name: 1 }).lean(),
    Subcategory.find(subFilter).sort({ sortOrder: 1, name: 1 }).lean(),
    Expense.aggregate([
      {
        $match: {
          userId: userObjId,
          categoryId: { $ne: null },
          type: { $ne: 'Credit' },
          isWithdrawal: { $ne: true },
          isDeleted: { $ne: true }
        }
      },
      {
        $group: {
          _id: '$categoryId',
          expenseCount: { $sum: 1 },
          currentMonthSpent: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $gte: ['$expenseDateTime', startOfMonth] },
                    { $lte: ['$expenseDateTime', endOfMonth] }
                  ]
                },
                '$amount',
                0
              ]
            }
          }
        }
      }
    ]),
    Expense.aggregate([
      {
        $match: {
          userId: userObjId,
          subcategoryId: { $ne: null },
          type: { $ne: 'Credit' },
          isWithdrawal: { $ne: true },
          isDeleted: { $ne: true }
        }
      },
      {
        $group: {
          _id: '$subcategoryId',
          expenseCount: { $sum: 1 },
          currentMonthSpent: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $gte: ['$expenseDateTime', startOfMonth] },
                    { $lte: ['$expenseDateTime', endOfMonth] }
                  ]
                },
                '$amount',
                0
              ]
            }
          }
        }
      }
    ])
  ]);

  const catStatMap = new Map(catStats.map((s) => [String(s._id), s]));
  const subStatMap = new Map(subStats.map((s) => [String(s._id), s]));

  const subsByCat = new Map();
  for (const sub of subcategories) {
    const key = String(sub.categoryId);
    const stat = subStatMap.get(String(sub._id));
    const arr = subsByCat.get(key) || [];
    arr.push({
      id: String(sub._id),
      categoryId: key,
      name: sub.name,
      icon: sub.icon || '',
      color: sub.color || '',
      sortOrder: sub.sortOrder || 0,
      isArchived: Boolean(sub.isArchived),
      expenseCount: stat?.expenseCount || 0,
      currentMonthSpent: stat?.currentMonthSpent || 0,
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt
    });
    subsByCat.set(key, arr);
  }

  const trimmedSearch = typeof search === 'string' ? search.trim().toLowerCase() : '';

  const result = categories.map((cat) => {
    const idStr = String(cat._id);
    const stat = catStatMap.get(idStr);
    const subs = subsByCat.get(idStr) || [];
    return {
      id: idStr,
      name: cat.name,
      icon: cat.icon || 'category',
      color: cat.color || '#64748b',
      sortOrder: cat.sortOrder || 0,
      isArchived: Boolean(cat.isArchived),
      subcategoryCount: subs.length,
      expenseCount: stat?.expenseCount || 0,
      currentMonthSpent: stat?.currentMonthSpent || 0,
      subcategories: subs,
      createdAt: cat.createdAt,
      updatedAt: cat.updatedAt
    };
  });

  if (!trimmedSearch) return result;

  return result
    .map((cat) => {
      const catMatches = cat.name.toLowerCase().includes(trimmedSearch);
      const matchingSubs = cat.subcategories.filter((s) =>
        s.name.toLowerCase().includes(trimmedSearch)
      );
      if (catMatches) return cat;
      if (matchingSubs.length > 0) return { ...cat, subcategories: matchingSubs };
      return null;
    })
    .filter(Boolean);
};

export const createCategory = async (userId, { name, icon, color }) => {
  const cleanName = validateName(name, 'Category');
  const normalizedName = cleanName.toLowerCase();

  const dup = await Category.findOne({ userId, normalizedName }).lean();
  if (dup) {
    throw createHttpError(409, `Category "${cleanName}" already exists`);
  }

  const maxOrderDoc = await Category.findOne({ userId }).sort({ sortOrder: -1 }).select('sortOrder').lean();
  const nextOrder = (maxOrderDoc?.sortOrder ?? -1) + 1;

  try {
    const created = await Category.create({
      userId,
      name: cleanName,
      normalizedName,
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : 'category',
      color: typeof color === 'string' && color.trim() ? color.trim() : '#64748b',
      sortOrder: nextOrder,
      isArchived: false
    });
    return {
      id: String(created._id),
      name: created.name,
      icon: created.icon,
      color: created.color,
      sortOrder: created.sortOrder,
      isArchived: created.isArchived,
      subcategoryCount: 0,
      expenseCount: 0,
      currentMonthSpent: 0,
      subcategories: []
    };
  } catch (err) {
    if (err?.code === 11000) {
      throw createHttpError(409, `Category "${cleanName}" already exists`);
    }
    throw err;
  }
};

export const updateCategory = async (userId, categoryId, { name, icon, color }) => {
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw createHttpError(400, 'Invalid category ID');
  }

  const category = await Category.findOne({ _id: categoryId, userId });
  if (!category) {
    throw createHttpError(404, 'Category not found');
  }

  let nameChanged = false;
  if (name !== undefined) {
    const cleanName = validateName(name, 'Category');
    const normalizedName = cleanName.toLowerCase();
    const dup = await Category.findOne({
      userId,
      normalizedName,
      _id: { $ne: category._id }
    }).lean();
    if (dup) {
      throw createHttpError(409, `Category "${cleanName}" already exists`);
    }
    if (category.name !== cleanName) nameChanged = true;
    category.name = cleanName;
    category.normalizedName = normalizedName;
  }
  if (icon !== undefined && typeof icon === 'string' && icon.trim()) {
    category.icon = icon.trim();
  }
  if (color !== undefined && typeof color === 'string' && color.trim()) {
    category.color = color.trim();
  }

  try {
    await category.save();
  } catch (err) {
    if (err?.code === 11000) {
      throw createHttpError(409, `Category "${category.name}" already exists`);
    }
    throw err;
  }

  if (nameChanged) {
    await Promise.all([
      Expense.updateMany({ userId, categoryId: category._id }, { $set: { category: category.name } }),
      Budget.updateMany({ userId, categoryId: category._id }, { $set: { category: category.name } })
    ]);
  }

  return {
    id: String(category._id),
    name: category.name,
    icon: category.icon,
    color: category.color,
    sortOrder: category.sortOrder,
    isArchived: category.isArchived
  };
};

export const restoreCategory = async (userId, categoryId) => {
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw createHttpError(400, 'Invalid category ID');
  }
  const category = await Category.findOneAndUpdate(
    { _id: categoryId, userId },
    { $set: { isArchived: false } },
    { new: true }
  );
  if (!category) throw createHttpError(404, 'Category not found');

  await Subcategory.updateMany({ userId, categoryId: category._id }, { $set: { isArchived: false } });
  return { id: String(category._id), name: category.name, isArchived: false };
};

export const deleteOrArchiveCategory = async (
  userId,
  categoryId,
  { action, targetCategoryId, targetSubcategoryId } = {}
) => {
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw createHttpError(400, 'Invalid category ID');
  }

  const category = await Category.findOne({ _id: categoryId, userId });
  if (!category) {
    throw createHttpError(404, 'Category not found');
  }

  const [expenseCount, budgetCount] = await Promise.all([
    Expense.countDocuments({ userId, categoryId: category._id, isDeleted: { $ne: true } }),
    Budget.countDocuments({ userId, categoryId: category._id })
  ]);

  if (expenseCount === 0 && budgetCount === 0 && !action) {
    await runAtomically(async (session) => {
      await Subcategory.deleteMany({ userId, categoryId: category._id }, session ? { session } : {});
      await Category.deleteOne({ _id: category._id, userId }, session ? { session } : {});
    });
    return { deleted: true, archived: false, movedExpenses: 0, movedBudgets: 0 };
  }

  if (action === 'archive') {
    await runAtomically(async (session) => {
      category.isArchived = true;
      await category.save(session ? { session } : {});
      await Subcategory.updateMany(
        { userId, categoryId: category._id },
        { $set: { isArchived: true } },
        session ? { session } : {}
      );
    });
    return { deleted: false, archived: true, expenseCount, budgetCount };
  }

  if (action === 'reassign') {
    if (!targetCategoryId || !mongoose.Types.ObjectId.isValid(targetCategoryId)) {
      throw createHttpError(400, 'A valid target category is required to move expenses');
    }
    if (String(targetCategoryId) === String(category._id)) {
      throw createHttpError(400, 'Target category must be different from the category being deleted');
    }

    const targetCat = await Category.findOne({ _id: targetCategoryId, userId });
    if (!targetCat) {
      throw createHttpError(404, 'Target category not found');
    }
    if (targetCat.isArchived) {
      throw createHttpError(400, 'Cannot move expenses into an archived category');
    }

    let targetSub = null;
    if (targetSubcategoryId) {
      if (!mongoose.Types.ObjectId.isValid(targetSubcategoryId)) {
        throw createHttpError(400, 'Invalid target subcategory ID');
      }
      targetSub = await Subcategory.findOne({
        _id: targetSubcategoryId,
        userId,
        categoryId: targetCat._id
      });
      if (!targetSub) {
        throw createHttpError(400, 'Target subcategory does not belong to the target category');
      }
      if (targetSub.isArchived) {
        throw createHttpError(400, 'Cannot move expenses into an archived subcategory');
      }
    }

    return runAtomically(async (session, registerRollback) => {
      const expFilter = { userId, categoryId: category._id };
      const expSnapQuery = Expense.find(expFilter).lean();
      if (session) expSnapQuery.session(session);
      const oldExpenses = await expSnapQuery;

      const expUpdate = await Expense.updateMany(
        expFilter,
        {
          $set: {
            categoryId: targetCat._id,
            category: targetCat.name,
            subcategoryId: targetSub ? targetSub._id : null,
            subcategory: targetSub ? targetSub.name : null
          }
        },
        session ? { session } : {}
      );
      registerRollback(async () => {
        for (const oldExp of oldExpenses) {
          await Expense.updateOne(
            { _id: oldExp._id },
            {
              $set: {
                categoryId: oldExp.categoryId,
                category: oldExp.category,
                subcategoryId: oldExp.subcategoryId || null,
                subcategory: oldExp.subcategory || null
              }
            }
          );
        }
      });

      const sourceBudgetQuery = Budget.findOne({ userId, categoryId: category._id });
      const targetBudgetQuery = Budget.findOne({ userId, categoryId: targetCat._id });
      if (session) {
        sourceBudgetQuery.session(session);
        targetBudgetQuery.session(session);
      }
      const [sourceBudget, targetBudget] = await Promise.all([sourceBudgetQuery, targetBudgetQuery]);
      let movedBudgets = 0;

      if (sourceBudget) {
        movedBudgets = 1;
        if (targetBudget) {
          targetBudget.monthlyLimit += sourceBudget.monthlyLimit;
          await targetBudget.save(session ? { session } : {});
          await Budget.deleteOne({ _id: sourceBudget._id }, session ? { session } : {});
        } else {
          sourceBudget.categoryId = targetCat._id;
          sourceBudget.category = targetCat.name;
          await sourceBudget.save(session ? { session } : {});
        }
      }

      await Subcategory.deleteMany({ userId, categoryId: category._id }, session ? { session } : {});
      await Category.deleteOne({ _id: category._id, userId }, session ? { session } : {});

      return {
        deleted: true,
        archived: false,
        movedExpenses: expUpdate.modifiedCount ?? oldExpenses.length,
        movedBudgets
      };
    });
  }

  throw createHttpError(
    400,
    `Category "${category.name}" is used by ${expenseCount} expense(s)${budgetCount > 0 ? ` and ${budgetCount} budget(s)` : ''}. Choose "Move expenses & delete" or "Archive".`,
    { requiresAction: true, expenseCount, budgetCount }
  );
};

export const createSubcategory = async (userId, categoryId, { name, icon, color }) => {
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw createHttpError(400, 'Invalid category ID');
  }
  const parent = await Category.findOne({ _id: categoryId, userId }).lean();
  if (!parent) {
    throw createHttpError(404, 'Parent category not found');
  }
  if (parent.isArchived) {
    throw createHttpError(400, 'Cannot add a subcategory to an archived category');
  }

  const cleanName = validateName(name, 'Subcategory');
  const normalizedName = cleanName.toLowerCase();

  const dup = await Subcategory.findOne({ userId, categoryId: parent._id, normalizedName }).lean();
  if (dup) {
    throw createHttpError(409, `Subcategory "${cleanName}" already exists in "${parent.name}"`);
  }

  const maxOrderDoc = await Subcategory.findOne({ userId, categoryId: parent._id })
    .sort({ sortOrder: -1 })
    .select('sortOrder')
    .lean();
  const nextOrder = (maxOrderDoc?.sortOrder ?? -1) + 1;

  try {
    const created = await Subcategory.create({
      userId,
      categoryId: parent._id,
      name: cleanName,
      normalizedName,
      icon: typeof icon === 'string' ? icon.trim() : '',
      color: typeof color === 'string' ? color.trim() : '',
      sortOrder: nextOrder,
      isArchived: false
    });
    return {
      id: String(created._id),
      categoryId: String(parent._id),
      name: created.name,
      icon: created.icon,
      color: created.color,
      sortOrder: created.sortOrder,
      isArchived: created.isArchived,
      expenseCount: 0,
      currentMonthSpent: 0
    };
  } catch (err) {
    if (err?.code === 11000) {
      throw createHttpError(409, `Subcategory "${cleanName}" already exists in "${parent.name}"`);
    }
    throw err;
  }
};

export const updateSubcategory = async (userId, subcategoryId, { name, icon, color, categoryId }) => {
  if (!mongoose.Types.ObjectId.isValid(subcategoryId)) {
    throw createHttpError(400, 'Invalid subcategory ID');
  }

  const sub = await Subcategory.findOne({ _id: subcategoryId, userId });
  if (!sub) {
    throw createHttpError(404, 'Subcategory not found');
  }

  if (categoryId !== undefined && String(categoryId) !== String(sub.categoryId)) {
    throw createHttpError(400, 'Changing the parent category of a subcategory is not allowed');
  }

  let nameChanged = false;
  if (name !== undefined) {
    const cleanName = validateName(name, 'Subcategory');
    const normalizedName = cleanName.toLowerCase();
    const dup = await Subcategory.findOne({
      userId,
      categoryId: sub.categoryId,
      normalizedName,
      _id: { $ne: sub._id }
    }).lean();
    if (dup) {
      throw createHttpError(409, `Subcategory "${cleanName}" already exists in this category`);
    }
    if (sub.name !== cleanName) nameChanged = true;
    sub.name = cleanName;
    sub.normalizedName = normalizedName;
  }
  if (icon !== undefined && typeof icon === 'string') {
    sub.icon = icon.trim();
  }
  if (color !== undefined && typeof color === 'string') {
    sub.color = color.trim();
  }

  try {
    await sub.save();
  } catch (err) {
    if (err?.code === 11000) {
      throw createHttpError(409, `Subcategory "${sub.name}" already exists in this category`);
    }
    throw err;
  }

  if (nameChanged) {
    await Expense.updateMany({ userId, subcategoryId: sub._id }, { $set: { subcategory: sub.name } });
  }

  return {
    id: String(sub._id),
    categoryId: String(sub.categoryId),
    name: sub.name,
    icon: sub.icon,
    color: sub.color,
    sortOrder: sub.sortOrder,
    isArchived: sub.isArchived
  };
};

export const restoreSubcategory = async (userId, subcategoryId) => {
  if (!mongoose.Types.ObjectId.isValid(subcategoryId)) {
    throw createHttpError(400, 'Invalid subcategory ID');
  }
  const sub = await Subcategory.findOne({ _id: subcategoryId, userId });
  if (!sub) throw createHttpError(404, 'Subcategory not found');

  const parent = await Category.findOne({ _id: sub.categoryId, userId }).lean();
  if (parent?.isArchived) {
    throw createHttpError(400, 'Restore the parent category before restoring this subcategory');
  }

  sub.isArchived = false;
  await sub.save();
  return { id: String(sub._id), categoryId: String(sub.categoryId), name: sub.name, isArchived: false };
};

export const deleteOrArchiveSubcategory = async (
  userId,
  subcategoryId,
  { action, targetCategoryId, targetSubcategoryId } = {}
) => {
  if (!mongoose.Types.ObjectId.isValid(subcategoryId)) {
    throw createHttpError(400, 'Invalid subcategory ID');
  }

  const sub = await Subcategory.findOne({ _id: subcategoryId, userId });
  if (!sub) {
    throw createHttpError(404, 'Subcategory not found');
  }

  const expenseCount = await Expense.countDocuments({
    userId,
    subcategoryId: sub._id,
    isDeleted: { $ne: true }
  });

  if (expenseCount === 0 && !action) {
    await Subcategory.deleteOne({ _id: sub._id, userId });
    return { deleted: true, archived: false, movedExpenses: 0 };
  }

  if (action === 'archive') {
    sub.isArchived = true;
    await sub.save();
    return { deleted: false, archived: true, expenseCount };
  }

  if (action === 'reassign') {
    const resolvedTargetCatId = targetCategoryId || String(sub.categoryId);
    if (!mongoose.Types.ObjectId.isValid(resolvedTargetCatId)) {
      throw createHttpError(400, 'Invalid target category ID');
    }
    const targetCat = await Category.findOne({ _id: resolvedTargetCatId, userId });
    if (!targetCat || targetCat.isArchived) {
      throw createHttpError(400, 'Target category must exist and not be archived');
    }

    let targetSub = null;
    if (targetSubcategoryId) {
      if (String(targetSubcategoryId) === String(sub._id)) {
        throw createHttpError(400, 'Target subcategory must be different from the one being deleted');
      }
      if (!mongoose.Types.ObjectId.isValid(targetSubcategoryId)) {
        throw createHttpError(400, 'Invalid target subcategory ID');
      }
      targetSub = await Subcategory.findOne({
        _id: targetSubcategoryId,
        userId,
        categoryId: targetCat._id
      });
      if (!targetSub || targetSub.isArchived) {
        throw createHttpError(400, 'Target subcategory must belong to the target category and not be archived');
      }
    }

    return runAtomically(async (session) => {
      const expUpdate = await Expense.updateMany(
        { userId, subcategoryId: sub._id },
        {
          $set: {
            categoryId: targetCat._id,
            category: targetCat.name,
            subcategoryId: targetSub ? targetSub._id : null,
            subcategory: targetSub ? targetSub.name : null
          }
        },
        session ? { session } : {}
      );
      await Subcategory.deleteOne({ _id: sub._id, userId }, session ? { session } : {});
      return {
        deleted: true,
        archived: false,
        movedExpenses: expUpdate.modifiedCount ?? expenseCount
      };
    });
  }

  throw createHttpError(
    400,
    `Subcategory "${sub.name}" is used by ${expenseCount} expense(s). Choose "Move expenses & delete" or "Archive".`,
    { requiresAction: true, expenseCount }
  );
};

export const reorderCategories = async (userId, orderedIds = []) => {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw createHttpError(400, 'orderedIds array is required');
  }
  const ops = orderedIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id, idx) => ({
      updateOne: {
        filter: { _id: id, userId },
        update: { $set: { sortOrder: idx } }
      }
    }));
  if (ops.length > 0) {
    await Category.bulkWrite(ops);
  }
  return { reordered: ops.length };
};

export const reorderSubcategories = async (userId, categoryId, orderedIds = []) => {
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw createHttpError(400, 'Invalid category ID');
  }
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw createHttpError(400, 'orderedIds array is required');
  }
  const ops = orderedIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id, idx) => ({
      updateOne: {
        filter: { _id: id, userId, categoryId },
        update: { $set: { sortOrder: idx } }
      }
    }));
  if (ops.length > 0) {
    await Subcategory.bulkWrite(ops);
  }
  return { reordered: ops.length };
};

export const addStarterPack = async (userId, starterKey) => {
  const starter = SUGGESTED_STARTERS.find((s) => s.key === starterKey);
  if (!starter) {
    throw createHttpError(404, 'Starter pack not found');
  }

  let category = await Category.findOne({ userId, normalizedName: starter.name.toLowerCase() });
  if (!category) {
    const maxOrderDoc = await Category.findOne({ userId }).sort({ sortOrder: -1 }).select('sortOrder').lean();
    category = await Category.create({
      userId,
      name: starter.name,
      normalizedName: starter.name.toLowerCase(),
      icon: starter.icon,
      color: starter.color,
      sortOrder: (maxOrderDoc?.sortOrder ?? -1) + 1,
      isArchived: false
    });
  } else if (category.isArchived) {
    category.isArchived = false;
    await category.save();
  }

  for (let i = 0; i < starter.subcategories.length; i += 1) {
    const subName = starter.subcategories[i];
    const norm = subName.toLowerCase();
    const existingSub = await Subcategory.findOne({
      userId,
      categoryId: category._id,
      normalizedName: norm
    });
    if (!existingSub) {
      await Subcategory.create({
        userId,
        categoryId: category._id,
        name: subName,
        normalizedName: norm,
        sortOrder: i,
        isArchived: false
      });
    } else if (existingSub.isArchived) {
      existingSub.isArchived = false;
      await existingSub.save();
    }
  }

  return await listCategories(userId, { includeArchived: false });
};
