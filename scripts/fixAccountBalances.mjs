import dotenv from 'dotenv';
import path from 'node:path';
import mongoose from 'mongoose';
import IpoAccount from '../src/models/IpoAccount.model.js';
import IpoApplication from '../src/models/IpoApplication.model.js';
import IpoLedgerEntry from '../src/models/IpoLedgerEntry.model.js';
import { reconcileAllAccounts, toPaise, fromPaise } from '../src/utils/accountBalance.js';

dotenv.config({ path: path.resolve('src/.env') });

const applyChanges = process.argv.includes('--apply');
const ipoArg = process.argv.find((a) => a.startsWith('--ipo='));
const targetIpoName = ipoArg ? ipoArg.slice('--ipo='.length).trim() : 'Jio Platforms ipo';

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI);

  console.log(`\n=== Account Balance Correction Script (${applyChanges ? 'APPLY' : 'DRY-RUN'}) ===`);

  const report = await reconcileAllAccounts({ logErrors: false });
  let totalCorrections = 0;

  for (const row of report) {
    const blockedNeedsFix = row.storedBlocked !== row.expectedBlocked;
    const totalNeedsFix = row.expectedTotal !== null && row.storedTotal !== row.expectedTotal;

    if (blockedNeedsFix || totalNeedsFix) {
      totalCorrections += 1;
      console.log(
        `[RECONCILE MISMATCH] ${row.nickname}: storedTotal=${row.storedTotal}, expectedTotal=${row.expectedTotal ?? 'N/A'}, diff=${row.difference ?? 'N/A'}, storedBlocked=${row.storedBlocked}, expectedBlocked=${row.expectedBlocked}`
      );
      if (applyChanges) {
        const updateFields = {};
        if (blockedNeedsFix) updateFields.blocked = row.expectedBlocked;
        if (totalNeedsFix) updateFields.balance = row.expectedTotal;
        await IpoAccount.updateOne({ _id: row.accountId }, { $set: updateFields });
        await IpoLedgerEntry.create({
          userId: (await IpoAccount.findById(row.accountId).select('userId').lean()).userId,
          accountId: row.accountId,
          ipoName: 'Reconciliation',
          type: 'IPO balance correction',
          amount: Math.abs(row.difference || 0),
          note: `Reconciled balance from ${row.storedTotal} to ${row.expectedTotal}`
        });
      }
      continue;
    }

    // For legacy accounts without openingBalance, check buggy releasedAmount credit on target IPO
    if (!row.hasOpeningBalance && targetIpoName) {
      const apps = await IpoApplication.find({
        accountId: row.accountId,
        ipoName: targetIpoName,
        releasedAmount: { $gt: 0 }
      }).lean();

      let overCreditPaise = 0;
      const appIdsToMark = [];
      for (const app of apps) {
        const alreadyCorrected = await IpoLedgerEntry.exists({
          applicationId: app._id,
          type: 'IPO balance correction'
        });
        if (!alreadyCorrected) {
          overCreditPaise += toPaise(app.releasedAmount);
          appIdsToMark.push(app._id);
        }
      }

      if (overCreditPaise > 0) {
        totalCorrections += 1;
        const overCredit = fromPaise(overCreditPaise);
        const expectedTotal = Math.max(0, fromPaise(toPaise(row.storedTotal) - overCreditPaise));
        console.log(
          `[RELEASE CREDIT FIX] ${row.nickname} (${targetIpoName}): storedTotal=${row.storedTotal}, expectedTotal=${expectedTotal}, difference=+${overCredit} (wrongly added releasedAmount)`
        );

        if (applyChanges) {
          const acc = await IpoAccount.findById(row.accountId);
          acc.balance = expectedTotal;
          await acc.save();

          for (const appId of appIdsToMark) {
            const app = apps.find((a) => String(a._id) === String(appId));
            await IpoLedgerEntry.create({
              userId: acc.userId,
              accountId: acc._id,
              applicationId: app._id,
              ipoName: app.ipoName,
              type: 'IPO balance correction',
              amount: app.releasedAmount,
              lots: (app.appliedLots || app.lots || 0) - (app.allottedLots || 0),
              note: `Reversed wrongly credited releasedAmount (₹${app.releasedAmount}): ${row.storedTotal} -> ${expectedTotal}`
            });
          }
          console.log(`  -> Updated ${row.nickname}: balance=${expectedTotal} and recorded audit ledger.`);
        }
      }
    }
  }

  if (totalCorrections === 0) {
    console.log('\nNo discrepancies or uncorrected release credits found.');
  } else if (!applyChanges) {
    console.log(`\nDry-run complete. ${totalCorrections} account(s) would be updated. Pass --apply to write changes.`);
  }

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error('Error:', err);
  await mongoose.disconnect();
  process.exit(1);
});
