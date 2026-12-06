import mongoose from 'mongoose';

const webAuthnCredentialSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    credentialId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    publicKey: {
      type: String,
      required: true
    },
    counter: {
      type: Number,
      required: true,
      default: 0
    },
    transports: {
      type: [String],
      default: []
    },
    deviceName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100
    },
    lastUsedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
);

const WebAuthnCredential =
  mongoose.models.WebAuthnCredential ||
  mongoose.model('WebAuthnCredential', webAuthnCredentialSchema);
export default WebAuthnCredential;
