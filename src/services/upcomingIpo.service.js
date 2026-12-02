import UpcomingIpo from '../models/UpcomingIpo.model.js';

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

export const getUpcomingIpos = async (userId) => {
  return await UpcomingIpo.find({ userId }).sort({ openingDate: 1, createdAt: -1 });
};

export const getUpcomingIpoById = async (userId, id) => {
  return await UpcomingIpo.findOne({ _id: id, userId });
};

export const updateUpcomingIpo = async (userId, id, updates) => {
  const allowed = {};
  if (updates.companyName !== undefined) allowed.companyName = updates.companyName.trim();
  if (updates.priceBand !== undefined) allowed.priceBand = updates.priceBand.trim();
  if (updates.shares !== undefined) allowed.shares = Number(updates.shares);
  if (updates.openingDate !== undefined) allowed.openingDate = updates.openingDate.trim();
  if (updates.closingDate !== undefined) allowed.closingDate = updates.closingDate.trim();
  if (updates.resultDate !== undefined) allowed.resultDate = updates.resultDate.trim();
  if (updates.listingDate !== undefined) allowed.listingDate = updates.listingDate.trim();
  if (updates.status !== undefined) allowed.status = updates.status;

  return await UpcomingIpo.findOneAndUpdate(
    { _id: id, userId },
    { $set: allowed },
    { new: true, runValidators: true }
  );
};

export const deleteUpcomingIpo = async (userId, id) => {
  return await UpcomingIpo.findOneAndDelete({ _id: id, userId });
};

