import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import Expense from '../models/Expense.model.js';
import Category from '../models/Category.model.js';
import Subcategory from '../models/Subcategory.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import User from '../models/User.model.js';
import { transporter } from '../config/mailer.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const toPaise = (rupees) => Math.round((Number(rupees) || 0) * 100);
const fromPaise = (paise) => Math.round(paise) / 100;

const FONT_CANDIDATES = [
  { regular: 'C:\\Windows\\Fonts\\segoeui.ttf', bold: 'C:\\Windows\\Fonts\\segoeuib.ttf' },
  { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' },
  { regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' },
  { regular: '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', bold: '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf' }
];

const resolveFonts = () => {
  for (const pair of FONT_CANDIDATES) {
    if (fs.existsSync(pair.regular) && fs.existsSync(pair.bold)) return pair;
  }
  return null;
};

export const formatINR = (val, currencySymbol = '₹') => {
  const num = Number(val) || 0;
  const abs = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  return num < 0 ? `-${currencySymbol}${abs}` : `${currencySymbol}${abs}`;
};

const getTodayIst = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

const toIstDateString = (exp) => {
  if (typeof exp.transactionDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(exp.transactionDate)) {
    return exp.transactionDate;
  }
  const dt = exp.expenseDateTime ? new Date(exp.expenseDateTime) : new Date(exp.createdAt || Date.now());
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(dt);
};

const addDaysIso = (isoDate, deltaDays) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
};

const diffDaysInclusive = (fromIso, toIso) => {
  const [y1, m1, d1] = fromIso.split('-').map(Number);
  const [y2, m2, d2] = toIso.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((t2 - t1) / 86400000) + 1;
};

const parseIdList = (raw) => {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  return [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
};

const validateAndParseFilters = async (userId, query = {}) => {
  const todayIst = getTodayIst();
  const defaultFrom = `${todayIst.slice(0, 7)}-01`;
  const from = (query.from || defaultFrom).trim();
  const to = (query.to || todayIst).trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw createHttpError(400, 'From and To dates must be in YYYY-MM-DD format');
  }
  if (from > to) {
    throw createHttpError(400, 'From date cannot be after To date');
  }

  const days = diffDaysInclusive(from, to);
  if (days > 1827) {
    throw createHttpError(400, 'Date range cannot exceed 5 years');
  }

  const categoryIds = parseIdList(query.categoryIds);
  const subcategoryIds = parseIdList(query.subcategoryIds);
  const accountIds = parseIdList(query.accountIds);

  for (const id of [...categoryIds, ...subcategoryIds, ...accountIds]) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw createHttpError(400, `Invalid ID in filters: ${id}`);
    }
  }

  const [ownedCats, ownedSubs, ownedAccs] = await Promise.all([
    categoryIds.length > 0
      ? Category.find({ _id: { $in: categoryIds }, userId }).select('_id name isArchived').lean()
      : Promise.resolve([]),
    subcategoryIds.length > 0
      ? Subcategory.find({ _id: { $in: subcategoryIds }, userId }).select('_id name categoryId isArchived').lean()
      : Promise.resolve([]),
    accountIds.length > 0
      ? IpoAccount.find({ _id: { $in: accountIds }, userId }).select('_id nickname').lean()
      : Promise.resolve([])
  ]);

  if (ownedCats.length !== categoryIds.length) {
    throw createHttpError(404, 'One or more selected categories do not belong to the user');
  }
  if (ownedSubs.length !== subcategoryIds.length) {
    throw createHttpError(404, 'One or more selected subcategories do not belong to the user');
  }
  if (ownedAccs.length !== accountIds.length) {
    throw createHttpError(404, 'One or more selected accounts do not belong to the user');
  }

  if (categoryIds.length > 0 && ownedSubs.length > 0) {
    const catSet = new Set(categoryIds);
    for (const sub of ownedSubs) {
      if (!catSet.has(String(sub.categoryId))) {
        throw createHttpError(400, `Subcategory "${sub.name}" does not belong to the selected categories`);
      }
    }
  }

  const prevTo = addDaysIso(from, -1);
  const prevFrom = addDaysIso(prevTo, -(days - 1));

  return {
    from,
    to,
    days,
    prevFrom,
    prevTo,
    categoryIds,
    subcategoryIds,
    accountIds,
    ownedCats,
    ownedSubs,
    ownedAccs,
    includePrevious: query.includePrevious !== 'false' && query.includePrevious !== false,
    noSubcategory: query.noSubcategory === 'true' || query.noSubcategory === true
  };
};

