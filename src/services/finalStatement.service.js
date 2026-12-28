import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import User from '../models/User.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import FinalStatementSnapshot from '../models/FinalStatementSnapshot.model.js';
import { getEnrichedIpoAccounts, toPaise, fromPaise } from '../utils/accountBalance.js';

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

const getTodayIst = () => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
};

const isCashAccountDoc = (acc) => {
  const nick = (acc.nickname || '').trim();
  const broker = (acc.brokerName || '').trim();
  return /^cupboard$/i.test(nick) || /\bcash\b|\bhome\b/i.test(broker);
};

export const formatINR = (val, signed = false, currencySymbol = '₹') => {
  const num = Number(val) || 0;
  const abs = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  if (num < 0) return `-${currencySymbol}${abs}`;
  if (signed && num > 0) return `+${currencySymbol}${abs}`;
  return `${currencySymbol}${abs}`;
};

export const getFinalStatementData = async (userId, { asOn, includeCash = true } = {}) => {
  const effectiveAsOn = asOn && /^\d{4}-\d{2}-\d{2}$/.test(asOn) ? asOn : getTodayIst();
  const includeCashBool = includeCash !== false && includeCash !== 'false';
  const asOnEnd = dayjs(effectiveAsOn).endOf('day').toDate();

  const [accounts, heldStocks, sales] = await Promise.all([
    getEnrichedIpoAccounts(userId),
    StockHolding.find({
      userId,
      status: 'holding',
      quantity: { $gt: 0 },
      isWithdrawn: { $ne: true },
      $or: [
        { purchaseDate: { $lte: asOnEnd } },
        { purchaseDate: { $exists: false }, createdAt: { $lte: asOnEnd } },
        { purchaseDate: null, createdAt: { $lte: asOnEnd } }
      ]
    }).lean(),
    StockSale.find({
      userId,
      saleDate: { $lte: effectiveAsOn }
    }).lean()
  ]);

  const mainRows = [];
  const cashRows = [];

  for (const acc of accounts) {
    const accId = String(acc._id);
    const amountInBank = acc.totalBalance;
    const isCash = isCashAccountDoc(acc);

    if (isCash) {
      cashRows.push({
        accountId: accId,
        accountName: acc.nickname,
        brokerName: acc.brokerName,
        isCashAccount: true,
        amountInBank,
        pendingProceeds: 0,
        investedInStock: 0,
        profitLoss: 0,
        finalAmount: amountInBank,
        hasMissingCurrentPrice: false
      });
      continue;
    }

    const accSales = sales.filter((s) => String(s.accountId) === accId);
    const pendingProceedsPaise = accSales.reduce((sum, s) => {
      const netP = toPaise(s.netReceivable);
      if (s.isLegacyMigrated) {
        return sum + toPaise(s.pendingAmount);
      }
      const withdrawnUpToAsOn = (s.withdrawals || [])
        .filter((w) => w.date <= effectiveAsOn)
        .reduce((ws, w) => ws + toPaise(w.amount), 0);
      return sum + Math.max(0, netP - withdrawnUpToAsOn);
    }, 0);
    const pendingProceeds = fromPaise(pendingProceedsPaise);

    const accStocks = heldStocks.filter((h) => String(h.accountId) === accId);
    let investedInStock = 0;
    let currentValue = 0;
    let hasMissingCurrentPrice = false;

    for (const h of accStocks) {
      const qty = Number(h.quantity) || 0;
      const buy = Number(h.buyPrice) || 0;
      investedInStock += qty * buy;

      const hasCurr =
        h.currentPrice !== undefined &&
        h.currentPrice !== null &&
        h.currentPrice !== '' &&
        Number.isFinite(Number(h.currentPrice));

      if (!hasCurr) {
        hasMissingCurrentPrice = true;
        currentValue += qty * buy;
      } else {
        currentValue += qty * Number(h.currentPrice);
      }
    }

    const profitLoss = currentValue - investedInStock;
    const finalAmount = fromPaise(
      toPaise(amountInBank) + pendingProceedsPaise + toPaise(investedInStock) + toPaise(profitLoss)
    );

    mainRows.push({
      accountId: accId,
      accountName: acc.nickname,
      brokerName: acc.brokerName,
      isCashAccount: false,
      amountInBank,
      pendingProceeds,
      investedInStock,
      profitLoss,
      finalAmount,
      hasMissingCurrentPrice
    });
  }

  const rows = includeCashBool ? [...mainRows, ...cashRows] : mainRows;

  const totals = rows.reduce(
    (tot, r) => ({
      amountInBank: fromPaise(toPaise(tot.amountInBank) + toPaise(r.amountInBank)),
      pendingProceeds: fromPaise(toPaise(tot.pendingProceeds) + toPaise(r.pendingProceeds || 0)),
      investedInStock: fromPaise(toPaise(tot.investedInStock) + toPaise(r.investedInStock)),
      profitLoss: fromPaise(toPaise(tot.profitLoss) + toPaise(r.profitLoss)),
      finalAmount: fromPaise(toPaise(tot.finalAmount) + toPaise(r.finalAmount))
    }),
    { amountInBank: 0, pendingProceeds: 0, investedInStock: 0, profitLoss: 0, finalAmount: 0 }
  );

  return {
    asOn: effectiveAsOn,
    includeCash: includeCashBool,
    hasCashAccounts: cashRows.length > 0,
    rows,
    totals
  };
};

