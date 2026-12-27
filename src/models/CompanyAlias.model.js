import mongoose from 'mongoose';

const companyAliasSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    aliasNormalized: {
      type: String,
      required: true,
      lowercase: true,
      trim: true
    },
    targetCompany: {
      type: String,
      required: true,
      trim: true
    }
  },
  { timestamps: true }
);

companyAliasSchema.index({ userId: 1, aliasNormalized: 1 }, { unique: true });

const CompanyAlias =
  mongoose.models.CompanyAlias || mongoose.model('CompanyAlias', companyAliasSchema);
export default CompanyAlias;
