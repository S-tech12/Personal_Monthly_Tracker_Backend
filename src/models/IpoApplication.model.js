import mongoose from 'mongoose';

const ipoApplicationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    ipoName: {
      type: String,
      required: [true, 'IPO name is required'],
      trim: true
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: [true, 'Account ID is required'],
      index: true
    },
    amountBlocked: {
      type: Number,
      required: [true, 'Amount blocked is required'],
      min: [0, 'Amount cannot be negative']
    },
    lots: {
      type: Number,
      required: [true, 'Lots count is required'],
      min: [1, 'Lots must be at least 1'],
      default: 1
    },
    appliedLots: {
      type: Number,
      min: [1, 'Applied lots must be at least 1'],
      default: 1
    },
    sharesPerLot: {
      type: Number,
      min: [1, 'Shares per lot must be at least 1'],
      default: 1
    },
    pricePerShare: {
      type: Number,
      min: [0, 'Price per share cannot be negative'],
      default: 0
    },
    appliedAmount: {
      type: Number,
      min: [0, 'Applied amount cannot be negative'],
      default: 0
    },
    allottedLots: {
      type: Number,
      min: [0, 'Allotted lots cannot be negative'],
      default: null
    },
    allottedAmount: {
      type: Number,
      min: [0, 'Allotted amount cannot be negative'],
      default: 0
    },
    releasedAmount: {
      type: Number,
      min: [0, 'Released amount cannot be negative'],
      default: 0
    },
    holdingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StockHolding',
      default: null
    },
    resultUpdatedAt: {
      type: Date,
      default: null
    },
    appliedDate: {
      type: String,
      required: [true, 'Applied date is required'],
      trim: true
    },
    resultDate: {
      type: String,
      trim: true
    },
    allotmentDate: {
      type: String,
      required: [true, 'Allotment / Result date is required'],
      trim: true
    },
    refundDate: {
      type: String,
      required: [true, 'Refund date is required'],
      trim: true
    },
    status: {
      type: String,
      enum: ['applied', 'allotted', 'partly_allotted', 'not_allotted', 'listed', 'sold'],
      default: 'applied'
    },
    listingDate: {
      type: String,
      trim: true
    },
    notes: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: true
  }
);

// Populate resultDate from allotmentDate if not set
ipoApplicationSchema.pre('save', function () {
  if (!this.resultDate && this.allotmentDate) {
    this.resultDate = this.allotmentDate;
  }
});

ipoApplicationSchema.index({ userId: 1, status: 1, allotmentDate: 1 });

const IpoApplication = mongoose.models.IpoApplication || mongoose.model('IpoApplication', ipoApplicationSchema);
export default IpoApplication;

