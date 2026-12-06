import mongoose from 'mongoose';

const webAuthnChallengeSchema = new mongoose.Schema(
  {
    challenge: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    type: {
      type: String,
      enum: ['registration', 'authentication'],
      required: true
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    used: {
      type: Boolean,
      default: false
    },
    expiresAt: {
      type: Date,
      required: true
    }
  },
  {
    timestamps: true
  }
);

// Automatically clean up expired challenges
webAuthnChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const WebAuthnChallenge =
  mongoose.models.WebAuthnChallenge ||
  mongoose.model('WebAuthnChallenge', webAuthnChallengeSchema);
export default WebAuthnChallenge;
