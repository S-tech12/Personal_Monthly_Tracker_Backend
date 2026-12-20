import mongoose from 'mongoose';

const stockPriceHistorySchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    company: {
      type: String,
      required: [true, 'Company name is required'],
      trim: true
    },
    normalizedCompany: {
      type: String,
      required: true,
      lowercase: true,
      trim: true
    },
    date: {
      type: String,
      required: [true, 'Date (YYYY-MM-DD) is required'],
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format']
    },
    price: {
      type: Number,
      required: [true, 'Price is required'],
      min: [0, 'Price cannot be negative']
    }
  },
  { timestamps: true }
);

stockPriceHistorySchema.pre('validate', function () {
  if (typeof this.company === 'string') {
    this.company = this.company.trim();
    this.normalizedCompany = this.company.toLowerCase();
  }
});

stockPriceHistorySchema.index({ user: 1, normalizedCompany: 1, date: 1 }, { unique: true });

const StockPriceHistory =
  mongoose.models.StockPriceHistory || mongoose.model('StockPriceHistory', stockPriceHistorySchema);
export default StockPriceHistory;
