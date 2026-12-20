import mongoose from 'mongoose';

const categorySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    name: {
      type: String,
      required: [true, 'Category name is required'],
      trim: true,
      minlength: [1, 'Category name must be at least 1 character'],
      maxlength: [40, 'Category name cannot exceed 40 characters']
    },
    normalizedName: {
      type: String,
      required: true,
      lowercase: true,
      trim: true
    },
    icon: {
      type: String,
      default: 'category',
      trim: true
    },
    color: {
      type: String,
      default: '#64748b',
      trim: true
    },
    sortOrder: {
      type: Number,
      default: 0
    },
    isArchived: {
      type: Boolean,
      default: false,
      index: true
    }
  },
  { timestamps: true }
);

categorySchema.pre('validate', function () {
  if (typeof this.name === 'string') {
    this.name = this.name.trim();
    this.normalizedName = this.name.toLowerCase();
  }
});

categorySchema.index({ userId: 1, normalizedName: 1 }, { unique: true });

const Category = mongoose.models.Category || mongoose.model('Category', categorySchema);
export default Category;
