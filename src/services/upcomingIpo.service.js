import UpcomingIpo from '../models/UpcomingIpo.model.js';

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

export const getTodayIstDateString = (now = new Date()) => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
};

const validatePriceBandHasPositivePrices = (priceBand) => {
  if (!priceBand || typeof priceBand !== 'string' || !priceBand.trim()) {
    throw createHttpError(400, 'Price band is required');
  }
  if (priceBand.trim().startsWith('-')) {
    throw createHttpError(400, 'Prices in price band must be positive');
  }
  const matches = priceBand.match(/-?\d+(?:\.\d+)?/g);
  if (!matches || matches.length === 0) {
    throw createHttpError(400, 'Price band must contain positive price values');
  }
  for (const m of matches) {
    const num = Number(m);
    if (!Number.isFinite(num) || num <= 0) {
      throw createHttpError(400, 'All prices in price band must be positive');
    }
  }
};

export const createUpcomingIpo = async (userId, ipoData) => {
  const {
    companyName,
    priceBand,
    shares,
    openingDate,
    closingDate,
    resultDate,
    listingDate,
    status
  } = ipoData;

  validatePriceBandHasPositivePrices(priceBand);
  if (closingDate.trim() < openingDate.trim()) {
    throw createHttpError(400, 'Closing date cannot be before opening date');
  }

  const newIpo = new UpcomingIpo({
    userId,
    companyName: companyName.trim(),
    priceBand: priceBand.trim(),
    shares: Number(shares) || 1,
    openingDate: openingDate.trim(),
    closingDate: closingDate.trim(),
    resultDate: resultDate.trim(),
    listingDate: listingDate.trim(),
    status: status || 'upcoming'
  });

  return await newIpo.save();
};

export const getUpcomingIpos = async (userId, now = new Date()) => {
  const todayIst = getTodayIstDateString(now);

  // Automatically mark IPOs whose closing day has passed as 'closed' (without deleting)
  await UpcomingIpo.updateMany(
    {
      userId,
      closingDate: { $lt: todayIst },
      status: { $ne: 'closed' }
    },
    { $set: { status: 'closed' } }
  );

  // Return only IPOs whose closingDate is today or in the future
  return await UpcomingIpo.find({
    userId,
    closingDate: { $gte: todayIst },
    status: { $ne: 'closed' }
  }).sort({ openingDate: 1, createdAt: -1 });
};

export const getUpcomingIpoById = async (userId, id) => {
  return await UpcomingIpo.findOne({ _id: id, userId });
};

export const updateUpcomingIpo = async (userId, id, updates) => {
  const existing = await UpcomingIpo.findOne({ _id: id, userId });
  if (!existing) {
    return null;
  }

  const nextOpening =
    updates.openingDate !== undefined ? updates.openingDate.trim() : existing.openingDate;
  const nextClosing =
    updates.closingDate !== undefined ? updates.closingDate.trim() : existing.closingDate;
  const nextPriceBand =
    updates.priceBand !== undefined ? updates.priceBand.trim() : existing.priceBand;

  validatePriceBandHasPositivePrices(nextPriceBand);
  if (nextClosing < nextOpening) {
    throw createHttpError(400, 'Closing date cannot be before opening date');
  }

  if (updates.shares !== undefined) {
    const numShares = Number(updates.shares);
    if (!Number.isFinite(numShares) || numShares < 1) {
      throw createHttpError(400, 'Lot size / shares must be at least 1');
    }
    existing.shares = numShares;
  }

  if (updates.companyName !== undefined) {
    if (!updates.companyName.trim()) throw createHttpError(400, 'Company name is required');
    existing.companyName = updates.companyName.trim();
  }
  existing.priceBand = nextPriceBand;
  existing.openingDate = nextOpening;
  existing.closingDate = nextClosing;
  if (updates.resultDate !== undefined) existing.resultDate = updates.resultDate.trim();
  if (updates.listingDate !== undefined) existing.listingDate = updates.listingDate.trim();

  const todayIst = getTodayIstDateString();
  if (nextClosing >= todayIst && existing.status === 'closed') {
    existing.status = 'upcoming';
  }
  if (updates.status !== undefined) existing.status = updates.status;

  return await existing.save();
};

export const deleteUpcomingIpo = async (userId, id) => {
  return await UpcomingIpo.findOneAndDelete({ _id: id, userId });
};