export const drawFinalStatementPage = (doc, user, statementData, { addNewPage = true } = {}) => {
  if (addNewPage) {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
  }
  const hasUnicodeFont = Boolean(resolveFonts());
  const fmt = (val, signed = false) => formatINR(val, signed, hasUnicodeFont ? '₹' : 'Rs. ');

  const asOnLabel = dayjs(statementData.asOn).format('DD MMM YYYY');
  doc.font('Bold').fontSize(15).fillColor('#00236f').text('Final Statement of Account', 28, 26);
  doc
    .font('Regular')
    .fontSize(9)
    .fillColor('#475569')
    .text(
      `As on ${asOnLabel}  |  Account Holder: ${user.name || user.email}  |  Cash Accounts: ${statementData.includeCash ? 'Included' : 'Excluded'}`,
      28,
      46
    );

  // Total width = 785
  const cols = [
    { label: 'Account Name', width: 185, align: 'left' },
    { label: 'Amount in Bank', width: 120, align: 'right' },
    { label: 'Invested in Stock', width: 120, align: 'right' },
    { label: 'Pending Proceeds', width: 120, align: 'right' },
    { label: 'Profit / Loss', width: 120, align: 'right' },
    { label: 'Final Amount', width: 120, align: 'right' }
  ];

  const drawRow = (y, cells, opts = {}) => {
    const { h = 22, bg = null, font = 'Regular', size = 8.5, header = false } = opts;
    let x = 28;
    const totalW = cols.reduce((s, c) => s + c.width, 0);
    if (bg) doc.save().rect(x, y, totalW, h).fill(bg).restore();
    doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(x, y, totalW, h).stroke().restore();
    doc.font(font).fontSize(size);

    cols.forEach((col, i) => {
      const cell = cells[i] ?? '';
      const txt = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
      const color =
        typeof cell === 'object' && cell.color ? cell.color : header ? '#00236f' : '#0f172a';
      doc.fillColor(color).text(txt, x + 6, y + (h - size) / 2 - 1, {
        width: col.width - 12,
        align: col.align,
        lineBreak: false,
        ellipsis: true
      });
      x += col.width;
    });
    return y + h;
  };

  let y = 70;
  y = drawRow(
    y,
    cols.map((c) => c.label),
    { h: 25, bg: '#eef2ff', font: 'Bold', size: 8.5, header: true }
  );

  if (statementData.rows.length === 0) {
    y = drawRow(y, ['No accounts found', fmt(0), fmt(0), fmt(0), fmt(0), fmt(0)], {
      h: 22,
      bg: '#f8fafc'
    });
  } else {
    statementData.rows.forEach((r, idx) => {
      const nameLabel = r.isCashAccount
        ? `${r.accountName} (Cash)`
        : r.hasMissingCurrentPrice
          ? `${r.accountName} *`
          : r.accountName;
      y = drawRow(
        y,
        [
          nameLabel,
          fmt(r.amountInBank),
          fmt(r.investedInStock),
          fmt(r.pendingProceeds || 0),
          { text: fmt(r.profitLoss, true), color: r.profitLoss >= 0 ? '#16a34a' : '#dc2626' },
          fmt(r.finalAmount)
        ],
        { h: 22, bg: idx % 2 === 1 ? '#f8fafc' : null }
      );
    });
  }

  const tot = statementData.totals;
  y = drawRow(
    y,
    [
      'TOTAL',
      fmt(tot.amountInBank),
      fmt(tot.investedInStock),
      fmt(tot.pendingProceeds || 0),
      { text: fmt(tot.profitLoss, true), color: tot.profitLoss >= 0 ? '#16a34a' : '#dc2626' },
      fmt(tot.finalAmount)
    ],
    { h: 24, bg: '#e2e8f0', font: 'Bold', size: 8.8 }
  );

  if (statementData.rows.some((r) => r.hasMissingCurrentPrice)) {
    doc
      .font('Regular')
      .fontSize(8)
      .fillColor('#b45309')
      .text('* Some current prices are missing; buy price was used for those holdings.', 28, y + 10);
  }
};

