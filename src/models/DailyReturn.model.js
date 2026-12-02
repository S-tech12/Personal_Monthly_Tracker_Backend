import mongoose from 'mongoose';

const dailyReturnSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: [true, 'Account ID is required']
    },
    date: {
      type: String,
      required: [true, 'Date (YYYY-MM-DD) is required'],
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format']
    },
    totalInvested: {
      type: Number,
      required: [true, 'Total Invested is required'],
      min: [0, 'Total Invested cannot be negative']
    },
    totalReturns: {
      type: Number,
      required: [true, 'Total Returns is required']
    },
    oneDayReturns: {
      type: Number,
      required: [true, '1D Returns is required']
    }
  },
  {
    timestamps: true
  }
);

// Enforce one entry per user, account, and date at the database level
dailyReturnSchema.index({ user: 1, account: 1, date: 1 }, { unique: true });

const DailyReturn =
  mongoose.models.DailyReturn || mongoose.model('DailyReturn', dailyReturnSchema);
export default DailyReturn;