const fetchFilteredExpensesInWindow = async (userId, fromIso, toIso, filters) => {
  // Pad UTC window by +/- 1 day so IST boundary entries (e.g. 23:30 IST) are never missed,
  // then filter strictly by IST date string below.
  const paddedStart = new Date(`${addDaysIso(fromIso, -1)}T00:00:00Z`);
  const paddedEnd = new Date(`${addDaysIso(toIso, 1)}T23:59:59.999Z`);

  const mongoQuery = {
    userId: new mongoose.Types.ObjectId(userId),
    type: { $ne: 'Credit' },
    isWithdrawal: { $ne: true },
    isDeleted: { $ne: true },
    category: { $ne: 'Stock Market' },
    $or: [
      { transactionDate: { $gte: fromIso, $lte: toIso } },
      { expenseDateTime: { $gte: paddedStart, $lte: paddedEnd } }
    ]
  };

  if (filters.categoryIds.length > 0) {
    mongoQuery.categoryId = { $in: filters.categoryIds.map((id) => new mongoose.Types.ObjectId(id)) };
  }
  if (filters.noSubcategory) {
    mongoQuery.subcategoryId = null;
  } else if (filters.subcategoryIds.length > 0) {
    mongoQuery.subcategoryId = { $in: filters.subcategoryIds.map((id) => new mongoose.Types.ObjectId(id)) };
  }

  if (filters.accountIds.length > 0) {
    const includesCash = filters.accountIds.includes('cash');
    const objAccIds = filters.accountIds
      .filter((id) => id !== 'cash')
      .map((id) => new mongoose.Types.ObjectId(id));
    if (includesCash && objAccIds.length > 0) {
      mongoQuery.$and = [
        { $or: [{ ipoAccountId: { $in: objAccIds } }, { paymentMethod: 'cash' }] }
      ];
    } else if (objAccIds.length > 0) {
      mongoQuery.ipoAccountId = { $in: objAccIds };
    }
  }

  const docs = await Expense.find(mongoQuery)
    .populate('categoryId', 'name icon color isArchived')
    .populate('subcategoryId', 'name isArchived')
    .populate('ipoAccountId', 'nickname brokerName')
    .lean();

  return docs.filter((doc) => {
    const istDate = toIstDateString(doc);
    return istDate >= fromIso && istDate <= toIso;
  });
};

const computeChangePct = (currentPaise, prevPaise) => {
  if (!prevPaise || prevPaise <= 0) return null;
  return Math.round(((currentPaise - prevPaise) / prevPaise) * 1000) / 10;
};

