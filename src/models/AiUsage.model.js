import mongoose from 'mongoose';

const aiUsageSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    date: {
      type: String,
      required: true // YYYY-MM-DD in IST
    },
    count: {
      type: Number,
      default: 0,
      min: 0
    },
    byModel: {
      type: Map,
      of: Number,
      default: () => new Map()
    },
    lastError: {
      message: { type: String, default: '' },
      model: { type: String, default: '' },
      quotaName: { type: String, default: '' },
      retryAfter: { type: String, default: '' },
      at: { type: Date, default: null }
    }
  },
  { timestamps: true }
);

aiUsageSchema.index({ userId: 1, date: 1 }, { unique: true });

const AiUsage = mongoose.models.AiUsage || mongoose.model('AiUsage', aiUsageSchema);
export default AiUsage;
