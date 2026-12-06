import fs from 'node:fs';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import dayjs from 'dayjs';
import User from '../models/User.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import Expense from '../models/Expense.model.js';
import { enrichWithdrawalsWithReturns } from './withdrawalReturn.service.js';
import { transporter } from '../config/mailer.js';
import { createNotification } from './notification.service.js';

const FONT_CANDIDATES = [
  { regular: 'C:\\Windows\\Fonts\\segoeui.ttf', bold: 'C:\\Windows\\Fonts\\segoeuib.ttf' },
  { regular: 'C:\\Windows\\Fonts\\arial.ttf', bold: 'C:\\Windows\\Fonts\\arialbd.ttf' }
];

const resolveFonts = () => {
  for (const pair of FONT_CANDIDATES) {
    if (fs.existsSync(pair.regular) && fs.existsSync(pair.bold)) {
      return pair;
    }
  }
  return null;
};

const formatINR = (val) => {
  const num = Number(val) || 0;
  const absFormatted = Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  return num < 0 ? `-₹${absFormatted}` : `₹${absFormatted}`;
};

const drawRow = (doc, y, cols, cells, opts = {}) => {
  const { rowHeight = 22, bgColor = null, fontName = 'Regular', fontSize = 9, isHeader = false } = opts;
  const startX = doc.page.margins.left;
  const totalWidth = cols.reduce((s, c) => s + c.width, 0);

  if (bgColor) {
    doc.save().rect(startX, y, totalWidth, rowHeight).fill(bgColor).restore();
  }

  doc.save().lineWidth(0.5).strokeColor('#cbd5e1').rect(startX, y, totalWidth, rowHeight).stroke().restore();
  doc.font(fontName).fontSize(fontSize);

  let x = startX;
  cols.forEach((col, i) => {
    const cell = cells[i] ?? '';
    const text = typeof cell === 'object' ? String(cell.text ?? '') : String(cell);
    const color =
      typeof cell === 'object' && cell.color
        ? cell.color
        : isHeader
          ? '#00236f'
          : '#0f172a';

    doc.fillColor(color).text(text, x + 6, y + (rowHeight - fontSize) / 2 - 1, {
      width: col.width - 12,
      align: col.align || 'left',
      lineBreak: false,
      ellipsis: true
    });

    if (i < cols.length - 1) {
      doc
        .save()
        .lineWidth(0.3)
        .strokeColor('#cbd5e1')
        .moveTo(x + col.width, y)
        .lineTo(x + col.width, y + rowHeight)
        .stroke()
        .restore();
    }
    x += col.width;
  });

  return y + rowHeight;
};