export const getCategorySpendingReport = async (userId, query = {}) => {
  const filters = await validateAndParseFilters(userId, query);

  const [currentDocs, prevDocs] = await Promise.all([
    fetchFilteredExpensesInWindow(userId, filters.from, filters.to, filters),
    filters.includePrevious
      ? fetchFilteredExpensesInWindow(userId, filters.prevFrom, filters.prevTo, filters)
      : Promise.resolve([])
  ]);

  const prevCatMap = new Map();
  const prevSubMap = new Map();
  let prevTotalPaise = 0;

  for (const doc of prevDocs) {
    const amtPaise = toPaise(doc.amount);
    prevTotalPaise += amtPaise;
    const catKey = doc.categoryId?._id ? String(doc.categoryId._id) : `name:${doc.category || 'Uncategorized'}`;
    prevCatMap.set(catKey, (prevCatMap.get(catKey) || 0) + amtPaise);

    const subKey = doc.subcategoryId?._id
      ? `${catKey}::${String(doc.subcategoryId._id)}`
      : `${catKey}::none`;
    prevSubMap.set(subKey, (prevSubMap.get(subKey) || 0) + amtPaise);
  }

  const catMap = new Map();
  let grandTotalPaise = 0;
  let grandCount = 0;

  for (const doc of currentDocs) {
    const amtPaise = toPaise(doc.amount);
    const istDate = toIstDateString(doc);
    grandTotalPaise += amtPaise;
    grandCount += 1;

    const catObj = doc.categoryId && typeof doc.categoryId === 'object' ? doc.categoryId : null;
    const catId = catObj?._id ? String(catObj._id) : null;
    const catKey = catId || `name:${doc.category || 'Uncategorized'}`;
    const catName = catObj?.name || doc.category || 'Uncategorized';

    if (!catMap.has(catKey)) {
      catMap.set(catKey, {
        categoryId: catId,
        category: catName,
        icon: catObj?.icon || 'category',
        color: catObj?.color || '#64748b',
        isArchived: Boolean(catObj?.isArchived),
        expenseCount: 0,
        totalPaise: 0,
        lastExpenseDate: istDate,
        subMap: new Map()
      });
    }

    const catBucket = catMap.get(catKey);
    catBucket.expenseCount += 1;
    catBucket.totalPaise += amtPaise;
    if (istDate > catBucket.lastExpenseDate) catBucket.lastExpenseDate = istDate;

    const subObj = doc.subcategoryId && typeof doc.subcategoryId === 'object' ? doc.subcategoryId : null;
    const subId = subObj?._id ? String(subObj._id) : null;
    const isNoSub = !subId && !doc.subcategory;
    const subKey = subId ? `${catKey}::${subId}` : `${catKey}::none`;
    const subName = subObj?.name || doc.subcategory || 'No subcategory';

    if (!catBucket.subMap.has(subKey)) {
      catBucket.subMap.set(subKey, {
        subcategoryId: subId,
        subcategory: subName,
        isNoSubcategory: isNoSub,
        isArchived: Boolean(subObj?.isArchived),
        expenseCount: 0,
        totalPaise: 0,
        lastExpenseDate: istDate
      });
    }
    const subBucket = catBucket.subMap.get(subKey);
    subBucket.expenseCount += 1;
    subBucket.totalPaise += amtPaise;
    if (istDate > subBucket.lastExpenseDate) subBucket.lastExpenseDate = istDate;
  }

  const categories = Array.from(catMap.values())
    .map((cat) => {
      const catKey = cat.categoryId || `name:${cat.category}`;
      const prevCatPaise = prevCatMap.get(catKey) || 0;
      const pctOfTotal =
        grandTotalPaise > 0 ? Math.round((cat.totalPaise / grandTotalPaise) * 1000) / 10 : 0;
      const avgPaise = cat.expenseCount > 0 ? Math.round(cat.totalPaise / cat.expenseCount) : 0;

      const subcategories = Array.from(cat.subMap.values())
        .map((sub) => {
          const subKey = sub.subcategoryId ? `${catKey}::${sub.subcategoryId}` : `${catKey}::none`;
          const prevSubPaise = prevSubMap.get(subKey) || 0;
          const subPct =
            grandTotalPaise > 0 ? Math.round((sub.totalPaise / grandTotalPaise) * 1000) / 10 : 0;
          const subAvgPaise = sub.expenseCount > 0 ? Math.round(sub.totalPaise / sub.expenseCount) : 0;
          return {
            subcategoryId: sub.subcategoryId,
            subcategory: sub.subcategory,
            isNoSubcategory: sub.isNoSubcategory,
            isArchived: sub.isArchived,
            expenseCount: sub.expenseCount,
            totalSpent: fromPaise(sub.totalPaise),
            pctOfTotal: subPct,
            averagePerExpense: fromPaise(subAvgPaise),
            lastExpenseDate: sub.lastExpenseDate,
            prevTotalSpent: fromPaise(prevSubPaise),
            changePct: filters.includePrevious ? computeChangePct(sub.totalPaise, prevSubPaise) : null
          };
        })
        .sort((a, b) => {
          if (a.isNoSubcategory !== b.isNoSubcategory) return a.isNoSubcategory ? 1 : -1;
          return b.totalSpent - a.totalSpent;
        });

      return {
        categoryId: cat.categoryId,
        category: cat.category,
        icon: cat.icon,
        color: cat.color,
        isArchived: cat.isArchived,
        expenseCount: cat.expenseCount,
        totalSpent: fromPaise(cat.totalPaise),
        pctOfTotal,
        averagePerExpense: fromPaise(avgPaise),
        lastExpenseDate: cat.lastExpenseDate,
        prevTotalSpent: fromPaise(prevCatPaise),
        changePct: filters.includePrevious ? computeChangePct(cat.totalPaise, prevCatPaise) : null,
        subcategories
      };
    })
    .sort((a, b) => b.totalSpent - a.totalSpent);

  const highestCategory = categories.length > 0 ? categories[0] : null;
  const averagePerDay = fromPaise(Math.round(grandTotalPaise / Math.max(1, filters.days)));
  const averagePerExpense = grandCount > 0 ? fromPaise(Math.round(grandTotalPaise / grandCount)) : 0;

  return {
    range: {
      from: filters.from,
      to: filters.to,
      days: filters.days,
      prevFrom: filters.prevFrom,
      prevTo: filters.prevTo
    },
    appliedFilters: {
      categories: filters.ownedCats.map((c) => c.name),
      subcategories: filters.ownedSubs.map((s) => s.name),
      accounts: filters.ownedAccs.map((a) => a.nickname)
    },
    summary: {
      totalSpent: fromPaise(grandTotalPaise),
      expenseCount: grandCount,
      highestCategory: highestCategory
        ? { category: highestCategory.category, totalSpent: highestCategory.totalSpent }
        : null,
      averagePerDay,
      prevTotalSpent: fromPaise(prevTotalPaise),
      changePct: filters.includePrevious ? computeChangePct(grandTotalPaise, prevTotalPaise) : null
    },
    categories,
    totals: {
      expenseCount: grandCount,
      totalSpent: fromPaise(grandTotalPaise),
      pctOfTotal: grandTotalPaise > 0 ? 100 : 0,
      averagePerExpense,
      prevTotalSpent: fromPaise(prevTotalPaise),
      changePct: filters.includePrevious ? computeChangePct(grandTotalPaise, prevTotalPaise) : null
    }
  };
};

