import {
  createUpcomingIpo as createUpcomingIpoService,
  getUpcomingIpos as getUpcomingIposService,
  getUpcomingIpoById as getUpcomingIpoByIdService,
  updateUpcomingIpo as updateUpcomingIpoService,
  deleteUpcomingIpo as deleteUpcomingIpoService
} from '../services/upcomingIpo.service.js';
import { getMarketUpcomingIpos as getMarketUpcomingIposService } from '../services/ipoAlerts.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const createUpcomingIpo = async (req, res, next) => {
  try {
    const {
      companyName,
      priceBand,
      shares,
      openingDate,
      closingDate,
      resultDate,
      listingDate
    } = req.body;

    const errors = {};

    if (!companyName || typeof companyName !== 'string' || !companyName.trim()) {
      errors.companyName = 'Company name is required';
    }

    if (!priceBand || typeof priceBand !== 'string' || !priceBand.trim()) {
      errors.priceBand = 'Price band is required (e.g. ₹371 - ₹390)';
    }

    const numShares = Number(shares);
    if (!shares || isNaN(numShares) || numShares < 1) {
      errors.shares = 'Number of shares must be at least 1';
    }

    if (!openingDate || typeof openingDate !== 'string' || !openingDate.trim()) {
      errors.openingDate = 'Opening date is required';
    }

    if (!closingDate || typeof closingDate !== 'string' || !closingDate.trim()) {
      errors.closingDate = 'Closing date is required';
    }

    if (!resultDate || typeof resultDate !== 'string' || !resultDate.trim()) {
      errors.resultDate = 'Result / Allotment date is required';
    }

    if (!listingDate || typeof listingDate !== 'string' || !listingDate.trim()) {
      errors.listingDate = 'Listing date is required';
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        data: errors
      });
    }

    const ipo = await createUpcomingIpoService(req.user._id, {
      companyName,
      priceBand,
      shares: numShares,
      openingDate,
      closingDate,
      resultDate,
      listingDate
    });

    return apiResponse(res, 201, 'Upcoming IPO added successfully', ipo);
  } catch (error) {
    next(error);
  }
};

export const getUpcomingIpos = async (req, res, next) => {
  try {
    const ipos = await getUpcomingIposService(req.user._id);
    return apiResponse(res, 200, 'Upcoming IPOs retrieved successfully', ipos);
  } catch (error) {
    next(error);
  }
};

export const getMarketUpcomingIpos = async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
    const data = await getMarketUpcomingIposService({ forceRefresh });
    return apiResponse(res, 200, 'Market upcoming IPOs retrieved successfully', data);
  } catch (error) {
    next(error);
  }
};

export const getUpcomingIpo = async (req, res, next) => {
  try {
    const ipo = await getUpcomingIpoByIdService(req.user._id, req.params.id);
    if (!ipo) {
      return apiResponse(res, 404, 'Upcoming IPO not found');
    }
    return apiResponse(res, 200, 'Upcoming IPO retrieved successfully', ipo);
  } catch (error) {
    next(error);
  }
};

export const updateUpcomingIpo = async (req, res, next) => {
  try {
    const ipo = await updateUpcomingIpoService(req.user._id, req.params.id, req.body);
    if (!ipo) {
      return apiResponse(res, 404, 'Upcoming IPO not found');
    }
    return apiResponse(res, 200, 'Upcoming IPO updated successfully', ipo);
  } catch (error) {
    next(error);
  }
};

export const deleteUpcomingIpo = async (req, res, next) => {
  try {
    const ipo = await deleteUpcomingIpoService(req.user._id, req.params.id);
    if (!ipo) {
      return apiResponse(res, 404, 'Upcoming IPO not found');
    }
    return apiResponse(res, 200, 'Upcoming IPO deleted successfully');
  } catch (error) {
    next(error);
  }
};

