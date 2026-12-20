import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import User from '../models/User.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import { transporter } from '../config/mailer.js';
import { createNotification } from './notification.service.js';
import { getFinalStatementData, drawFinalStatementPage } from './finalStatement.service.js';
import { toIstDateString } from './stockAccount.service.js';

const FONT_CANDIDATES = [
  { regular: 'C:\\Windows\\Fonts\\segoeui.ttf', bold: 'C:\\Windows\\Fonts\\segoeuib.ttf' },
  { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' }
];

const COLORS = {
  primary: '#00236f',
  headerBg: '#eef2ff',
  rowAlt: '#f8fafc',
  totalBg: '#e2e8f0',
  border: '#cbd5e1',
  text: '#0f172a',
  muted: '#475569',
  profit: '#16a34a',
  loss: '#dc2626',
  boxBg: '#f8fafc'
};

const resolveFonts = () => {
  for (const pair of FONT_CANDIDATES) {
    if (fs.existsSync(pair.regular) && fs.existsSync(pair.bold)) {
      return pair;
    }
  }
  return null;
};

export const formatINR = (value, signed = false) => {
  const num = Number(value) || 0;
  const absFormatted = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  if (num < 0) return `-₹${absFormatted}`;
  if (signed && num > 0) return `+₹${absFormatted}`;
  return `₹${absFormatted}`;
};

const drawTableRow = (doc, y, columns, cells, options = {}) => {
  const {
    rowHeight = 20,
    bgColor = null,
    fontName = 'Regular',
    fontSize = 7.5,
    isHeader = false
  } = options;

  let x = doc.page.margins.left;
  const totalWidth = columns.reduce((s, c) => s + c.width, 0);

  if (bgColor) {
    doc.save().rect(x, y, totalWidth, rowHeight).fill(bgColor).restore();
  }

  doc
    .save()
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .rect(x, y, totalWidth, rowHeight)
    .stroke()
    .restore();

  doc.font(fontName).fontSize(fontSize);

  columns.forEach((col, idx) => {
    const cell = cells[idx] ?? '';
    const text = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
    const color =
      typeof cell === 'object' && cell.color
        ? cell.color
        : isHeader
          ? COLORS.primary
          : COLORS.text;

    doc.fillColor(color).text(text, x + 3, y + (rowHeight - fontSize) / 2 - 1, {
      width: col.width - 6,
      align: col.align || 'left',
      lineBreak: false,
      ellipsis: true
    });

    if (idx < columns.length - 1) {
      doc
        .save()
        .lineWidth(0.3)
        .strokeColor(COLORS.border)
        .moveTo(x + col.width, y)
        .lineTo(x + col.width, y + rowHeight)
        .stroke()
        .restore();
    }

    x += col.width;
  });

  return y + rowHeight;
};

const drawSummaryBox = (doc, x, y, width, title, rows) => {
  const height = 84;
  doc
    .save()
    .roundedRect(x, y, width, height, 6)
    .fillAndStroke(COLORS.boxBg, COLORS.border)
    .restore();

  doc.font('Bold').fontSize(9.5).fillColor(COLORS.primary).text(title, x + 12, y + 10, {
    width: width - 24
  });

  let rowY = y + 30;
  rows.forEach((row) => {
    doc.font('Regular').fontSize(8.5).fillColor(COLORS.muted).text(row.label, x + 12, rowY, {
      width: width * 0.55
    });
    doc
      .font('Bold')
      .fontSize(8.5)
      .fillColor(row.color || COLORS.text)
      .text(row.value, x + 12, rowY, {
        width: width - 24,
        align: 'right'
      });
    rowY += 16;
  });
};

export const generateStockReportPdfBuffer = async (
  user,
  accountsData,
  periodLabel = 'Current Month',
  finalStatementData = null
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
      doc.on('data', (chunk) => chunks.push(chunk));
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

      const accountColumns = [
        { label: '#', width: 22, align: 'center' },
        { label: 'Date', width: 56, align: 'left' },
        { label: 'Company Name', width: 102, align: 'left' },
        { label: 'Qty', width: 32, align: 'right' },
        { label: 'IPO Share Price', width: 62, align: 'right' },
        { label: 'Current Share Price', width: 64, align: 'right' },
        { label: 'Profit/Loss (/sh)', width: 64, align: 'right' },
        { label: 'Total Invested', width: 68, align: 'right' },
        { label: 'Total Return', width: 68, align: 'right' },
        { label: 'Net Profit', width: 68, align: 'right' },
        { label: 'Is Withdrawn?', width: 52, align: 'center' },
        { label: 'Sell Price', width: 62, align: 'right' },
        { label: 'Withdrawn Date', width: 65, align: 'center' }
      ];

      const pageBottomLimit = doc.page.height - doc.page.margins.bottom;
      const generatedAt = dayjs().format('DD MMM YYYY, hh:mm A');
      const overallSummaries = [];

      accountsData.forEach((acc, accIdx) => {
        if (accIdx > 0) {
          doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
        }

        // Heading
        doc.font('Bold').fontSize(15).fillColor(COLORS.primary).text(acc.nickname, 28, 26);
        doc
          .font('Regular')
          .fontSize(9)
          .fillColor(COLORS.muted)
          .text(
            `Broker: ${acc.brokerName}  |  Period: ${periodLabel}  |  Ledger Balance: ${formatINR(acc.balance)}  |  Generated: ${generatedAt}`,
            28,
            45
          );

        let y = 66;
        y = drawTableRow(
          doc,
          y,
          accountColumns,
          accountColumns.map((c) => c.label),
          { rowHeight: 24, bgColor: COLORS.headerBg, fontName: 'Bold', fontSize: 7.2, isHeader: true }
        );

        let totalInvested = 0;
        let totalReturn = 0;
        let netProfit = 0;

        let withdrawnInvested = 0;
        let withdrawnReceived = 0;
        let holdingInvested = 0;
        let holdingCurrentValue = 0;

        if (acc.holdings.length === 0 && (!acc.sales || acc.sales.length === 0)) {
          y = drawTableRow(
            doc,
            y,
            accountColumns,
            ['-', '-', 'No stock entries recorded', '-', '-', '-', '-', '-', '-', '-', '-', '-', '-'],
            { rowHeight: 22, bgColor: COLORS.rowAlt, fontName: 'Regular', fontSize: 7.5 }
          );
        } else {
          // 1. Unsold holdings (only unsold shares count toward holdingInvested & holdingCurrentValue)
          const activeHoldings = acc.holdings.filter((h) => h.status === 'holding' && Number(h.quantity) > 0 && !h.isWithdrawn);
          activeHoldings.forEach((h, idx) => {
            if (y + 22 > pageBottomLimit - 105) {
              doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
              y = 28;
              y = drawTableRow(
                doc,
                y,
                accountColumns,
                accountColumns.map((c) => c.label),
                { rowHeight: 24, bgColor: COLORS.headerBg, fontName: 'Bold', fontSize: 7.2, isHeader: true }
              );
            }

            const qty = Number(h.quantity) || 0;
            const ipoPrice = Number(h.buyPrice) || 0;
            const currentPrice = Number(h.currentPrice) || 0;

            const rowInvested = ipoPrice * qty;
            const rowReturn = currentPrice * qty;
            const rowNetProfit = rowReturn - rowInvested;
            const plPerShare = currentPrice - ipoPrice;

            totalInvested += rowInvested;
            totalReturn += rowReturn;
            netProfit += rowNetProfit;
            holdingInvested += rowInvested;
            holdingCurrentValue += rowReturn;

            const rowColor = idx % 2 === 1 ? COLORS.rowAlt : null;
            const plPerShareColor = plPerShare >= 0 ? COLORS.profit : COLORS.loss;
            const netProfitColor = rowNetProfit >= 0 ? COLORS.profit : COLORS.loss;

            y = drawTableRow(
              doc,
              y,
              accountColumns,
              [
                idx + 1,
                (h.purchaseDate || h.createdAt) ? dayjs(h.purchaseDate || h.createdAt).format('DD MMM YY') : '-',
                h.stockName,
                qty,
                formatINR(ipoPrice),
                formatINR(currentPrice),
                { text: formatINR(plPerShare, true), color: plPerShareColor },
                formatINR(rowInvested),
                formatINR(rowReturn),
                { text: formatINR(rowNetProfit, true), color: netProfitColor },
                'Holding',
                '-',
                '-'
              ],
              { rowHeight: 20, bgColor: rowColor, fontName: 'Regular', fontSize: 7.3 }
            );
          });

          // 2. Sold shares from StockSale (uses netReceivable, saleDate, proceeds status)
          (acc.sales || []).forEach((s, sIdx) => {
            if (y + 22 > pageBottomLimit - 105) {
              doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
              y = 28;
              y = drawTableRow(
                doc,
                y,
                accountColumns,
                accountColumns.map((c) => c.label),
                { rowHeight: 24, bgColor: COLORS.headerBg, fontName: 'Bold', fontSize: 7.2, isHeader: true }
              );
            }
            const qty = Number(s.sharesSold) || 0;
            const cost = Number(s.costOfShares) || 0;
            const netRecv = Number(s.netReceivable) || 0;
            const pl = Number(s.realisedPL) || 0;
            const buyPerShare = qty > 0 ? cost / qty : 0;
            const plPerShare = qty > 0 ? pl / qty : 0;
            const statusLabel =
              s.status === 'withdrawn'
                ? 'Withdrawn'
                : s.status === 'partly_withdrawn'
                  ? 'Partly Withdrawn'
                  : 'Pending';

            totalInvested += cost;
            totalReturn += netRecv;
            netProfit += pl;
            withdrawnInvested += cost;
            withdrawnReceived += netRecv;

            const rowColor = (activeHoldings.length + sIdx) % 2 === 1 ? COLORS.rowAlt : null;
            y = drawTableRow(
              doc,
              y,
              accountColumns,
              [
                activeHoldings.length + sIdx + 1,
                s.saleDate ? dayjs(s.saleDate).format('DD MMM YY') : '-',
                s.companyName,
                qty,
                formatINR(buyPerShare),
                formatINR(s.sellPrice),
                { text: formatINR(plPerShare, true), color: plPerShare >= 0 ? COLORS.profit : COLORS.loss },
                formatINR(cost),
                formatINR(netRecv),
                { text: formatINR(pl, true), color: pl >= 0 ? COLORS.profit : COLORS.loss },
                statusLabel,
                formatINR(netRecv),
                s.saleDate ? dayjs(s.saleDate).format('DD MMM YY') : '-'
              ],
              { rowHeight: 20, bgColor: rowColor, fontName: 'Regular', fontSize: 7.3 }
            );
          });
        }

        // TOTAL row
        const totalProfitColor = netProfit >= 0 ? COLORS.profit : COLORS.loss;
        y = drawTableRow(
          doc,
          y,
          accountColumns,
          [
            '',
            '',
            'TOTAL',
            '',
            '',
            '',
            '',
            formatINR(totalInvested),
            formatINR(totalReturn),
            { text: formatINR(netProfit, true), color: totalProfitColor },
            '',
            '',
            ''
          ],
          { rowHeight: 22, bgColor: COLORS.totalBg, fontName: 'Bold', fontSize: 7.5 }
        );

        // Two boxes under the table
        if (y + 100 > pageBottomLimit) {
          doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
          y = 28;
        } else {
          y += 14;
        }

        const withdrawnPL = withdrawnReceived - withdrawnInvested;
        const holdingPL = holdingCurrentValue - holdingInvested;
        const boxWidth = 382;

        drawSummaryBox(doc, 28, y, boxWidth, 'Sold Shares (Net Receivable)', [
          { label: '(a) Cost of sold shares', value: formatINR(withdrawnInvested) },
          { label: '(b) Net receivable (after charges)', value: formatINR(withdrawnReceived) },
          {
            label: '(c) Realised Profit/Loss (net - cost)',
            value: formatINR(withdrawnPL, true),
            color: withdrawnPL >= 0 ? COLORS.profit : COLORS.loss
          }
        ]);

        drawSummaryBox(doc, 28 + boxWidth + 21, y, boxWidth, 'Still Invested (Shares I Am Holding Now)', [
          { label: '(a) Money still invested', value: formatINR(holdingInvested) },
          { label: '(b) Current value', value: formatINR(holdingCurrentValue) },
          {
            label: '(c) Profit/Loss right now (current value - still invested)',
            value: formatINR(holdingPL, true),
            color: holdingPL >= 0 ? COLORS.profit : COLORS.loss
          }
        ]);

        overallSummaries.push({
          nickname: acc.nickname,
          withdrawnInvested,
          withdrawnReceived,
          withdrawnPL,
          holdingInvested,
          holdingCurrentValue,
          holdingPL,
          overallNetPL: withdrawnPL + holdingPL
        });
      });

      // Final Page: Overall Summary
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      doc.font('Bold').fontSize(15).fillColor(COLORS.primary).text('Overall Summary — All Accounts', 28, 26);
      doc
        .font('Regular')
        .fontSize(9)
        .fillColor(COLORS.muted)
        .text(`Account Holder: ${user.name || user.email}  |  Generated: ${generatedAt}`, 28, 45);

      const summaryColumns = [
        { label: 'Account Name', width: 135, align: 'left' },
        { label: 'Withdrawn: Invested', width: 90, align: 'right' },
        { label: 'Withdrawn: Received', width: 90, align: 'right' },
        { label: 'Withdrawn: P/L', width: 92, align: 'right' },
        { label: 'Holding: Invested', width: 90, align: 'right' },
        { label: 'Holding: Current Val', width: 96, align: 'right' },
        { label: 'Holding: P/L', width: 92, align: 'right' },
        { label: 'Overall Net P/L', width: 100, align: 'right' }
      ];

      let sy = 68;
      sy = drawTableRow(
        doc,
        sy,
        summaryColumns,
        summaryColumns.map((c) => c.label),
        { rowHeight: 24, bgColor: COLORS.headerBg, fontName: 'Bold', fontSize: 7.5, isHeader: true }
      );

      const grand = {
        withdrawnInvested: 0,
        withdrawnReceived: 0,
        withdrawnPL: 0,
        holdingInvested: 0,
        holdingCurrentValue: 0,
        holdingPL: 0,
        overallNetPL: 0
      };

      overallSummaries.forEach((row, idx) => {
        grand.withdrawnInvested += row.withdrawnInvested;
        grand.withdrawnReceived += row.withdrawnReceived;
        grand.withdrawnPL += row.withdrawnPL;
        grand.holdingInvested += row.holdingInvested;
        grand.holdingCurrentValue += row.holdingCurrentValue;
        grand.holdingPL += row.holdingPL;
        grand.overallNetPL += row.overallNetPL;

        sy = drawTableRow(
          doc,
          sy,
          summaryColumns,
          [
            row.nickname,
            formatINR(row.withdrawnInvested),
            formatINR(row.withdrawnReceived),
            { text: formatINR(row.withdrawnPL, true), color: row.withdrawnPL >= 0 ? COLORS.profit : COLORS.loss },
            formatINR(row.holdingInvested),
            formatINR(row.holdingCurrentValue),
            { text: formatINR(row.holdingPL, true), color: row.holdingPL >= 0 ? COLORS.profit : COLORS.loss },
            { text: formatINR(row.overallNetPL, true), color: row.overallNetPL >= 0 ? COLORS.profit : COLORS.loss }
          ],
          { rowHeight: 22, bgColor: idx % 2 === 1 ? COLORS.rowAlt : null, fontName: 'Regular', fontSize: 7.8 }
        );
      });

      drawTableRow(
        doc,
        sy,
        summaryColumns,
        [
          'All Accounts',
          formatINR(grand.withdrawnInvested),
          formatINR(grand.withdrawnReceived),
          { text: formatINR(grand.withdrawnPL, true), color: grand.withdrawnPL >= 0 ? COLORS.profit : COLORS.loss },
          formatINR(grand.holdingInvested),
          formatINR(grand.holdingCurrentValue),
          { text: formatINR(grand.holdingPL, true), color: grand.holdingPL >= 0 ? COLORS.profit : COLORS.loss },
          { text: formatINR(grand.overallNetPL, true), color: grand.overallNetPL >= 0 ? COLORS.profit : COLORS.loss }
        ],
        { rowHeight: 24, bgColor: COLORS.totalBg, fontName: 'Bold', fontSize: 8 }
      );

      if (finalStatementData) {
        drawFinalStatementPage(doc, user, finalStatementData, { addNewPage: true });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

export const generateAndEmailStockReport = async (userId, options = {}) => {
  const user = await User.findById(userId);
  if (!user) {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }

  const { fromDate, toDate } = options || {};
  let startDate;
  let endDate;
  let periodLabel;

  if (fromDate || toDate) {
    if (!fromDate || !toDate || !dayjs(fromDate).isValid() || !dayjs(toDate).isValid()) {
      const err = new Error('Both valid From Date and To Date are required');
      err.statusCode = 400;
      throw err;
    }
    startDate = dayjs(fromDate).startOf('day').toDate();
    endDate = dayjs(toDate).endOf('day').toDate();
    if (startDate > endDate) {
      const err = new Error('From Date cannot be after To Date');
      err.statusCode = 400;
      throw err;
    }
    periodLabel = `${dayjs(startDate).format('D MMM YYYY')} - ${dayjs(endDate).format('D MMM YYYY')}`;
  } else {
    startDate = dayjs().startOf('month').toDate();
    endDate = dayjs().endOf('month').toDate();
    periodLabel = `Current Month (${dayjs().format('MMM YYYY')})`;
  }

  const startStr = toIstDateString(startDate);
  const endStr = toIstDateString(endDate);

  const [accounts, holdings, sales, finalStatementData] = await Promise.all([
    IpoAccount.find({ userId }).sort({ createdAt: -1 }).lean(),
    StockHolding.find({
      userId,
      status: 'holding',
      quantity: { $gt: 0 },
      $or: [
        { purchaseDate: { $gte: startDate, $lte: endDate } },
        { purchaseDate: { $exists: false }, createdAt: { $gte: startDate, $lte: endDate } },
        { purchaseDate: null, createdAt: { $gte: startDate, $lte: endDate } }
      ]
    })
      .sort({ purchaseDate: 1, createdAt: 1 })
      .lean(),
    StockSale.find({
      userId,
      saleDate: { $gte: startStr, $lte: endStr }
    })
      .sort({ saleDate: 1, createdAt: 1 })
      .lean(),
    getFinalStatementData(userId, { includeCash: true })
  ]);

  if (accounts.length === 0) {
    const err = new Error('No accounts found to generate stock report');
    err.statusCode = 400;
    throw err;
  }

  const accountsData = accounts.map((acc) => {
    const accId = String(acc._id);
    return {
      id: accId,
      nickname: acc.nickname,
      brokerName: acc.brokerName,
      balance: Number(acc.balance) || 0,
      holdings: holdings.filter((h) => String(h.accountId) === accId),
      sales: sales.filter((s) => String(s.accountId) === accId)
    };
  });

  const pdfBuffer = await generateStockReportPdfBuffer(user, accountsData, periodLabel, finalStatementData);
  const dateTag = dayjs().format('YYYY-MM-DD');

  const mailOptions = {
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: user.email,
    subject: `Your Spendly Stock Account Report (${periodLabel})`,
    text: `Please find attached your Stock Account Report for ${periodLabel} across ${accounts.length} account(s).`,
    attachments: [
      {
        filename: `Spendly_Stock_Report_${dateTag}.pdf`,
        content: pdfBuffer
      }
    ]
  };

  await transporter.sendMail(mailOptions);
  await createNotification(
    userId,
    'report-sent',
    `Your Stock Account Report (${periodLabel}) has been sent to ${user.email}.`
  );

  return { email: user.email, accountsCount: accounts.length, periodLabel };
};