export const getCategorySpendingExpenses = async (userId, query = {}) => {
  const filters = await validateAndParseFilters(userId, query);
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));

  const docs = await fetchFilteredExpensesInWindow(userId, filters.from, filters.to, filters);
  docs.sort((a, b) => {
    const da = toIstDateString(a);
    const db = toIstDateString(b);
    if (db !== da) return db.localeCompare(da);
    return new Date(b.expenseDateTime || 0) - new Date(a.expenseDateTime || 0);
  });

  const total = docs.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const slice = docs.slice((page - 1) * limit, page * limit);

  const items = slice.map((d) => ({
    id: String(d._id),
    date: toIstDateString(d),
    description: d.title,
    category: d.categoryId?.name || d.category || 'Uncategorized',
    categoryArchived: Boolean(d.categoryId?.isArchived),
    subcategory: d.subcategoryId?.name || d.subcategory || null,
    subcategoryArchived: Boolean(d.subcategoryId?.isArchived),
    accountName: d.ipoAccountId?.nickname ? `${d.ipoAccountId.nickname}` : 'Cash',
    amount: Number(d.amount) || 0,
    currency: d.currency || 'INR'
  }));

  return { items, total, page, limit, totalPages };
};

export const generateCategorySpendingPdfBuffer = async (user, reportData) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const fonts = resolveFonts();
      if (fonts) {
        doc.registerFont('Regular', fonts.regular);
        doc.registerFont('Bold', fonts.bold);
      } else {
        doc.registerFont('Regular', 'Helvetica');
        doc.registerFont('Bold', 'Helvetica-Bold');
      }

      const hasUnicode = Boolean(fonts);
      const fmt = (val) => formatINR(val, hasUnicode ? '₹' : 'Rs. ');
      const fmtChange = (pct) => {
        if (pct === null || pct === undefined) return '-';
        return pct > 0 ? `+${pct}%` : `${pct}%`;
      };

      const generatedAt = dayjs().format('DD MMM YYYY, hh:mm A');
      const periodText = `${dayjs(reportData.range.from).format('DD MMM YYYY')} to ${dayjs(reportData.range.to).format('DD MMM YYYY')}`;

      const drawPageTitle = () => {
        doc.font('Bold').fontSize(15).fillColor('#00236f').text('Spending Report', 28, 24);
        doc
          .font('Regular')
          .fontSize(8.5)
          .fillColor('#475569')
          .text(
            `Account Holder: ${user.name || user.email}  |  Period: ${periodText}  |  Generated: ${generatedAt}`,
            28,
            43
          );
      };

      const cols = [
        { label: 'Category', width: 170, align: 'left' },
        { label: 'Subcategory', width: 155, align: 'left' },
        { label: 'Expenses', width: 65, align: 'right' },
        { label: 'Total Spent', width: 115, align: 'right' },
        { label: '% Share', width: 65, align: 'right' },
        { label: 'Average', width: 105, align: 'right' },
        { label: 'vs Prev', width: 110, align: 'right' }
      ];

      const drawRow = (y, cells, opts = {}) => {
        const { rowHeight = 20, bgColor = null, fontName = 'Regular', fontSize = 8, isHeader = false } = opts;
        let x = 28;
        const totalW = cols.reduce((s, c) => s + c.width, 0);

        if (bgColor) {
          doc.save().rect(x, y, totalW, rowHeight).fill(bgColor).restore();
        }
        doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(x, y, totalW, rowHeight).stroke().restore();
        doc.font(fontName).fontSize(fontSize);

        cols.forEach((col, i) => {
          const cell = cells[i] ?? '';
          const text = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
          const color = typeof cell === 'object' && cell.color ? cell.color : isHeader ? '#00236f' : '#0f172a';
          doc.fillColor(color).text(text, x + 5, y + (rowHeight - fontSize) / 2 - 1, {
            width: col.width - 10,
            align: col.align || 'left',
            lineBreak: false,
            ellipsis: true
          });
          x += col.width;
        });

        return y + rowHeight;
      };

      drawPageTitle();

      const filterParts = [
        `Categories: ${reportData.appliedFilters.categories.length ? reportData.appliedFilters.categories.join(', ') : 'All'}`,
        `Subcategories: ${reportData.appliedFilters.subcategories.length ? reportData.appliedFilters.subcategories.join(', ') : 'All'}`,
        `Accounts: ${reportData.appliedFilters.accounts.length ? reportData.appliedFilters.accounts.join(', ') : 'All'}`
      ];
      doc.font('Regular').fontSize(8).fillColor('#64748b').text(filterParts.join('   |   '), 28, 56);

      // Summary Boxes
      const summaryItems = [
        { label: 'Total Spent', value: fmt(reportData.summary.totalSpent) },
        { label: 'Expenses', value: String(reportData.summary.expenseCount) },
        {
          label: 'Highest Category',
          value: reportData.summary.highestCategory
            ? `${reportData.summary.highestCategory.category} (${fmt(reportData.summary.highestCategory.totalSpent)})`
            : '-'
        },
        { label: 'Average / Day', value: fmt(reportData.summary.averagePerDay) }
      ];
      const boxW = 188;
      summaryItems.forEach((box, idx) => {
        const bx = 28 + idx * (boxW + 10);
        doc.save().roundedRect(bx, 72, boxW, 42, 4).fillAndStroke('#f8fafc', '#cbd5e1').restore();
        doc.font('Regular').fontSize(7.5).fillColor('#475569').text(box.label, bx + 8, 79, { width: boxW - 16 });
        doc.font('Bold').fontSize(9.5).fillColor('#00236f').text(box.value, bx + 8, 93, {
          width: boxW - 16,
          lineBreak: false,
          ellipsis: true
        });
      });

      let y = 128;
      const pageBottomLimit = doc.page.height - 46;

      if (reportData.categories.length === 0) {
        doc.font('Regular').fontSize(11).fillColor('#64748b').text('No expenses in this period.', 28, y + 20, {
          align: 'center',
          width: 785
        });
      } else {
        y = drawRow(
          y,
          cols.map((c) => c.label),
          { rowHeight: 22, bgColor: '#eef2ff', fontName: 'Bold', fontSize: 8, isHeader: true }
        );

        const ensureSpace = (needed = 22) => {
          if (y + needed > pageBottomLimit) {
            doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
            drawPageTitle();
            y = 70;
            y = drawRow(
              y,
              cols.map((c) => c.label),
              { rowHeight: 22, bgColor: '#eef2ff', fontName: 'Bold', fontSize: 8, isHeader: true }
            );
          }
        };

        for (const cat of reportData.categories) {
          ensureSpace(22);
          const catLabel = cat.isArchived ? `${cat.category} (archived)` : cat.category;
          const catColor =
            cat.changePct === null ? '#475569' : cat.changePct > 0 ? '#dc2626' : '#16a34a';
          y = drawRow(
            y,
            [
              catLabel,
              'All in category',
              String(cat.expenseCount),
              fmt(cat.totalSpent),
              `${cat.pctOfTotal.toFixed(1)}%`,
              fmt(cat.averagePerExpense),
              { text: fmtChange(cat.changePct), color: catColor }
            ],
            { rowHeight: 20, bgColor: '#f8fafc', fontName: 'Bold', fontSize: 8 }
          );

          for (const sub of cat.subcategories) {
            ensureSpace(19);
            const subLabel = sub.isArchived ? `${sub.subcategory} (archived)` : sub.subcategory;
            const subColor =
              sub.changePct === null ? '#475569' : sub.changePct > 0 ? '#dc2626' : '#16a34a';
            y = drawRow(
              y,
              [
                '',
                `• ${subLabel}`,
                String(sub.expenseCount),
                fmt(sub.totalSpent),
                `${sub.pctOfTotal.toFixed(1)}%`,
                fmt(sub.averagePerExpense),
                { text: fmtChange(sub.changePct), color: subColor }
              ],
              { rowHeight: 18, bgColor: '#ffffff', fontName: 'Regular', fontSize: 7.5 }
            );
          }
        }

        ensureSpace(24);
        const totColor =
          reportData.totals.changePct === null
            ? '#0f172a'
            : reportData.totals.changePct > 0
              ? '#dc2626'
              : '#16a34a';
        y = drawRow(
          y,
          [
            'TOTAL',
            '',
            String(reportData.totals.expenseCount),
            fmt(reportData.totals.totalSpent),
            `${reportData.totals.pctOfTotal.toFixed(1)}%`,
            fmt(reportData.totals.averagePerExpense),
            { text: fmtChange(reportData.totals.changePct), color: totColor }
          ],
          { rowHeight: 22, bgColor: '#e2e8f0', fontName: 'Bold', fontSize: 8 }
        );
      }

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i += 1) {
        doc.switchToPage(i);
        doc
          .font('Regular')
          .fontSize(7.5)
          .fillColor('#64748b')
          .text(`Page ${i + 1} of ${range.count}`, 28, doc.page.height - 24, {
            align: 'right',
            width: 785
          });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

const escapeHtml = (str) =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const emailCategorySpendingReport = async (userId, query = {}, { recipients, message } = {}) => {
  const user = await User.findById(userId).lean();
  if (!user) throw createHttpError(404, 'User not found');

  const rawRecipients = Array.isArray(recipients)
    ? recipients
    : typeof recipients === 'string' && recipients.trim()
      ? recipients.split(',')
      : [user.email];

  const cleanRecipients = [...new Set(rawRecipients.map((e) => String(e).trim()).filter(Boolean))];
  if (cleanRecipients.length === 0) {
    throw createHttpError(400, 'At least one recipient email is required');
  }
  if (cleanRecipients.length > 3) {
    throw createHttpError(400, 'A maximum of 3 recipients is allowed');
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const addr of cleanRecipients) {
    if (!emailRegex.test(addr)) {
      throw createHttpError(400, `Invalid email address: ${addr}`);
    }
  }

  if (!process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) {
    throw createHttpError(
      503,
      'Email service is not configured. Set EMAIL_USER and EMAIL_APP_PASSWORD environment variables.'
    );
  }

  const reportData = await getCategorySpendingReport(userId, query);
  const pdfBuffer = await generateCategorySpendingPdfBuffer(user, reportData);
  const fileName = `Spending_Report_${reportData.range.from}_to_${reportData.range.to}.pdf`;
  const safeMessage = typeof message === 'string' ? message.trim().slice(0, 1000) : '';

  const textBody = [
    `Spending Report (${reportData.range.from} to ${reportData.range.to})`,
    `Total Spent: ${formatINR(reportData.summary.totalSpent)} (${reportData.summary.expenseCount} expenses)`,
    safeMessage ? `\nNote: ${safeMessage}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const htmlBody = `
    <p>Please find attached your <strong>Spending Report</strong> (${escapeHtml(reportData.range.from)} to ${escapeHtml(reportData.range.to)}).</p>
    <p>Total Spent: <strong>${escapeHtml(formatINR(reportData.summary.totalSpent))}</strong> (${reportData.summary.expenseCount} expenses)</p>
    ${safeMessage ? `<p>${escapeHtml(safeMessage).replace(/\n/g, '<br/>')}</p>` : ''}
  `;

  await transporter.sendMail({
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: cleanRecipients.join(', '),
    subject: `Spendly Spending Report (${reportData.range.from} to ${reportData.range.to})`,
    text: textBody,
    html: htmlBody,
    attachments: [{ filename: fileName, content: pdfBuffer }]
  });

  return {
    recipients: cleanRecipients,
    fileName,
    period: `${reportData.range.from} to ${reportData.range.to}`
  };
};
