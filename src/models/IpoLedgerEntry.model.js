import mongoose from 'mongoose';

const ipoLedgerEntrySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: true,
      index: true
    },
    applicationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoApplication',
      required: false,
      index: true
    },
    saleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StockSale',
      required: false,
      index: true
    },
    ipoName: {
      type: String,
      required: true,
      trim: true
    },
    type: {
      type: String,
      enum: [
        'IPO allotment',
        'IPO block released',
        'IPO balance correction',
        'Shares sold',
        'Sale proceeds withdrawn',
        'Sale withdrawal reversed'
      ],
      required: true
    },
    amount: {
      type: Number,
      required: true,
      min: 0
    },
    lots: {
      type: Number,
      default: 0,
      min: 0
    },
    note: {
      type: String,
      default: '',
      trim: true
    },
    entryDate: {
      type: Date,
      default: Date.now
    }
  },
  {
    timestamps: true
  }
);

ipoLedgerEntrySchema.index({ userId: 1, applicationId: 1 });

const IpoLedgerEntry =
  mongoose.models.IpoLedgerEntry || mongoose.model('IpoLedgerEntry', ipoLedgerEntrySchema);
export default IpoLedgerEntry;