export const generateFinalStatementPdfBuffer = async (user, statementData) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        layout: 'landscape',
        margin: 28,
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

      drawFinalStatementPage(doc, user, statementData, { addNewPage: false });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

export const saveFinalStatementSnapshot = async (
  userId,
  { date, includeCash = true } = {}
) => {
  const effectiveDate = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : getTodayIst();
  const data = await getFinalStatementData(userId, {
    asOn: effectiveDate,
    includeCash: includeCash !== false && includeCash !== 'false'
  });

  const snapshot = await FinalStatementSnapshot.findOneAndUpdate(
    { userId, date: effectiveDate },
    {
      $set: {
        includeCash: data.includeCash,
        rows: data.rows,
        totals: data.totals,
        savedAt: new Date()
      }
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).lean();

  return snapshot;
};

export const getFinalStatementSnapshots = async (userId, { from, to } = {}) => {
  const todayIst = getTodayIst();
  const startOfMonth = `${todayIst.slice(0, 7)}-01`;
  const effectiveFrom = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : startOfMonth;
  const effectiveTo = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : todayIst;

  if (effectiveFrom > effectiveTo) {
    const err = new Error('From date cannot be after To date');
    err.statusCode = 400;
    throw err;
  }

  const snapshots = await FinalStatementSnapshot.find({
    userId,
    date: { $gte: effectiveFrom, $lte: effectiveTo }
  })
    .sort({ date: 1 })
    .lean();

  return {
    from: effectiveFrom,
    to: effectiveTo,
    snapshots
  };
};

export const resolveHistoryPdfDateRange = ({ mode, from, to } = {}) => {
  const todayIst = getTodayIst();
  if (mode === 'custom' && from && to) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const err = new Error('From and To dates must be in YYYY-MM-DD format');
      err.statusCode = 400;
      throw err;
    }
    if (from > to) {
      const err = new Error('From date cannot be after To date');
      err.statusCode = 400;
      throw err;
    }
    return {
      mode: 'custom',
      from,
      to,
      label: `${dayjs(from).format('DD MMM YYYY')} to ${dayjs(to).format('DD MMM YYYY')}`
    };
  }

  const monthStart = `${todayIst.slice(0, 7)}-01`;
  return {
    mode: 'current_month',
    from: monthStart,
    to: todayIst,
    label: `${dayjs(monthStart).format('MMMM YYYY')} (${dayjs(monthStart).format('DD MMM YYYY')} to ${dayjs(todayIst).format('DD MMM YYYY')})`
  };
};

