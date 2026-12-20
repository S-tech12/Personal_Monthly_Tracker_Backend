import mongoose from 'mongoose';

const chargesBreakdownSchema = new mongoose.Schema(
  {
    brokerage: { type: Number, default: 0, min: 0 },
    stt: { type: Number, default: 0, min: 0 },
    dpCharges: { type: Number, default: 0, min: 0 },
    exchangeCharges: { type: Number, default: 0, min: 0 },
    tax: { type: Number, default: 0, min: 0 }
  },
  { _id: false }
);

const saleAllocationSchema = new mongoose.Schema(
  {
    holdingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StockHolding',
      required: true
    },
    quantity: { type: Number, required: true, min: 1 },
    buyPrice: { type: Number, required: true, min: 0 },
    costAmount: { type: Number, required: true, min: 0 },
    purchaseDate: { type: String, default: '' }
  },
  { _id: false }
);

const saleWithdrawalSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0.01 },
    date: { type: String, required: true },
    notes: { type: String, default: '', trim: true },
    withdrawnAt: { type: Date, default: Date.now },
    idempotencyKey: { type: String, default: null }
  },
  { _id: true }
);

const saleAuditLogSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['created', 'edited', 'withdrawn', 'withdrawal_reversed', 'deleted', 'migrated'],
      required: true
    },
    byUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, default: Date.now },
    note: { type: String, default: '' },
    oldValues: { type: mongoose.Schema.Types.Mixed, default: null },
    newValues: { type: mongoose.Schema.Types.Mixed, default: null }
  },
  { _id: true }
);

const stockSaleSchema = new mongoose.Schema(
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
    companyName: {
      type: String,
      required: true,
      trim: true
    },
    normalizedCompany: {
      type: String,
      required: true,
      lowercase: true,
      trim: true
    },
    sharesSold: {
      type: Number,
      required: true,
      min: 1
    },
    sellPrice: {
      type: Number,
      required: true,
      min: 0.0001
    },
    grossAmount: {
      type: Number,
      required: true,
      min: 0
    },
    chargesBreakdown: {
      type: chargesBreakdownSchema,
      default: () => ({ brokerage: 0, stt: 0, dpCharges: 0, exchangeCharges: 0, tax: 0 })
    },
    totalCharges: {
      type: Number,
      required: true,
      min: 0,
      default: 0
    },
    netReceivable: {
      type: Number,
      required: true,
      min: 0
    },
    costOfShares: {
      type: Number,
      required: true,
      min: 0
    },
    realisedPL: {
      type: Number,
      required: true
    },
    realisedPLPct: {
      type: Number,
      default: 0
    },
    saleDate: {
      type: String,
      required: true
    },
    holdingDays: {
      type: Number,
      default: 0,
      min: 0
    },
    termType: {
      type: String,
      enum: ['Long term', 'Short term'],
      default: 'Short term'
    },
    allocationMethod: {
      type: String,
      enum: ['fifo', 'specific'],
      default: 'fifo'
    },
    allocations: {
      type: [saleAllocationSchema],
      default: []
    },
    withdrawnAmount: {
      type: Number,
      default: 0,
      min: 0
    },
    pendingAmount: {
      type: Number,
      required: true,
      min: 0
    },
    status: {
      type: String,
      enum: ['pending', 'partly_withdrawn', 'withdrawn'],
      default: 'pending',
      index: true
    },
    withdrawals: {
      type: [saleWithdrawalSchema],
      default: []
    },
    notes: {
      type: String,
      default: '',
      trim: true
    },
    warnings: {
      type: [String],
      default: []
    },
    isLegacyMigrated: {
      type: Boolean,
      default: false
    },
    auditLog: {
      type: [saleAuditLogSchema],
      default: []
    }
  },
  { timestamps: true }
);

stockSaleSchema.pre('validate', function () {
  if (this.companyName) {
    this.normalizedCompany = this.companyName.trim().toLowerCase();
  }
});

stockSaleSchema.index({ userId: 1, saleDate: -1 });
stockSaleSchema.index({ userId: 1, accountId: 1, status: 1 });
stockSaleSchema.index({ userId: 1, normalizedCompany: 1, saleDate: -1 });

const StockSale =
  mongoose.models.StockSale || mongoose.model('StockSale', stockSaleSchema);
export default StockSale;
