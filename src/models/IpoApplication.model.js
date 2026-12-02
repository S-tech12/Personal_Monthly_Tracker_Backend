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
      enum: ['applied', 'allotted', 'not_allotted', 'listed', 'sold'],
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