export const generateCrDrPdfBuffer = async ({
  user,
  account,
  transactions,
  startDate,
  endDate,
  openingBalance,
  closingBalance,
  totalDr,
  totalCr,
  showAdjustments = false
}) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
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

      const startLabel = dayjs(startDate).format('DD MMM YYYY');
      const endLabel = dayjs(endDate).format('DD MMM YYYY');

      doc.font('Bold').fontSize(16).fillColor('#00236f').text(`Account Cr / Dr Statement — ${account.nickname}`, 40, 38);
      doc
        .font('Regular')
        .fontSize(9.5)
        .fillColor('#475569')
        .text(`Broker: ${account.brokerName}  |  Account Holder: ${user.name || user.email}`, 40, 60);
      doc.text(`Period: ${startLabel} to ${endLabel}`, 40, 74);

      // Usable width = 595.28 - 80 = 515.28 -> 515
      const cols = [
        { label: 'Date', width: 95, align: 'left' },
        { label: 'Description', width: 220, align: 'left' },
        { label: 'Dr', width: 100, align: 'right' },
        { label: 'Cr', width: 100, align: 'right' }
      ];

      let y = 98;
      y = drawRow(
        doc,
        y,
        cols,
        cols.map((c) => c.label),
        { rowHeight: 24, bgColor: '#eef2ff', fontName: 'Bold', fontSize: 9.5, isHeader: true }
      );

      const bottomLimit = doc.page.height - doc.page.margins.bottom;

      if (transactions.length === 0) {
        y = drawRow(
          doc,
          y,
          cols,
          ['-', 'No Credit or Debit transactions in this period', '-', '-'],
          { rowHeight: 24, bgColor: '#f8fafc', fontName: 'Regular', fontSize: 9 }
        );
      } else {
        transactions.forEach((tx, idx) => {
          if (y + 24 > bottomLimit - 95) {
            doc.addPage({ size: 'A4', margin: 40 });
            y = 40;
            y = drawRow(
              doc,
              y,
              cols,
              cols.map((c) => c.label),
              { rowHeight: 24, bgColor: '#eef2ff', fontName: 'Bold', fontSize: 9.5, isHeader: true }
            );
          }

          const isIncomingTransfer = Boolean(
            tx.isWithdrawal &&
            tx.purposeAccountId &&
            String(tx.purposeAccountId) === String(account._id)
          );
          const isCredit = tx.type === 'Credit' || isIncomingTransfer;
          const ws = tx.isWithdrawal ? tx.withdrawalSummary : null;
          const displayAmount = ws ? ws.netAmount : tx.amount;

          let descText = tx.title;
          if (ws && ws.returnedAmount > 0) {
            const wFmt = Number(ws.withdrawnAmount).toLocaleString('en-IN');
            const rFmt = Number(ws.returnedAmount).toLocaleString('en-IN');
            descText = `${tx.title} (${wFmt} withdrawn, ${rFmt} returned)`;
          }

          y = drawRow(
            doc,
            y,
            cols,
            [
              dayjs(tx.expenseDateTime).format('DD MMM YYYY'),
              descText,
              isCredit ? '-' : { text: formatINR(displayAmount), color: '#dc2626' },
              isCredit ? { text: formatINR(displayAmount), color: '#16a34a' } : '-'
            ],
            { rowHeight: 22, bgColor: idx % 2 === 1 ? '#f8fafc' : null, fontName: 'Regular', fontSize: 9 }
          );

          if (showAdjustments && ws && ws.returns.length > 0) {
            ws.returns.forEach((ret) => {
              if (y + 20 > bottomLimit - 95) {
                doc.addPage({ size: 'A4', margin: 40 });
                y = 40;
                y = drawRow(
                  doc,
                  y,
                  cols,
                  cols.map((c) => c.label),
                  { rowHeight: 24, bgColor: '#eef2ff', fontName: 'Bold', fontSize: 9.5, isHeader: true }
                );
              }
              const retNote = ret.note ? `Return adjustment: ${ret.note}` : 'Return adjustment';
              y = drawRow(
                doc,
                y,
                cols,
                [
                  `  ${dayjs(ret.date).format('DD MMM YYYY')}`,
                  `  ↳ ${retNote}`,
                  '-',
                  { text: formatINR(ret.amount), color: '#64748b' }
                ],
                { rowHeight: 18, bgColor: '#f1f5f9', fontName: 'Regular', fontSize: 8 }
              );
            });
          }
        });
      }

      // Totals Row
      y = drawRow(
        doc,
        y,
        cols,
        [
          '',
          'TOTAL',
          { text: formatINR(totalDr), color: '#dc2626' },
          { text: formatINR(totalCr), color: '#16a34a' }
        ],
        { rowHeight: 24, bgColor: '#e2e8f0', fontName: 'Bold', fontSize: 9.5 }
      );

      // Opening & Closing Balance Box at the end
      if (y + 85 > bottomLimit) {
        doc.addPage({ size: 'A4', margin: 40 });
        y = 40;
      } else {
        y += 16;
      }

      doc
        .save()
        .roundedRect(40, y, 515, 64, 6)
        .fillAndStroke('#f8fafc', '#cbd5e1')
        .restore();

      doc.font('Bold').fontSize(10).fillColor('#00236f').text('Balance Summary', 54, y + 10);

      doc.font('Regular').fontSize(9.5).fillColor('#475569').text(`Opening Balance (${startLabel}):`, 54, y + 29);
      doc.font('Bold').fontSize(9.5).fillColor('#0f172a').text(formatINR(openingBalance), 54, y + 29, {
        width: 485,
        align: 'right'
      });

      doc.font('Regular').fontSize(9.5).fillColor('#475569').text(`Closing Balance (As of ${endLabel}):`, 54, y + 45);
      doc.font('Bold').fontSize(9.5).fillColor('#00236f').text(formatINR(closingBalance), 54, y + 45, {
        width: 485,
        align: 'right'
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

export const generateAndSendCrDrReport = async (userId, accountId, options = {}) => {
  const { showAdjustments = false } = options || {};
  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    const err = new Error('Valid account ID is required');
    err.statusCode = 400;
    throw err;
  }

  const [user, account] = await Promise.all([
    User.findById(userId),
    IpoAccount.findOne({ _id: accountId, userId }).lean()
  ]);

  if (!user) {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }
  if (!account) {
    const err = new Error('Account not found');
    err.statusCode = 404;
    throw err;
  }

  const startDate = dayjs().startOf('month').toDate();
  const endDate = new Date();

  const rawTransactions = await Expense.find({
    userId,
    $or: [
      { ipoAccountId: account._id },
      { isWithdrawal: true, purposeAccountId: account._id }
    ],
    expenseDateTime: { $gte: startDate, $lte: endDate }
  })
    .sort({ expenseDateTime: 1 })
    .lean();

  const transactions = await enrichWithdrawalsWithReturns(rawTransactions);

  let totalDr = 0;
  let totalCr = 0;
  transactions.forEach((tx) => {
    const isIncomingTransfer = Boolean(
      tx.isWithdrawal &&
      tx.purposeAccountId &&
      String(tx.purposeAccountId) === String(account._id)
    );
    const amount = tx.isWithdrawal && tx.withdrawalSummary
      ? Number(tx.withdrawalSummary.netAmount) || 0
      : Number(tx.amount) || 0;

    if (tx.type === 'Credit' || isIncomingTransfer) totalCr += amount;
    else totalDr += amount;
  });

  const closingBalance = Number(account.balance) || 0;
  const openingBalance = closingBalance - (totalCr - totalDr);

  const pdfBuffer = await generateCrDrPdfBuffer({
    user,
    account,
    transactions,
    startDate,
    endDate,
    openingBalance,
    closingBalance,
    totalDr,
    totalCr,
    showAdjustments
  });

  const startLabel = dayjs(startDate).format('D MMM YYYY');
  const endLabel = dayjs(endDate).format('D MMM YYYY');

  const mailOptions = {
    from: `"Spendly" <${process.env.EMAIL_USER}>`,
    to: user.email,
    subject: `Spendly Cr/Dr Report — ${account.nickname} (${startLabel} - ${endLabel})`,
    text: `Please find attached your Cr/Dr Statement for ${account.nickname} from ${startLabel} to ${endLabel}.`,
    attachments: [
      {
        filename: `CrDr_Report_${account.nickname.replace(/[^a-zA-Z0-9]/g, '_')}.pdf`,
        content: pdfBuffer
      }
    ]
  };

  await transporter.sendMail(mailOptions);
  await createNotification(
    userId,
    'report-sent',
    `Cr/Dr Report for ${account.nickname} (${startLabel} - ${endLabel}) has been sent to ${user.email}.`
  );

  return {
    email: user.email,
    accountNickname: account.nickname,
    openingBalance,
    closingBalance,
    totalDr,
    totalCr,
    transactionsCount: transactions.length
  };
};

