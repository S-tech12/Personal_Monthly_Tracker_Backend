import User from '../models/User.model.js';
import {
  getFinalStatementData,
  generateFinalStatementPdfBuffer,
  saveFinalStatementSnapshot,
  getFinalStatementSnapshots,
  resolveHistoryPdfDateRange,
  generateFinalStatementHistoryPdfBuffer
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

export const saveFinalStatementSnapshotHandler = async (req, res, next) => {
  try {
    const { date, includeCash } = req.body || {};
    const snapshot = await saveFinalStatementSnapshot(req.user._id, {
      date,
      includeCash: includeCash !== false && includeCash !== 'false'
    });
    return apiResponse(res, 200, `Final Statement saved for ${snapshot.date}`, snapshot);
  } catch (error) {
    next(error);
  }
};

export const listFinalStatementSnapshotsHandler = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { from, to } = req.query;
    const data = await getFinalStatementSnapshots(req.user._id, { from, to });
    return apiResponse(res, 200, 'Final Statement history retrieved successfully', data);
  } catch (error) {
    next(error);
  }
};

export const downloadFinalStatementHistoryPdf = async (req, res, next) => {
  try {
    const { mode, from, to } = req.query;
    const range = resolveHistoryPdfDateRange({ mode, from, to });
    const [user, history] = await Promise.all([
      User.findById(req.user._id).lean(),
      getFinalStatementSnapshots(req.user._id, { from: range.from, to: range.to })
    ]);
    const pdfBuffer = await generateFinalStatementHistoryPdfBuffer(user, history.snapshots, range);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Final_Statement_History_${range.from}_to_${range.to}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    next(error);
  }
};
