import mongoose from 'mongoose';

const aiExtractionCacheSchema = new mongoose.Schema({
  hash: { type: String, required: true },
  type: { type: String, enum: ['upcoming-ipo', 'daily-returns', 'stock-prices'], required: true },
  result: { type: mongoose.Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, expires: 86400 } // 24 hours TTL
});

aiExtractionCacheSchema.index({ hash: 1, type: 1 }, { unique: true });

const AiExtractionCache =
  mongoose.models.AiExtractionCache || mongoose.model('AiExtractionCache', aiExtractionCacheSchema);
export default AiExtractionCache;
