import IpoAccount from '../models/IpoAccount.model.js';
import IpoApplication from '../models/IpoApplication.model.js';
import Expense from '../models/Expense.model.js';
import StockHolding from '../models/StockHolding.model.js';

export const toPaise = (rupees) => Math.round((Number(rupees) || 0) * 100);
export const fromPaise = (paise) => Math.round(paise) / 100;

/**
 * Single source of truth for an account's total, blocked, and free balances.
 * - totalBalance: actual money in the bank/account (stored `balance`)
 * - blockedAmount: sum of appliedAmount for applications still in 'applied' status
 * - freeAmount: always derived as totalBalance - blockedAmount
 */
export const buildAccountBalanceDto = (accountDoc, activeAppliedApps = []) => {
  const obj = typeof accountDoc.toObject === 'function' ? accountDoc.toObject() : { ...accountDoc };
  const totalPaise = toPaise(obj.balance);
  const blockedPaise = activeAppliedApps.reduce((sum, app) => {
    const amt = Number(app.appliedAmount) > 0 ? Number(app.appliedAmount) : Number(app.amountBlocked) || 0;
    return sum + toPaise(amt);
  }, 0);
  const freePaise = Math.max(0, totalPaise - blockedPaise);

  const totalBalance = fromPaise(totalPaise);
  const blockedAmount = fromPaise(blockedPaise);
  const freeAmount = fromPaise(freePaise);

  return {
    ...obj,
    id: String(obj._id),
    balance: totalBalance,
    totalBalance,
    blocked: blockedAmount,
    blockedAmount,
    freeAmount,
    activeIpoCount: activeAppliedApps.length
  };
};

export const getEnrichedIpoAccounts = async (userId, { accountId = null, session = null } = {}) => {
  const accQuery = accountId
    ? IpoAccount.findOne({ _id: accountId, userId }).lean()
    : IpoAccount.find({ userId }).sort({ createdAt: -1 }).lean();
  const appQuery = IpoApplication.find({
    userId,
    ...(accountId ? { accountId } : {}),
    status: 'applied'
  })
    .select('accountId appliedAmount amountBlocked status')
    .lean();

  if (session) {
    accQuery.session(session);
    appQuery.session(session);
  }

  const [accountsResult, activeApps] = await Promise.all([accQuery, appQuery]);
  const accounts = accountId ? (accountsResult ? [accountsResult] : []) : accountsResult;

  const appsByAccount = new Map();
  for (const app of activeApps) {
    const key = String(app.accountId);
    const arr = appsByAccount.get(key) || [];
    arr.push(app);
    appsByAccount.set(key, arr);
  }

  const enriched = accounts.map((acc) =>
    buildAccountBalanceDto(acc, appsByAccount.get(String(acc._id)) || [])
  );

  return accountId ? enriched[0] || null : enriched;
};

export const getIpoAccountsSummary = async (userId) => {
  const today = new Date().toISOString().split('T')[0];
  const [accounts, needsActionCount] = await Promise.all([
    getEnrichedIpoAccounts(userId),
    IpoApplication.countDocuments({
      userId,
      status: 'applied',
      $or: [
        { allotmentDate: { $lte: today } },
        { resultDate: { $lte: today } },
        { refundDate: { $lte: today } }
      ]
    })
  ]);

  let totalBalancePaise = 0;
  let totalBlockedPaise = 0;
  let activeApplicationsCount = 0;

  for (const acc of accounts) {
    totalBalancePaise += toPaise(acc.totalBalance);
    totalBlockedPaise += toPaise(acc.blockedAmount);
    activeApplicationsCount += acc.activeIpoCount || 0;
  }

  const totalFreePaise = Math.max(0, totalBalancePaise - totalBlockedPaise);
  const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const verifiedTodayCount = accounts.filter(
    (a) => a.lastVerifiedAt && new Date(a.lastVerifiedAt).getTime() > oneDayAgo
  ).length;

  return {
    totalBalance: fromPaise(totalBalancePaise),
    totalBlocked: fromPaise(totalBlockedPaise),
    totalFree: fromPaise(totalFreePaise),
    activeApplicationsCount,
    needsActionCount,
    totalAccounts: accounts.length,
    verifiedTodayCount
  };
};

/**
 * Reconciles every account in READ-ONLY mode.
 * Checks:
 * 1) free = total - blocked
 * 2) blocked = sum of appliedAmount of applications in 'applied' status
 * 3) total = openingBalance + credits - debits - IPO allotted amounts + credited sale proceeds
 */
