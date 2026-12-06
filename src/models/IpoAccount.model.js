import mongoose from 'mongoose';

const ipoAccountSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    nickname: {
      type: String,
      required: [true, 'Account nickname is required'],
      trim: true
    },
    brokerName: {
      type: String,
      required: [true, 'Broker/Bank name is required'],
      trim: true
    },
    balance: {
      type: Number,
      required: [true, 'Current balance is required'],
      min: [0, 'Balance cannot be negative'],
      default: 0
    },
    openingBalance: {
      type: Number,
      default: null
    },
    blocked: {
      type: Number,
      min: [0, 'Blocked amount cannot be negative'],
      default: 0
    },
    lastVerifiedAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    timestamps: true
  }
);

ipoAccountSchema.index({ userId: 1, createdAt: -1 });

const IpoAccount = mongoose.models.IpoAccount || mongoose.model('IpoAccount', ipoAccountSchema);
export default IpoAccount;

