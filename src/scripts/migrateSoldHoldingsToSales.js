import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import dayjs from 'dayjs';
import StockHolding from '../models/StockHolding.model.js';
import StockSale from '../models/StockSale.model.js';
import { LONG_TERM_HOLDING_DAYS } from '../config/stockConfig.js';
import { toIstDateString } from '../services/stockAccount.service.js';
import { toPaise, fromPaise } from '../utils/accountBalance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const apply = process.argv.includes('--apply');

async function main() {
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI missing in src/.env');
  }
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to DB (${mongoose.connection.name}) | Mode: ${apply ? 'APPLY' : 'DRY-RUN'}`);

  try {
    const legacySoldHoldings = await StockHolding.find({
      $or: [{ status: 'sold' }, { isWithdrawn: true }],
      quantity: { $gt: 0 }
    }).lean();

    const existingMigrated = await StockSale.find({ isLegacyMigrated: true })
      .select('allocations.holdingId')
      .lean();
    const alreadyMigratedIds = new Set();
    for (const s of existingMigrated) {
      for (const a of s.allocations || []) {
        alreadyMigratedIds.add(String(a.holdingId));
      }
    }

    const toMigrate = legacySoldHoldings.filter((h) => !alreadyMigratedIds.has(String(h._id)));

    let beforeShares = 0;
    let beforeCostPaise = 0;
    let beforeProceedsPaise = 0;

    const docsToInsert = [];

    for (const h of toMigrate) {
      const qty = Number(h.quantity) || 0;
      const buyPrice = Number(h.buyPrice) || 0;
      const sellPrice = Number(h.sellPrice ?? h.currentPrice) || 0;
      const costPaise = toPaise(h.investedAmount ?? qty * buyPrice);
      const proceedsPaise = toPaise(h.currentValue ?? qty * sellPrice);
      const realisedPaise = proceedsPaise - costPaise;

      beforeShares += qty;
      beforeCostPaise += costPaise;
      beforeProceedsPaise += proceedsPaise;

      const purchaseDateStr = toIstDateString(h.purchaseDate || h.createdAt);
      const saleDateStr = toIstDateString(h.withdrawnDate || h.updatedAt || h.createdAt);
      const holdingDays = Math.max(0, dayjs(saleDateStr).diff(dayjs(purchaseDateStr), 'day'));

      docsToInsert.push({
        userId: h.userId,
        accountId: h.accountId,
        companyName: h.stockName,
        normalizedCompany: (h.stockName || '').trim().toLowerCase(),
        sharesSold: qty,
        sellPrice,
        grossAmount: fromPaise(proceedsPaise),
        chargesBreakdown: { brokerage: 0, stt: 0, dpCharges: 0, exchangeCharges: 0, tax: 0 },
        totalCharges: 0,
        netReceivable: fromPaise(proceedsPaise),
        costOfShares: fromPaise(costPaise),
        realisedPL: fromPaise(realisedPaise),
        realisedPLPct: costPaise > 0 ? Math.round((realisedPaise / costPaise) * 10000) / 100 : 0,
        saleDate: saleDateStr,
        holdingDays,
        termType: holdingDays >= LONG_TERM_HOLDING_DAYS ? 'Long term' : 'Short term',
        allocationMethod: 'fifo',
        allocations: [
          {
            holdingId: h._id,
            quantity: qty,
            buyPrice,
            costAmount: fromPaise(costPaise),
            purchaseDate: purchaseDateStr
          }
        ],
        withdrawnAmount: fromPaise(proceedsPaise),
        pendingAmount: 0,
        status: 'withdrawn',
        withdrawals: [
          {
            amount: fromPaise(proceedsPaise),
            date: saleDateStr,
            notes: 'Legacy migrated withdrawal',
            withdrawnAt: h.withdrawnDate || h.updatedAt || new Date()
          }
        ],
        notes: h.notes || 'Migrated from legacy sold holding',
        isLegacyMigrated: true,
        auditLog: [
          {
            action: 'migrated',
            byUserId: h.userId,
            at: new Date(),
            note: 'Migrated legacy sold/withdrawn holding to StockSale (no account balance change)'
          }
        ]
      });
    }

    console.log('--- Migration Summary ---');
    console.log(`Total legacy sold/withdrawn holdings found: ${legacySoldHoldings.length}`);
    console.log(`Already migrated (skipped): ${legacySoldHoldings.length - toMigrate.length}`);
    console.log(`Pending migration: ${toMigrate.length}`);
    console.log(`Shares: ${beforeShares}`);
    console.log(`Total Cost: ₹${fromPaise(beforeCostPaise)}`);
    console.log(`Total Net/Withdrawn Proceeds: ₹${fromPaise(beforeProceedsPaise)}`);
    console.log(`Total Realised P/L: ₹${fromPaise(beforeProceedsPaise - beforeCostPaise)}`);
    console.log('Account balance changes: ₹0 (NO balances modified)');

    if (apply && docsToInsert.length > 0) {
      await StockSale.insertMany(docsToInsert);
      console.log(`APPLIED: Inserted ${docsToInsert.length} StockSale records.`);
    } else if (!apply) {
      console.log('DRY-RUN complete. Re-run with --apply to write changes.');
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
