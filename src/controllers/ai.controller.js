import crypto from 'node:crypto';
import multer from 'multer';
import { getAiConfig } from '../config/aiConfig.js';
import {
  extractFromImage,
  getAiUsage,
  testAiConnection,
  getExtractionProgress
} from '../services/aiExtraction.service.js';
import {
  applyUpcomingIpoRules,
  applyDailyReturnsRules,
  applyStockPricesRules,
  saveBulkStockPrices
} from '../services/aiRules.service.js';
import { createUpcomingIposBulk } from '../services/upcomingIpo.service.js';
import { saveBulkImportedDailyReturns } from '../services/dailyReturn.service.js';

const { maxImageBytes, maxImagesPerRequest } = getAiConfig();

const multerInstance = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: maxImageBytes,
    files: maxImagesPerRequest
  }
});

export const aiUpload = {
  array: (fieldName, maxCount = maxImagesPerRequest) => (req, res, next) => {
    multerInstance.array(fieldName, maxCount)(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          message: 'Image exceeds maximum size of 5 MB.',
          data: { errorCode: 'AI_BAD_IMAGE' }
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          success: false,
          message: `Maximum ${maxImagesPerRequest} images per request.`,
          data: { errorCode: 'AI_BAD_IMAGE' }
        });
      }
      return res.status(400).json({
        success: false,
        message: 'Could not read uploaded image. Use PNG, JPG, or WEBP under 5 MB.',
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    });
  }
};

// Use res.on('close') with !res.writableEnded so we only abort on actual client disconnect
const attachClientAbort = (res) => {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => res.off('close', onClose)
  };
};

export const extractUpcomingIpo = async (req, res, next) => {
  const { signal, cleanup } = attachClientAbort(res);
  try {
    const files = req.files?.length ? req.files : req.file ? [req.file] : [];
    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please upload at least one screenshot',
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }
    if (files.length > maxImagesPerRequest) {
      return res.status(400).json({
        success: false,
        message: `Maximum ${maxImagesPerRequest} images per request`,
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }

    const requestId = String(req.headers['x-ai-request-id'] || crypto.randomUUID().slice(0, 8));
    const allRaw = [];
    let modelUsed = '';
    let attemptsUsed = 0;
    let anyCached = false;

    for (const file of files) {
      const resExt = await extractFromImage({
        userId: req.user._id,
        type: 'upcoming-ipo',
        imageBuffer: file.buffer,
        mimeType: file.mimetype,
        requestId,
        externalAbortSignal: signal
      });
      modelUsed = resExt.modelUsed;
      attemptsUsed += resExt.attemptsUsed || 0;
      if (resExt.cached) anyCached = true;
      allRaw.push(...(resExt.extraction?.ipos || []));
      file.buffer = null;
    }

    const rows = await applyUpcomingIpoRules(req.user._id, allRaw);
    res.json({
      success: true,
      data: { rows, modelUsed, attemptsUsed, cached: anyCached, requestId }
    });
  } catch (err) {
    next(err);
  } finally {
    cleanup();
  }
};

export const extractDailyReturns = async (req, res, next) => {
  const { signal, cleanup } = attachClientAbort(res);
  try {
    const files = req.files?.length ? req.files : req.file ? [req.file] : [];
    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please upload at least one screenshot',
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }
    if (files.length > maxImagesPerRequest) {
      return res.status(400).json({
        success: false,
        message: `Maximum ${maxImagesPerRequest} images per request`,
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }

    let accountIds = [];
    let dates = [];
    try {
      if (req.body.accountIds) accountIds = JSON.parse(req.body.accountIds);
      if (req.body.dates) dates = JSON.parse(req.body.dates);
    } catch {
      // ignore invalid JSON metadata
    }

    const requestId = String(req.headers['x-ai-request-id'] || crypto.randomUUID().slice(0, 8));
    const extractedPerImage = [];
    let modelUsed = '';
    let attemptsUsed = 0;
    let anyCached = false;

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const resExt = await extractFromImage({
        userId: req.user._id,
        type: 'daily-returns',
        imageBuffer: file.buffer,
        mimeType: file.mimetype,
        requestId,
        externalAbortSignal: signal
      });
      modelUsed = resExt.modelUsed;
      attemptsUsed += resExt.attemptsUsed || 0;
      if (resExt.cached) anyCached = true;
      extractedPerImage.push({ imageIndex: i, extraction: resExt.extraction });
      file.buffer = null;
    }

    const reviewed = await applyDailyReturnsRules(req.user._id, extractedPerImage, {
      accountIds,
      dates
    });

    res.json({
      success: true,
      data: { ...reviewed, modelUsed, attemptsUsed, cached: anyCached, requestId }
    });
  } catch (err) {
    next(err);
  } finally {
    cleanup();
  }
};

export const getAiUsageHandler = async (req, res, next) => {
  try {
    const data = await getAiUsage(req.user._id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const getAiStatusHandler = async (req, res, next) => {
  try {
    const progress = getExtractionProgress(req.user._id, String(req.params.requestId || ''));
    res.json({ success: true, data: progress });
  } catch (err) {
    next(err);
  }
};

export const testAiConnectionHandler = async (req, res, next) => {
  try {
    const data = await testAiConnection(req.user._id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const saveUpcomingIposBulkHandler = async (req, res, next) => {
  try {
    const created = await createUpcomingIposBulk(req.user._id, req.body?.items || []);
    res.status(201).json({ success: true, data: created });
  } catch (err) {
    next(err);
  }
};

export const saveDailyReturnsImportHandler = async (req, res, next) => {
  try {
    const data = await saveBulkImportedDailyReturns(req.user._id, req.body || {});
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const extractStockPrices = async (req, res, next) => {
  const { signal, cleanup } = attachClientAbort(res);
  try {
    const files = req.files?.length ? req.files : req.file ? [req.file] : [];
    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please upload at least one screenshot',
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }
    const accountId = String(req.body.accountId || '').trim();
    if (!accountId) {
      return res.status(400).json({
        success: false,
        message: 'Account ID is required',
        data: { errorCode: 'AI_BAD_IMAGE' }
      });
    }
    const requestedDate = req.body.date ? String(req.body.date).trim() : null;
    const requestId = String(req.headers['x-ai-request-id'] || crypto.randomUUID().slice(0, 8));

    const mergedCompanies = [];
    let asOfDate = null;
    let modelUsed = '';
    let attemptsUsed = 0;
    let anyCached = false;

    for (const file of files) {
      const resExt = await extractFromImage({
        userId: req.user._id,
        type: 'stock-prices',
        imageBuffer: file.buffer,
        mimeType: file.mimetype,
        requestId,
        externalAbortSignal: signal
      });
      modelUsed = resExt.modelUsed;
      attemptsUsed += resExt.attemptsUsed || 0;
      if (resExt.cached) anyCached = true;
      if (!asOfDate && resExt.extraction?.asOfDate) asOfDate = resExt.extraction.asOfDate;
      mergedCompanies.push(...(resExt.extraction?.companies || []));
      file.buffer = null;
    }

    const reviewed = await applyStockPricesRules(
      req.user._id,
      accountId,
      { asOfDate, companies: mergedCompanies },
      requestedDate
    );

    res.json({
      success: true,
      data: { ...reviewed, modelUsed, attemptsUsed, cached: anyCached, requestId }
    });
  } catch (err) {
    next(err);
  } finally {
    cleanup();
  }
};

export const saveStockPricesBulkHandler = async (req, res, next) => {
  try {
    const data = await saveBulkStockPrices(req.user._id, req.body || {});
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};