export const reconcileAllAccounts = async ({ userId = null, logErrors = true } = {}) => {
  const filter = userId ? { userId } : {};
  const accounts = await IpoAccount.find(filter).lean();
  const results = [];

  for (const acc of accounts) {
    const [apps, expenses, holdings] = await Promise.all([
      IpoApplication.find({ accountId: acc._id }).lean(),
      Expense.find({ ipoAccountId: acc._id, isDeleted: { $ne: true } }).lean(),
      StockHolding.find({ accountId: acc._id }).lean()
    ]);

    const activeApps = apps.filter((a) => a.status === 'applied');
    const dto = buildAccountBalanceDto(acc, activeApps);

    const expectedBlockedPaise = toPaise(dto.blockedAmount);
    const storedBlockedPaise = toPaise(acc.blocked || 0);
    const storedBalancePaise = toPaise(acc.balance);
    const derivedFreePaise = toPaise(dto.freeAmount);

    const creditsPaise = expenses
      .filter((e) => e.type === 'Credit')
      .reduce((s, e) => s + toPaise(e.amount), 0);
    const debitsPaise = expenses
      .filter((e) => e.type !== 'Credit')
      .reduce((s, e) => s + toPaise(e.amount), 0);

    // Avoid double-counting legacy "IPO Allotted" Expense debits if they exist alongside allotted applications
    const legacyIpoDebitExpensesPaise = expenses
      .filter((e) => e.type !== 'Credit' && /\(IPO Allotted\)/i.test(e.title || ''))
      .reduce((s, e) => s + toPaise(e.amount), 0);

    const allottedAppsPaise = apps
      .filter((a) => a.status === 'allotted' || a.status === 'partly_allotted')
      .reduce((s, a) => {
        const amt =
          Number(a.allottedAmount) > 0
            ? Number(a.allottedAmount)
            : a.status === 'allotted'
              ? Number(a.appliedAmount) > 0
                ? Number(a.appliedAmount)
                : Number(a.amountBlocked) || 0
              : 0;
        return s + toPaise(amt);
      }, 0);

    const releasedAppsPaise = apps
      .filter((a) => a.status === 'partly_allotted' || a.status === 'not_allotted')
      .reduce((s, a) => {
        const appliedAmt = Number(a.appliedAmount) > 0 ? Number(a.appliedAmount) : Number(a.amountBlocked) || 0;
        const amt =
          Number(a.releasedAmount) > 0
            ? Number(a.releasedAmount)
            : a.status === 'not_allotted'
              ? appliedAmt
              : 0;
        return s + toPaise(amt);
      }, 0);

    // Stock withdrawals already log a Credit Expense ("(Stock Withdrawal)"), so avoid double-counting them
    const nonExpenseSaleProceedsPaise = holdings
      .filter((h) => (h.status === 'sold' || h.isWithdrawn) && Number(h.currentValue) > 0)
      .reduce((s, h) => {
        const hasMatchingCredit = expenses.some(
          (e) => e.type === 'Credit' && toPaise(e.amount) === toPaise(h.currentValue)
        );
        return hasMatchingCredit ? s : s + toPaise(h.currentValue);
      }, 0);

    const hasOpeningBalance = acc.openingBalance !== undefined && acc.openingBalance !== null;
    const openingPaise = hasOpeningBalance ? toPaise(acc.openingBalance) : null;

    const expectedTotalPaise = hasOpeningBalance
      ? openingPaise +
        creditsPaise -
        (debitsPaise - legacyIpoDebitExpensesPaise) -
        allottedAppsPaise +
        releasedAppsPaise +
        nonExpenseSaleProceedsPaise
      : null;

    const blockedMismatch = storedBlockedPaise !== expectedBlockedPaise;
    const freeMismatch = derivedFreePaise !== Math.max(0, storedBalancePaise - expectedBlockedPaise);
    const totalMismatch = expectedTotalPaise !== null && storedBalancePaise !== expectedTotalPaise;

    const difference =
      expectedTotalPaise !== null ? fromPaise(storedBalancePaise - expectedTotalPaise) : null;

    const ok = !blockedMismatch && !freeMismatch && !totalMismatch;

    if (!ok && logErrors) {
      console.error(
        `[Reconciliation Error] Account "${acc.nickname}" (${acc._id}): storedTotal=${fromPaise(storedBalancePaise)}, expectedTotal=${expectedTotalPaise !== null ? fromPaise(expectedTotalPaise) : 'N/A'}, diff=${difference}, storedBlocked=${fromPaise(storedBlockedPaise)}, expectedBlocked=${fromPaise(expectedBlockedPaise)}`
      );
    }

    results.push({
      accountId: String(acc._id),
      nickname: acc.nickname,
      brokerName: acc.brokerName,
      storedTotal: fromPaise(storedBalancePaise),
      expectedTotal: expectedTotalPaise !== null ? fromPaise(expectedTotalPaise) : null,
      difference,
      storedBlocked: fromPaise(storedBlockedPaise),
      expectedBlocked: fromPaise(expectedBlockedPaise),
      freeAmount: fromPaise(derivedFreePaise),
      allottedTotal: fromPaise(allottedAppsPaise),
      credits: fromPaise(creditsPaise),
      debits: fromPaise(debitsPaise),
      hasOpeningBalance,
      ok
    });
  }

  return results;
};
