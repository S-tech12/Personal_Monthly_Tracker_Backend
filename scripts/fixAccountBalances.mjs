import dotenv from 'dotenv';
import path from 'node:path';
import mongoose from 'mongoose';
import IpoAccount from '../src/models/IpoAccount.model.js';
import { reconcileAllAccounts } from '../src/utils/accountBalance.js';

dotenv.config({ path: path.resolve('src/.env') });

const applyChanges = process.argv.includes('--apply');

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const report = await reconcileAllAccounts({ logErrors: false });

  console.log(`\n=== Account Balance Reconciliation (${applyChanges ? 'APPLY' : 'DRY-RUN'}) ===`);
  let changes = 0;

  for (const row of report) {
    const blockedNeedsFix = row.storedBlocked !== row.expectedBlocked;
    const totalNeedsFix = row.expectedTotal !== null && row.storedTotal !== row.expectedTotal;

    if (!blockedNeedsFix && !totalNeedsFix) {
      console.log(`[OK] ${row.nickname}: total=${row.storedTotal}, blocked=${row.storedBlocked}, free=${row.freeAmount}`);
      continue;
    }

    changes += 1;
    console.log(
      `[MISMATCH] ${row.nickname} (${row.accountId}):` +
        ` storedTotal=${row.storedTotal}, expectedTotal=${row.expectedTotal ?? 'N/A (no openingBalance)'}, diff=${row.difference ?? 'N/A'},` +
        ` storedBlocked=${row.storedBlocked}, expectedBlocked=${row.expectedBlocked}`
    );

    if (applyChanges) {
      const updateFields = {};
      if (blockedNeedsFix) updateFields.blocked = row.expectedBlocked;
      if (totalNeedsFix) updateFields.balance = row.expectedTotal;
      await IpoAccount.updateOne({ _id: row.accountId }, { $set: updateFields });
      console.log(`  -> Updated ${row.nickname}:`, updateFields);
    }
  }

  if (changes === 0) {
    console.log('\nNo discrepancies found.');
  } else if (!applyChanges) {
    console.log(`\nDry-run complete. ${changes} account(s) would be updated. Pass --apply to write changes.`);
  }

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error('Error:', err);
  await mongoose.disconnect();
  process.exit(1);
});
