import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import User from '../models/User.model.js';
import StockHolding from '../models/StockHolding.model.js';
import { getEnrichedIpoAccounts } from '../utils/accountBalance.js';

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

  const [accounts, heldStocks] = await Promise.all([
    getEnrichedIpoAccounts(userId),
    StockHolding.find({
      userId,
      status: 'holding',
      isWithdrawn: { $ne: true },
      $or: [
        { purchaseDate: { $lte: asOnEnd } },
        { purchaseDate: { $exists: false }, createdAt: { $lte: asOnEnd } },
        { purchaseDate: null, createdAt: { $lte: asOnEnd } }
      ]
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
        investedInStock: 0,
        profitLoss: 0,
        finalAmount: amountInBank,
        hasMissingCurrentPrice: false
      });
      continue;
    }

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
    const finalAmount = amountInBank + investedInStock + profitLoss;

    mainRows.push({
      accountId: accId,
      accountName: acc.nickname,
      brokerName: acc.brokerName,
      isCashAccount: false,
      amountInBank,
      investedInStock,
      profitLoss,
      finalAmount,
      hasMissingCurrentPrice
    });
  }

  const rows = includeCashBool ? [...mainRows, ...cashRows] : mainRows;

  const totals = rows.reduce(
    (tot, r) => ({
      amountInBank: tot.amountInBank + r.amountInBank,
      investedInStock: tot.investedInStock + r.investedInStock,
      profitLoss: tot.profitLoss + r.profitLoss,
      finalAmount: tot.finalAmount + r.finalAmount
    }),
    { amountInBank: 0, investedInStock: 0, profitLoss: 0, finalAmount: 0 }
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
    { label: 'Account Name', width: 225, align: 'left' },
    { label: 'Amount in Bank', width: 140, align: 'right' },
    { label: 'Invested in Stock', width: 140, align: 'right' },
    { label: 'Profit / Loss', width: 140, align: 'right' },
    { label: 'Final Amount', width: 140, align: 'right' }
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
    y = drawRow(y, ['No accounts found', fmt(0), fmt(0), fmt(0), fmt(0)], {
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
