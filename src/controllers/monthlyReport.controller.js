import User from '../models/User.model.js';
import {
  getMonthlyReportData,
  generateMonthlyReportPdfBuffer,
  emailMonthlyReport as emailMonthlyReportService
} from '../services/monthlyReport.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const getMonthlyReport = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { fromMonth, toMonth, accountId } = req.query;
    const data = await getMonthlyReportData(req.user._id, { fromMonth, toMonth, accountId });
    return apiResponse(res, 200, 'Monthly report retrieved successfully', data);
  } catch (error) {
    next(error);
  }
};

export const downloadMonthlyReportPdf = async (req, res, next) => {
  try {
    const { fromMonth, toMonth, accountId } = req.query;
    const [user, data] = await Promise.all([
      User.findById(req.user._id),
      getMonthlyReportData(req.user._id, { fromMonth, toMonth, accountId })
    ]);
    const pdfBuffer = await generateMonthlyReportPdfBuffer(user, data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Monthly_Report_${data.range.fromMonth}_to_${data.range.toMonth}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    next(error);
  }
};

export const emailMonthlyReport = async (req, res, next) => {
  try {
    const { fromMonth, toMonth, accountId } = req.body || {};
    const result = await emailMonthlyReportService(req.user._id, { fromMonth, toMonth, accountId });
    return apiResponse(res, 200, `Monthly report sent to ${result.email}`, result);
  } catch (error) {
    next(error);
  }
};