export const generateFinalStatementHistoryPdfBuffer = async (
  user,
  snapshots = [],
  { from, to, label } = {}
) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        layout: 'landscape',
        margin: 28,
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

      const hasUnicodeFont = Boolean(fonts);
      const fmt = (val, signed = false) => formatINR(val, signed, hasUnicodeFont ? '₹' : 'Rs. ');
      const pageWidth = 841.89;
      const pageBottom = 560;
      const leftX = 28;
      const cols = [
        { label: 'Account Name', width: 185, align: 'left' },
        { label: 'Amount in Bank', width: 120, align: 'right' },
        { label: 'Invested in Stock', width: 120, align: 'right' },
        { label: 'Pending Proceeds', width: 120, align: 'right' },
        { label: 'Profit / Loss', width: 120, align: 'right' },
        { label: 'Final Amount', width: 120, align: 'right' }
      ];
      const totalW = cols.reduce((s, c) => s + c.width, 0);

      const drawRow = (yPos, cells, opts = {}) => {
        const { h = 21, bg = null, font = 'Regular', size = 8.3, header = false } = opts;
        let x = leftX;
        if (bg) doc.save().rect(x, yPos, totalW, h).fill(bg).restore();
        doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(x, yPos, totalW, h).stroke().restore();
        doc.font(font).fontSize(size);

        cols.forEach((col, i) => {
          const cell = cells[i] ?? '';
          const txt = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
          const color =
            typeof cell === 'object' && cell.color ? cell.color : header ? '#00236f' : '#0f172a';
          doc.fillColor(color).text(txt, x + 6, yPos + (h - size) / 2 - 1, {
            width: col.width - 12,
            align: col.align,
            lineBreak: false,
            ellipsis: true
          });
          x += col.width;
        });
        return yPos + h;
      };

      // Title header on page 1
      doc
        .font('Bold')
        .fontSize(15)
        .fillColor('#00236f')
        .text('Final Statement of Account — Date-Wise History', leftX, 26);
      doc
        .font('Regular')
        .fontSize(9)
        .fillColor('#475569')
        .text(
          `Period: ${label || `${from} to ${to}`}  |  Account Holder: ${user?.name || user?.email || 'User'}  |  Saved Days: ${snapshots.length}`,
          leftX,
          46
        );

      let y = 70;

      if (!snapshots || snapshots.length === 0) {
        doc
          .save()
          .roundedRect(leftX, y, totalW, 64, 6)
          .fill('#f8fafc')
          .strokeColor('#cbd5e1')
          .lineWidth(0.8)
          .stroke()
          .restore();
        doc
          .font('Bold')
          .fontSize(11)
          .fillColor('#334155')
          .text('No saved Final Statement snapshots found for this date range.', leftX + 16, y + 18, {
            width: totalW - 32
          });
        doc
          .font('Regular')
          .fontSize(9)
          .fillColor('#64748b')
          .text(
            'Use the "Save this data for today" button in Total Overview to record daily history snapshots.',
            leftX + 16,
            y + 38,
            { width: totalW - 32 }
          );
      } else {
        snapshots.forEach((snap, snapIdx) => {
          const rows = Array.isArray(snap.rows) ? snap.rows : [];
          const estimatedBlockHeight = 24 + 24 + Math.max(rows.length, 1) * 21 + 24 + 22;

          if (snapIdx > 0 && y + estimatedBlockHeight > pageBottom) {
            doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
            y = 30;
          }

          const dateLabel = dayjs(snap.date).format('DD MMM YYYY');
          const cashLabel = snap.includeCash ? 'Cash Accounts Included' : 'Cash Accounts Excluded';
          doc
            .font('Bold')
            .fontSize(10.5)
            .fillColor('#00236f')
            .text(`${dateLabel}`, leftX, y);
          doc
            .font('Regular')
            .fontSize(8)
            .fillColor('#64748b')
            .text(cashLabel, leftX, y + 2, { width: totalW, align: 'right' });
          y += 18;

          y = drawRow(
            y,
            cols.map((c) => c.label),
            { h: 23, bg: '#eef2ff', font: 'Bold', size: 8.3, header: true }
          );

          if (rows.length === 0) {
            y = drawRow(y, ['No accounts saved', fmt(0), fmt(0), fmt(0), fmt(0), fmt(0)], {
              h: 21,
              bg: '#f8fafc'
            });
          } else {
            rows.forEach((r, idx) => {
              if (y + 21 > pageBottom) {
                doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
                y = 30;
                y = drawRow(
                  y,
                  cols.map((c) => c.label),
                  { h: 23, bg: '#eef2ff', font: 'Bold', size: 8.3, header: true }
                );
              }
              const nameLabel = r.isCashAccount
                ? `${r.accountName} (Cash)`
                : r.hasMissingCurrentPrice
                  ? `${r.accountName} *`
                  : r.accountName;
              y = drawRow(
                y,
                [
                  nameLabel,
                  fmt(r.amountInBank),
                  fmt(r.investedInStock),
                  fmt(r.pendingProceeds || 0),
                  { text: fmt(r.profitLoss, true), color: r.profitLoss >= 0 ? '#16a34a' : '#dc2626' },
                  fmt(r.finalAmount)
                ],
                { h: 21, bg: idx % 2 === 1 ? '#f8fafc' : null }
              );
            });
          }

          const tot = snap.totals || {
            amountInBank: 0,
            investedInStock: 0,
            pendingProceeds: 0,
            profitLoss: 0,
            finalAmount: 0
          };
          y = drawRow(
            y,
            [
              'TOTAL',
              fmt(tot.amountInBank),
              fmt(tot.investedInStock),
              fmt(tot.pendingProceeds || 0),
              { text: fmt(tot.profitLoss, true), color: tot.profitLoss >= 0 ? '#16a34a' : '#dc2626' },
              fmt(tot.finalAmount)
            ],
            { h: 23, bg: '#e2e8f0', font: 'Bold', size: 8.5 }
          );

          if (rows.some((r) => r.hasMissingCurrentPrice)) {
            doc
              .font('Regular')
              .fontSize(7.5)
              .fillColor('#b45309')
              .text('* Some current prices were missing; buy price was used.', leftX, y + 3);
            y += 12;
          }

          y += 18;
        });
      }

      // Page numbers footer
      const pageRange = doc.bufferedPageRange();
      for (let i = 0; i < pageRange.count; i += 1) {
        doc.switchToPage(pageRange.start + i);
        doc
          .font('Regular')
          .fontSize(8)
          .fillColor('#94a3b8')
          .text(`Page ${i + 1} of ${pageRange.count}`, leftX, 566, {
            width: pageWidth - 56,
            align: 'right'
          });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};
