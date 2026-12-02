import mongoose from 'mongoose';

const upcomingIpoSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    companyName: {
      type: String,
      required: [true, 'Company name is required'],
      trim: true
    },
    priceBand: {
      type: String,
      required: [true, 'Price band is required'],
      trim: true
    },
    shares: {
      type: Number,
      required: [true, 'Number of shares is required'],
      min: [1, 'Shares must be at least 1']
    },
    openingDate: {
      type: String,
      required: [true, 'Opening date is required'],
      trim: true
    },
    closingDate: {
      type: String,
      required: [true, 'Closing date is required'],
      trim: true
    },
    resultDate: {
      type: String,
      required: [true, 'Result / Allotment date is required'],
      trim: true
    },
    listingDate: {
      type: String,
      required: [true, 'Listing date is required'],
      trim: true
    },
    status: {
      type: String,
      enum: ['upcoming', 'open', 'closed', 'allotted', 'listed'],
      default: 'upcoming'
    }
  },
  {
    timestamps: true
  }
);

upcomingIpoSchema.index({ userId: 1, openingDate: 1 });

const UpcomingIpo = mongoose.models.UpcomingIpo || mongoose.model('UpcomingIpo', upcomingIpoSchema);
export default UpcomingIpo;

