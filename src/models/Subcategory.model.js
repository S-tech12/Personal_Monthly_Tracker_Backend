import mongoose from 'mongoose';

const subcategorySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category',
      required: [true, 'Parent category ID is required'],
      index: true
    },
    name: {
      type: String,
      required: [true, 'Subcategory name is required'],
      trim: true,
      minlength: [1, 'Subcategory name must be at least 1 character'],
      maxlength: [40, 'Subcategory name cannot exceed 40 characters']
    },
    normalizedName: {
      type: String,
      required: true,
      lowercase: true,
      trim: true
    },
    icon: {
      type: String,
      default: '',
      trim: true
    },
    color: {
      type: String,
      default: '',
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

subcategorySchema.pre('validate', function () {
  if (typeof this.name === 'string') {
    this.name = this.name.trim();
    this.normalizedName = this.name.toLowerCase();
  }
});

subcategorySchema.index({ userId: 1, categoryId: 1, normalizedName: 1 }, { unique: true });

const Subcategory = mongoose.models.Subcategory || mongoose.model('Subcategory', subcategorySchema);
export default Subcategory;
