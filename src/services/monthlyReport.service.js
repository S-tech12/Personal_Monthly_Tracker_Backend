import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import User from '../models/User.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import DailyReturn from '../models/DailyReturn.model.js';
import { transporter } from '../config/mailer.js';
import { createNotification } from './notification.service.js';

const FONT_CANDIDATES = [
  { regular: 'C:\\Windows\\Fonts\\segoeui.ttf', bold: 'C:\\Windows\\Fonts\\segoeuib.ttf' },
  { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' }
];

const resolveFonts = () => {
  for (const pair of FONT_CANDIDATES) {
    if (fs.existsSync(pair.regular) && fs.existsSync(pair.bold)) return pair;
  }
  return null;
};

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const getCurrentIstMonth = () => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit'
  }).format(new Date());
};

const toIstMonth = (dateVal) => {
  if (!dateVal) return null;
  const d = new Date(dateVal);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit'
  }).format(d);
};

const listMonthsInclusive = (startMonth, endMonth) => {
  const [sy, sm] = startMonth.split('-').map(Number);
  const [ey, em] = endMonth.split('-').map(Number);
  const result = [];
  let y = sy;
  let m = sm;
  while (y < ey || (y === ey && m <= em)) {
    result.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return result;
};

const formatINR = (val, signed = false) => {
  const num = Number(val) || 0;
  const abs = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  if (num < 0) return `−₹${abs}`;
  if (signed && num > 0) return `+₹${abs}`;
  return `₹${abs}`;
};

export const getMonthlyReportData = async (userId, { fromMonth, toMonth, accountId } = {}) => {
  const currentMonth = getCurrentIstMonth();
  let selectedAccount = null;

  if (accountId && accountId !== 'all') {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      throw createHttpError(400, 'Invalid account ID');
    }
    selectedAccount = await IpoAccount.findOne({ _id: accountId, userId }).lean();
    if (!selectedAccount) {
      throw createHttpError(404, 'Account not found');
    }
  }

  const holdingQuery = { userId };
  const dailyQuery = { user: userId };
  const saleQuery = { userId };
  if (selectedAccount) {
    holdingQuery.accountId = selectedAccount._id;
    dailyQuery.account = selectedAccount._id;
    saleQuery.accountId = selectedAccount._id;
  }

  const [accounts, holdings, dailyReturns, sales] = await Promise.all([
    IpoAccount.find({ userId }).sort({ createdAt: -1 }).lean(),
    StockHolding.find(holdingQuery).lean(),
    DailyReturn.find(dailyQuery).sort({ date: 1 }).lean(),
    StockSale.find(saleQuery).lean()
  ]);

  const migratedHoldingIds = new Set();
  const nonLegacyAllocByHolding = new Map();
  for (const s of sales) {
    if (s.isLegacyMigrated) {
      for (const a of s.allocations || []) migratedHoldingIds.add(String(a.holdingId));
    } else {
      for (const a of s.allocations || []) {
        const hid = String(a.holdingId);
        const arr = nonLegacyAllocByHolding.get(hid) || [];
        arr.push({ saleMonth: s.saleDate.slice(0, 7), quantity: Number(a.quantity) || 0, costAmount: Number(a.costAmount) || 0 });
        nonLegacyAllocByHolding.set(hid, arr);
      }
    }
  }

  // Determine earliest entry month
  const allMonths = [];
  for (const h of holdings) {
    const pm = toIstMonth(h.purchaseDate || h.createdAt);
    if (pm) allMonths.push(pm);
    if ((h.isWithdrawn || h.status === 'sold') && Number(h.quantity) > 0 && !migratedHoldingIds.has(String(h._id))) {
      const wm = toIstMonth(h.withdrawnDate || h.updatedAt);
      if (wm) allMonths.push(wm);
    }
  }
  for (const s of sales) {
    if (s.saleDate) allMonths.push(s.saleDate.slice(0, 7));
    for (const w of s.withdrawals || []) {
      if (w.date) allMonths.push(w.date.slice(0, 7));
    }
  }
  for (const dr of dailyReturns) {
    if (dr.date) allMonths.push(dr.date.slice(0, 7));
  }

  allMonths.sort();
  const earliestMonth = allMonths[0] || currentMonth;
  const effectiveTo = toMonth && /^\d{4}-\d{2}$/.test(toMonth) ? toMonth : currentMonth;
  const effectiveFrom = fromMonth && /^\d{4}-\d{2}$/.test(fromMonth) ? fromMonth : earliestMonth;

  if (effectiveFrom > effectiveTo) {
    throw createHttpError(400, 'From month cannot be after To month');
  }

  if (allMonths.length === 0) {
    return {
      range: {
        fromMonth: effectiveFrom,
        toMonth: effectiveTo,
        earliestMonth,
        currentMonth
      },
      accountName: selectedAccount ? selectedAccount.nickname : 'All Accounts',
      accounts: accounts.map((a) => ({
        id: String(a._id),
        nickname: a.nickname,
        brokerName: a.brokerName
      })),
      months: [],
      summary: {
        profitMonths: 0,
        totalMonths: 0,
        totalProfitTillDate: 0,
        bestMonth: null,
        worstMonth: null,
        totalWithdrawn: 0,
        totalRealisedProfit: 0
      }
    };
  }

  const computeStart = earliestMonth < effectiveFrom ? earliestMonth : effectiveFrom;
  const timeline = listMonthsInclusive(computeStart, effectiveTo);

  let cumulativeRealised = 0;
  let prevTotalProfit = null;
  const computedRows = [];

  for (const month of timeline) {
    // 1. Bought / allotted in this month (reconstruct original invested before any non-legacy partial/full sales)
    const bought = holdings.filter((h) => toIstMonth(h.purchaseDate || h.createdAt) === month);
    const boughtCompanies = new Set(bought.map((h) => h.stockName.trim().toLowerCase())).size;
    const boughtInvested = bought.reduce((s, h) => {
      const allocs = nonLegacyAllocByHolding.get(String(h._id)) || [];
      const soldCost = allocs.reduce((cs, a) => cs + a.costAmount, 0);
      return s + (Number(h.investedAmount) || 0) + soldCost;
    }, 0);

    // 2. Withdrawn (received) based on withdrawal date & 3. Realised profit based on SALE date
    const monthSales = sales.filter((s) => s.saleDate && s.saleDate.slice(0, 7) === month);
    const legacySoldInMonth = holdings.filter(
      (h) =>
        (h.isWithdrawn || h.status === 'sold') &&
        Number(h.quantity) > 0 &&
        !migratedHoldingIds.has(String(h._id)) &&
        toIstMonth(h.withdrawnDate || h.updatedAt) === month
    );

    const salesRealisedProfit = monthSales.reduce((s, sale) => s + (Number(sale.realisedPL) || 0), 0);
    const legacyRealisedProfit = legacySoldInMonth.reduce(
      (s, h) => s + ((Number(h.currentValue) || 0) - (Number(h.investedAmount) || 0)),
      0
    );
    const realisedProfit = salesRealisedProfit + legacyRealisedProfit;

    const salesWithdrawnInMonth = sales.reduce((sum, sale) => {
      if (sale.isLegacyMigrated) {
        return sale.saleDate && sale.saleDate.slice(0, 7) === month
          ? sum + (Number(sale.withdrawnAmount) || 0)
          : sum;
      }
      const wSum = (sale.withdrawals || [])
        .filter((w) => w.date && w.date.slice(0, 7) === month)
        .reduce((ws, w) => ws + (Number(w.amount) || 0), 0);
      return sum + wSum;
    }, 0);
    const legacyWithdrawnInMonth = legacySoldInMonth.reduce(
      (s, h) => s + (Number(h.currentValue) || 0),
      0
    );
    const withdrawnReceived = salesWithdrawnInMonth + legacyWithdrawnInMonth;

    // 4. Holding returns (month-end): last saved DailyReturn entry of this month, or fallback to holdings held at month-end
    const monthDaily = dailyReturns.filter((dr) => dr.date && dr.date.startsWith(month));
    let holdingReturns = 0;
    if (monthDaily.length > 0) {
      const lastDate = monthDaily[monthDaily.length - 1].date;
      holdingReturns = monthDaily
        .filter((dr) => dr.date === lastDate)
        .reduce((s, dr) => s + (Number(dr.totalReturns) || 0), 0);
    } else {
      holdingReturns = holdings.reduce((s, h) => {
        const pm = toIstMonth(h.purchaseDate || h.createdAt);
        if (!pm || pm > month) return s;

        if ((h.isWithdrawn || h.status === 'sold') && Number(h.quantity) > 0 && !migratedHoldingIds.has(String(h._id))) {
          const wm = toIstMonth(h.withdrawnDate || h.updatedAt);
          if (!wm || wm <= month) return s;
          return s + ((Number(h.currentValue) || 0) - (Number(h.investedAmount) || 0));
        }

        // For active or StockSale-sold holdings, reconstruct shares held at end of `month`
        const futureAllocs = (nonLegacyAllocByHolding.get(String(h._id)) || []).filter(
          (a) => a.saleMonth > month
        );
        const futureSoldQty = futureAllocs.reduce((q, a) => q + a.quantity, 0);
        const futureSoldCost = futureAllocs.reduce((c, a) => c + a.costAmount, 0);
        const qtyAtMonthEnd = (Number(h.quantity) || 0) + futureSoldQty;
        if (qtyAtMonthEnd <= 0) return s;
        const costAtMonthEnd = (Number(h.investedAmount) || 0) + futureSoldCost;
        const currValAtMonthEnd = qtyAtMonthEnd * (Number(h.currentPrice) || 0);
        return s + (currValAtMonthEnd - costAtMonthEnd);
      }, 0);
    }

    // 5. Total profit till date
    cumulativeRealised += realisedProfit;
    const totalProfitTillDate = holdingReturns + cumulativeRealised;

    // 6. Monthly P/L
    const monthlyPL =
      prevTotalProfit === null ? totalProfitTillDate : totalProfitTillDate - prevTotalProfit;
    prevTotalProfit = totalProfitTillDate;

    const status = monthlyPL > 0 ? 'PROFIT' : monthlyPL < 0 ? 'LOSS' : 'FLAT';

    const hasActivity =
      bought.length > 0 ||
      monthSales.length > 0 ||
      legacySoldInMonth.length > 0 ||
      salesWithdrawnInMonth > 0 ||
      monthDaily.length > 0 ||
      holdingReturns !== 0;

    computedRows.push({
      month,
      monthLabel: dayjs(`${month}-01`).format('MMM YYYY'),
      boughtCompanies,
      boughtInvested,
      withdrawnReceived,
      realisedProfit,
      holdingReturns,
      totalProfitTillDate,
      monthlyPL,
      status,
      hasActivity
    });
  }

  const filteredMonths = computedRows.filter(
    (r) => r.month >= effectiveFrom && r.month <= effectiveTo
  );

  const profitMonths = filteredMonths.filter((r) => r.monthlyPL > 0).length;
  const totalMonths = filteredMonths.length;
  const latestRow = filteredMonths[filteredMonths.length - 1] || null;

  let bestMonth = null;
  let worstMonth = null;
  for (const r of filteredMonths) {
    if (!bestMonth || r.monthlyPL > bestMonth.monthlyPL) {
      bestMonth = { month: r.month, monthLabel: r.monthLabel, monthlyPL: r.monthlyPL };
    }
    if (!worstMonth || r.monthlyPL < worstMonth.monthlyPL) {
      worstMonth = { month: r.month, monthLabel: r.monthLabel, monthlyPL: r.monthlyPL };
    }
  }

  const totalWithdrawn = filteredMonths.reduce((s, r) => s + r.withdrawnReceived, 0);
  const totalRealisedProfit = filteredMonths.reduce((s, r) => s + r.realisedProfit, 0);

  return {
    range: {
      fromMonth: effectiveFrom,
      toMonth: effectiveTo,
      earliestMonth,
      currentMonth
    },
    accountName: selectedAccount ? selectedAccount.nickname : 'All Accounts',
    accounts: accounts.map((a) => ({
      id: String(a._id),
      nickname: a.nickname,
      brokerName: a.brokerName
    })),
    months: filteredMonths,
    summary: {
      profitMonths,
      totalMonths,
      totalProfitTillDate: latestRow ? latestRow.totalProfitTillDate : 0,
      bestMonth,
      worstMonth,
      totalWithdrawn,
      totalRealisedProfit
    }
  };
};

