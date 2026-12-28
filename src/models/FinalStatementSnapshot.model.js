import mongoose from 'mongoose';

const snapshotRowSchema = new mongoose.Schema(
  {
    accountId: { type: String, required: true },
    accountName: { type: String, required: true, trim: true },
    brokerName: { type: String, default: '', trim: true },
    isCashAccount: { type: Boolean, default: false },
    amountInBank: { type: Number, required: true, default: 0 },
    pendingProceeds: { type: Number, default: 0 },
    investedInStock: { type: Number, required: true, default: 0 },
    profitLoss: { type: Number, required: true, default: 0 },
    finalAmount: { type: Number, required: true, default: 0 },
    hasMissingCurrentPrice: { type: Boolean, default: false }
  },
  { _id: false }
);

const snapshotTotalsSchema = new mongoose.Schema(
  {
    amountInBank: { type: Number, required: true, default: 0 },
    pendingProceeds: { type: Number, default: 0 },
    investedInStock: { type: Number, required: true, default: 0 },
    profitLoss: { type: Number, required: true, default: 0 },
    finalAmount: { type: Number, required: true, default: 0 }
  },
  { _id: false }
);

const finalStatementSnapshotSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    date: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format']
    },
    includeCash: {
      type: Boolean,
      default: true
    },
    rows: {
      type: [snapshotRowSchema],
      default: []
    },
    totals: {
      type: snapshotTotalsSchema,
      required: true
    },
    savedAt: {
      type: Date,
      default: Date.now
    }
  },
  { timestamps: true }
);

finalStatementSnapshotSchema.index({ userId: 1, date: 1 }, { unique: true });

const FinalStatementSnapshot =
  mongoose.models.FinalStatementSnapshot ||
  mongoose.model('FinalStatementSnapshot', finalStatementSnapshotSchema);

export default FinalStatementSnapshot;
