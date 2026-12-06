import mongoose from 'mongoose';

const withdrawalReturnSchema = new mongoose.Schema(
  {
    withdrawalId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Expense',
      required: [true, 'Withdrawal ID is required'],
      index: true
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    sourceAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: [true, 'Source account ID is required']
    },
    purposeAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'IpoAccount',
      required: [true, 'Purpose account ID is required']
    },
    amount: {
      type: Number,
      required: [true, 'Return amount is required'],
      min: [0.01, 'Return amount must be greater than 0']
    },
    date: {
      type: Date,
      required: [true, 'Return date is required'],
      default: Date.now
    },
    note: {
      type: String,
      default: '',
      trim: true,
      maxlength: [200, 'Note cannot exceed 200 characters']
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
);

withdrawalReturnSchema.index({ withdrawalId: 1, isDeleted: 1, date: -1 });

const WithdrawalReturn =
  mongoose.models.WithdrawalReturn || mongoose.model('WithdrawalReturn', withdrawalReturnSchema);
export default WithdrawalReturn;
