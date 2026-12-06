import {
  createWithdrawalReturn,
  updateWithdrawalReturn,
  deleteWithdrawalReturn
} from '../services/withdrawalReturn.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const createReturn = async (req, res, next) => {
  try {
    const result = await createWithdrawalReturn(req.user._id, req.params.id, req.body || {});
    return apiResponse(res, 201, 'Unused money returned and adjusted', result);
  } catch (error) {
    next(error);
  }
};

export const updateReturn = async (req, res, next) => {
  try {
    const result = await updateWithdrawalReturn(req.user._id, req.params.returnId, req.body || {});
    return apiResponse(res, 200, 'Return adjustment updated', result);
  } catch (error) {
    next(error);
  }
};

export const deleteReturn = async (req, res, next) => {
  try {
    const result = await deleteWithdrawalReturn(req.user._id, req.params.returnId);
    return apiResponse(res, 200, 'Return adjustment deleted and balances restored', result);
  } catch (error) {
    next(error);
  }
};
