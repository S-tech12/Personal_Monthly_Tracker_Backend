import User from '../models/User.model.js';
import {
  getFinalStatementData,
  generateFinalStatementPdfBuffer
} from '../services/finalStatement.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const getFinalStatement = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { asOn, includeCash } = req.query;
    const data = await getFinalStatementData(req.user._id, {
      asOn,
      includeCash: includeCash !== 'false'
    });
    return apiResponse(res, 200, 'Final statement retrieved successfully', data);
  } catch (error) {
    next(error);
  }
};

export const downloadFinalStatementPdf = async (req, res, next) => {
  try {
    const { asOn, includeCash } = req.query;
    const [user, data] = await Promise.all([
      User.findById(req.user._id),
      getFinalStatementData(req.user._id, {
        asOn,
        includeCash: includeCash !== 'false'
      })
    ]);
    const pdfBuffer = await generateFinalStatementPdfBuffer(user, data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Final_Statement_${data.asOn}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    next(error);
  }
};
