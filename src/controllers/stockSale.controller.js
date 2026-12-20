import User from '../models/User.model.js';
import IpoLedgerEntry from '../models/IpoLedgerEntry.model.js';
import IpoAccount from '../models/IpoAccount.model.js';
import {
  createStockSale as createStockSaleService,
  listStockSales as listStockSalesService,
  editStockSale as editStockSaleService,
  withdrawSaleProceeds as withdrawSaleProceedsService,
  bulkWithdrawSaleProceeds as bulkWithdrawSaleProceedsService,
  reverseSaleWithdrawal as reverseSaleWithdrawalService,
  deleteStockSale as deleteStockSaleService,
  generateSoldSharesPdfBuffer,
  emailSoldSharesReport as emailSoldSharesReportService
} from '../services/stockSale.service.js';

export const listStockSales = async (req, res, next) => {
  try {
    const data = await listStockSalesService(req.user._id, req.query);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const createStockSale = async (req, res, next) => {
  try {
    const result = await createStockSaleService(req.user._id, req.body);
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const editStockSale = async (req, res, next) => {
  try {
    const result = await editStockSaleService(req.user._id, req.params.id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const deleteStockSale = async (req, res, next) => {
  try {
    const result = await deleteStockSaleService(req.user._id, req.params.id);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const withdrawSaleProceeds = async (req, res, next) => {
  try {
    const result = await withdrawSaleProceedsService(req.user._id, req.params.id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const bulkWithdrawSaleProceeds = async (req, res, next) => {
  try {
    const result = await bulkWithdrawSaleProceedsService(req.user._id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const reverseSaleWithdrawal = async (req, res, next) => {
  try {
    const result = await reverseSaleWithdrawalService(req.user._id, req.params.id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const downloadSoldSharesPdf = async (req, res, next) => {
  try {
    const [user, report] = await Promise.all([
      User.findById(req.user._id).lean(),
      listStockSalesService(req.user._id, req.query)
    ]);
    const pdfBuffer = await generateSoldSharesPdfBuffer(user, report);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="Sold_Shares_Report.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

export const emailSoldSharesReport = async (req, res, next) => {
  try {
    const result = await emailSoldSharesReportService(req.user._id, req.body);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const getAccountLedger = async (req, res, next) => {
  try {
    const acc = await IpoAccount.findOne({ _id: req.params.id, userId: req.user._id }).lean();
    if (!acc) return res.status(404).json({ success: false, message: 'Account not found' });
    const entries = await IpoLedgerEntry.find({ userId: req.user._id, accountId: acc._id })
      .sort({ entryDate: -1, createdAt: -1 })
      .limit(100)
      .lean();
    res.json({
      success: true,
      data: entries.map((e) => ({
        ...e,
        id: String(e._id),
        accountId: String(e.accountId),
        saleId: e.saleId ? String(e.saleId) : null,
        applicationId: e.applicationId ? String(e.applicationId) : null
      }))
    });
  } catch (err) {
    next(err);
  }
};
