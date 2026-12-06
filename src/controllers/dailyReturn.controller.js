import {
  saveTodayDailyReturns,
  getTodayDailyReturns,
  getCurrentWeekDailyReturns,
  getDailyReturnsHistory
} from '../services/dailyReturn.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const upsertTodayReturns = async (req, res, next) => {
  try {
    const { entries } = req.body || {};
    const result = await saveTodayDailyReturns(req.user._id, entries);
    return apiResponse(res, 200, 'Daily returns saved for today', result);
  } catch (error) {
    next(error);
  }
};

export const getTodayReturns = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const result = await getTodayDailyReturns(req.user._id);
    return apiResponse(res, 200, 'Today daily returns retrieved', result);
  } catch (error) {
    next(error);
  }
};

export const getCurrentWeekReturns = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const result = await getCurrentWeekDailyReturns(req.user._id);
    return apiResponse(res, 200, 'Current week daily returns retrieved', result);
  } catch (error) {
    next(error);
  }
};

export const getHistoryReturns = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const accountId = req.query.accountId || null;
    const result = await getDailyReturnsHistory(req.user._id, accountId);
    return apiResponse(res, 200, 'Daily returns history retrieved', result);
  } catch (error) {
    next(error);
  }
};