export const generateMonthlyReportPdfBuffer = async (user, reportData) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        layout: 'landscape',
        margin: 24,
        bufferPages: true
      });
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

      const { range, accountName, months, summary } = reportData;
      const fromLabel = dayjs(`${range.fromMonth}-01`).format('MMM YYYY');
      const toLabel = dayjs(`${range.toMonth}-01`).format('MMM YYYY');

      doc
        .font('Bold')
        .fontSize(15)
        .fillColor('#00236f')
        .text(`Monthly Stock & IPO Performance Report — ${accountName}`, 24, 22);
      doc
        .font('Regular')
        .fontSize(8.5)
        .fillColor('#475569')
        .text(
          `Period: ${fromLabel} to ${toLabel}  |  Account Holder: ${user.name || user.email}  |  Generated: ${dayjs().format('DD MMM YYYY, hh:mm A')}`,
          24,
          41
        );

      // 5 Summary Cards across 793pt width
      const cards = [
        {
          label: 'Profit Months',
          value: `${summary.profitMonths} / ${summary.totalMonths}`,
          color: '#00236f'
        },
        {
          label: 'Total Profit Till Date',
          value: formatINR(summary.totalProfitTillDate, true),
          color: summary.totalProfitTillDate >= 0 ? '#16a34a' : '#dc2626'
        },
        {
          label: 'Best Month',
          value: summary.bestMonth
            ? `${summary.bestMonth.monthLabel} (${formatINR(summary.bestMonth.monthlyPL, true)})`
            : '-',
          color: '#16a34a'
        },
        {
          label: 'Worst Month',
          value: summary.worstMonth
            ? `${summary.worstMonth.monthLabel} (${formatINR(summary.worstMonth.monthlyPL, true)})`
            : '-',
          color: '#dc2626'
        },
        {
          label: 'Total Withdrawn (Realised P/L)',
          value: `${formatINR(summary.totalWithdrawn)} (${formatINR(summary.totalRealisedProfit, true)})`,
          color: summary.totalRealisedProfit >= 0 ? '#16a34a' : '#dc2626'
        }
      ];

      const cardWidth = 152;
      const cardGap = 8;
      let cx = 24;
      const cy = 58;
      cards.forEach((c) => {
        doc.save().roundedRect(cx, cy, cardWidth, 44, 5).fillAndStroke('#f8fafc', '#cbd5e1').restore();
        doc.font('Regular').fontSize(7.2).fillColor('#475569').text(c.label, cx + 8, cy + 7, {
          width: cardWidth - 16,
          lineBreak: false,
          ellipsis: true
        });
        doc.font('Bold').fontSize(8.5).fillColor(c.color).text(c.value, cx + 8, cy + 21, {
          width: cardWidth - 16,
          lineBreak: false,
          ellipsis: true
        });
        cx += cardWidth + cardGap;
      });

      // Table (total width = 793)
      const cols = [
        { label: 'Month', width: 72, align: 'left' },
        { label: 'Cos', width: 35, align: 'right' },
        { label: 'Bought / Invested', width: 102, align: 'right' },
        { label: 'Withdrawn (Rcvd)', width: 104, align: 'right' },
        { label: 'Realised Profit', width: 100, align: 'right' },
        { label: 'Holding Returns', width: 104, align: 'right' },
        { label: 'Total Profit Till Date', width: 110, align: 'right' },
        { label: 'Monthly P/L', width: 104, align: 'right' },
        { label: 'Status', width: 62, align: 'center' }
      ];

      const drawPdfRow = (y, cells, opts = {}) => {
        const { h = 19, bg = null, font = 'Regular', size = 7.5, header = false } = opts;
        let x = 24;
        const totalW = cols.reduce((s, c) => s + c.width, 0);
        if (bg) doc.save().rect(x, y, totalW, h).fill(bg).restore();
        doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(x, y, totalW, h).stroke().restore();
        doc.font(font).fontSize(size);

        cols.forEach((col, i) => {
          const cell = cells[i] ?? '';
          const txt = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
          const color =
            typeof cell === 'object' && cell.color ? cell.color : header ? '#00236f' : '#0f172a';
          doc.fillColor(color).text(txt, x + 4, y + (h - size) / 2 - 1, {
            width: col.width - 8,
            align: col.align,
            lineBreak: false,
            ellipsis: true
          });
          x += col.width;
        });
        return y + h;
      };

      let y = 114;
      y = drawPdfRow(
        y,
        cols.map((c) => c.label),
        { h: 22, bg: '#eef2ff', font: 'Bold', size: 7.4, header: true }
      );

      const displayRows = months.slice(0, 18); // Fit cleanly on 1 landscape A4 page
      if (displayRows.length === 0) {
        y = drawPdfRow(y, ['-', '-', 'No monthly data in selected range', '-', '-', '-', '-', '-', '-'], {
          h: 22,
          bg: '#f8fafc'
        });
      } else {
        displayRows.forEach((r, idx) => {
          const statusColor =
            r.status === 'PROFIT' ? '#16a34a' : r.status === 'LOSS' ? '#dc2626' : '#475569';
          y = drawPdfRow(
            y,
            [
              r.monthLabel,
              r.boughtCompanies,
              formatINR(r.boughtInvested),
              formatINR(r.withdrawnReceived),
              { text: formatINR(r.realisedProfit, true), color: r.realisedProfit >= 0 ? '#16a34a' : '#dc2626' },
              { text: formatINR(r.holdingReturns, true), color: r.holdingReturns >= 0 ? '#16a34a' : '#dc2626' },
              {
                text: formatINR(r.totalProfitTillDate, true),
                color: r.totalProfitTillDate >= 0 ? '#16a34a' : '#dc2626'
              },
              { text: formatINR(r.monthlyPL, true), color: r.monthlyPL >= 0 ? '#16a34a' : '#dc2626' },
              { text: r.status, color: statusColor }
            ],
            { h: 19, bg: idx % 2 === 1 ? '#f8fafc' : null }
          );
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

export const emailMonthlyReport = async (userId, params = {}) => {
  const user = await User.findById(userId);
  if (!user) throw createHttpError(404, 'User not found');

  const reportData = await getMonthlyReportData(userId, params);
  const pdfBuffer = await generateMonthlyReportPdfBuffer(user, reportData);

  const fromLabel = dayjs(`${reportData.range.fromMonth}-01`).format('MMM YYYY');
  const toLabel = dayjs(`${reportData.range.toMonth}-01`).format('MMM YYYY');

  await transporter.sendMail({
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: user.email,
    subject: `Spendly Monthly Report — ${reportData.accountName} (${fromLabel} - ${toLabel})`,
    text: `Please find attached your Monthly Stock & IPO Performance Report (${fromLabel} - ${toLabel}).`,
    attachments: [
      {
        filename: `Monthly_Report_${reportData.range.fromMonth}_to_${reportData.range.toMonth}.pdf`,
        content: pdfBuffer
      }
    ]
  });

  await createNotification(
    userId,
    'report-sent',
    `Monthly Report (${fromLabel} - ${toLabel}) has been sent to ${user.email}.`
  );

  return { email: user.email, accountName: reportData.accountName };
};
