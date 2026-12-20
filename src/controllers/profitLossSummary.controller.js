import User from '../models/User.model.js';
import {
  getProfitLossSummary as getProfitLossSummaryService,
  generateProfitLossPdfBuffer,
  emailProfitLossReport as emailProfitLossReportService
} from '../services/profitLossSummary.service.js';

export const getProfitLossSummary = async (req, res, next) => {
  try {
    const data = await getProfitLossSummaryService(req.user._id, req.query);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const downloadProfitLossPdf = async (req, res, next) => {
  try {
    const [user, summaryData] = await Promise.all([
      User.findById(req.user._id).lean(),
      getProfitLossSummaryService(req.user._id, req.query)
    ]);
    const pdfBuffer = await generateProfitLossPdfBuffer(user, summaryData);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Profit_Loss_Summary_${summaryData.filters.from}_to_${summaryData.filters.to}.pdf"`
    );
    res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

export const emailProfitLossReport = async (req, res, next) => {
  try {
    const result = await emailProfitLossReportService(req.user._id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};
