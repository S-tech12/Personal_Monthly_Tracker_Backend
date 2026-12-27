import mongoose from 'mongoose';

const stockHoldingSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: [true, 'Account ID is required'],
      index: true
    },
    stockName: {
      type: String,
      required: [true, 'Stock name is required'],
      trim: true
    },
    symbol: {
      type: String,
      default: '',
      uppercase: true,
      trim: true
    },
    exchange: {
      type: String,
      enum: ['NSE', 'BSE', ''],
      default: '',
      uppercase: true,
      trim: true
    },
    quantity: {
      type: Number,
      required: [true, 'Quantity is required'],
      min: [0, 'Quantity cannot be negative'],
      default: 1
    },
    buyPrice: {
      type: Number,
      required: [true, 'Buy price is required'],
      min: [0, 'Buy price cannot be negative']
    },
    currentPrice: {
      type: Number,
      required: [true, 'Current or sell price is required'],
      min: [0, 'Current price cannot be negative'],
      default: 0
    },
    investedAmount: {
      type: Number,
      required: true,
      min: 0
    },
    currentValue: {
      type: Number,
      required: true,
      min: 0
    },
    status: {
      type: String,
      enum: ['holding', 'sold'],
      default: 'holding'
    },
    isWithdrawn: {
      type: Boolean,
      default: false
    },
    sellPrice: {
      type: Number,
      default: null
    },
    withdrawnDate: {
      type: Date,
      default: null
    },
    purchaseDate: {
      type: Date,
      default: Date.now
    },
    ipoApplicationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoApplication',
      default: null,
      index: true
    },
    ipoName: {
      type: String,
      default: '',
      trim: true
    },
    notes: {
      type: String,
      default: '',
      trim: true
    }
  },
  {
    timestamps: true
  }
);

stockHoldingSchema.index({ userId: 1, accountId: 1, createdAt: -1 });
stockHoldingSchema.index({ userId: 1, accountId: 1, stockName: 1, purchaseDate: 1 });

const StockHolding =
  mongoose.models.StockHolding || mongoose.model('StockHolding', stockHoldingSchema);
export default StockHolding;

