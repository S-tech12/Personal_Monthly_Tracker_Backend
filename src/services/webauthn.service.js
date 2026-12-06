import mongoose from 'mongoose';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from '@simplewebauthn/server';
import User from '../models/User.model.js';
import WebAuthnCredential from '../models/WebAuthnCredential.model.js';
import WebAuthnChallenge from '../models/WebAuthnChallenge.model.js';
import { issueSessionForUser } from './auth.service.js';

const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

export const getRpConfig = () => {
  const isProd = process.env.NODE_ENV === 'production';
  const rpID = isProd
    ? process.env.WEBAUTHN_RP_ID_PROD || process.env.WEBAUTHN_RP_ID || 'localhost'
    : process.env.WEBAUTHN_RP_ID_DEV || process.env.WEBAUTHN_RP_ID || 'localhost';

  const rpName = process.env.WEBAUTHN_RP_NAME || 'Spendly';

  const rawOrigins = isProd
    ? process.env.WEBAUTHN_ORIGIN_PROD || process.env.CLIENT_URL || 'https://localhost:5173'
    : process.env.WEBAUTHN_ORIGIN_DEV || process.env.CLIENT_URL || 'http://localhost:5173';

  const origins = rawOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  return {
    rpID,
    rpName,
    expectedOrigin: origins.length === 1 ? origins[0] : origins
  };
};

const extractClientChallenge = (response) => {
  const clientDataJSON = response?.response?.clientDataJSON;
  if (!clientDataJSON || typeof clientDataJSON !== 'string') {
    throw createHttpError(400, 'Invalid WebAuthn response payload');
  }
  const decoded = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
  if (!decoded?.challenge) {
    throw createHttpError(400, 'Missing challenge in WebAuthn clientDataJSON');
  }
  return decoded.challenge;
};

export const createRegistrationOptions = async (user) => {
  const { rpID, rpName } = getRpConfig();
  const existingCreds = await WebAuthnCredential.find({ user: user._id }).lean();

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.email,
    userDisplayName: user.name || user.email,
    userID: new TextEncoder().encode(String(user._id)),
    attestationType: 'none',
    excludeCredentials: existingCreds.map((c) => ({
      id: c.credentialId,
      transports: c.transports
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required'
    }
  });

  await WebAuthnChallenge.create({
    challenge: options.challenge,
    type: 'registration',
    userId: user._id,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS)
  });

  return options;
};

export const verifyAndSaveRegistration = async (userId, response, deviceName) => {
  const { rpID, expectedOrigin } = getRpConfig();
  const clientChallenge = extractClientChallenge(response);

  const challengeDoc = await WebAuthnChallenge.findOneAndUpdate(
    {
      challenge: clientChallenge,
      type: 'registration',
      userId,
      used: false,
      expiresAt: { $gt: new Date() }
    },
    { $set: { used: true } },
    { new: true }
  );

  if (!challengeDoc) {
    throw createHttpError(400, 'Registration challenge is invalid, expired, or already used');
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challengeDoc.challenge,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: true
    });
  } catch (err) {
    throw createHttpError(400, err.message || 'Failed to verify WebAuthn registration');
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw createHttpError(400, 'WebAuthn registration verification failed');
  }

  const { credential } = verification.registrationInfo;
  const cleanName =
    typeof deviceName === 'string' && deviceName.trim()
      ? deviceName.trim().slice(0, 100)
      : 'My Device';

  const saved = await WebAuthnCredential.create({
    user: userId,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64'),
    counter: credential.counter || 0,
    transports: credential.transports || response?.response?.transports || [],
    deviceName: cleanName,
    lastUsedAt: new Date()
  });

  return {
    id: String(saved._id),
    deviceName: saved.deviceName,
    createdAt: saved.createdAt,
    lastUsedAt: saved.lastUsedAt
  };
};

export const createAuthenticationOptions = async (email = null) => {
  const { rpID } = getRpConfig();
  let user = null;
  let allowCredentials = [];

  if (email && typeof email === 'string' && email.trim()) {
    user = await User.findOne({ email: email.trim().toLowerCase() }).lean();
    if (user) {
      const creds = await WebAuthnCredential.find({ user: user._id }).lean();
      allowCredentials = creds.map((c) => ({
        id: c.credentialId,
        transports: c.transports
      }));
    }
  }

  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials,
    userVerification: 'required'
  });

  await WebAuthnChallenge.create({
    challenge: options.challenge,
    type: 'authentication',
    userId: user ? user._id : null,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS)
  });

  return options;
};

export const verifyAuthenticationAndIssueSession = async (response) => {
  const { rpID, expectedOrigin } = getRpConfig();
  const clientChallenge = extractClientChallenge(response);

  const challengeDoc = await WebAuthnChallenge.findOneAndUpdate(
    {
      challenge: clientChallenge,
      type: 'authentication',
      used: false,
      expiresAt: { $gt: new Date() }
    },
    { $set: { used: true } },
    { new: true }
  );

  if (!challengeDoc) {
    throw createHttpError(400, 'Authentication challenge is invalid, expired, or already used');
  }

  const cred = await WebAuthnCredential.findOne({ credentialId: response?.id });
  if (!cred) {
    throw createHttpError(401, 'Passkey not recognized or has been removed');
  }

  if (challengeDoc.userId && String(cred.user) !== String(challengeDoc.userId)) {
    throw createHttpError(401, 'Passkey does not match the requested account');
  }

  const user = await User.findById(cred.user);
  if (!user || !user.isVerified) {
    throw createHttpError(401, 'User account is unavailable or unverified');
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challengeDoc.challenge,
      expectedOrigin,
      expectedRPID: rpID,
      credential: {
        id: cred.credentialId,
        publicKey: Uint8Array.from(Buffer.from(cred.publicKey, 'base64')),
        counter: cred.counter,
        transports: cred.transports
      },
      requireUserVerification: true
    });
  } catch (err) {
    throw createHttpError(401, err.message || 'Fingerprint verification failed');
  }

  if (!verification.verified) {
    throw createHttpError(401, 'Fingerprint verification failed');
  }

  const { newCounter } = verification.authenticationInfo;
  if (cred.counter > 0 && newCounter <= cred.counter) {
    throw createHttpError(401, 'Credential replay or clone detected');
  }

  cred.counter = newCounter;
  cred.lastUsedAt = new Date();
  await cred.save();

  return await issueSessionForUser(user);
};

export const listUserDevices = async (userId) => {
  const creds = await WebAuthnCredential.find({ user: userId })
    .sort({ createdAt: -1 })
    .lean();

  return creds.map((c) => ({
    id: String(c._id),
    deviceName: c.deviceName,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt
  }));
};

export const removeUserDevice = async (userId, deviceId) => {
  if (!mongoose.Types.ObjectId.isValid(deviceId)) {
    throw createHttpError(400, 'Invalid device ID');
  }

  const user = await User.findById(userId).lean();
  if (!user) {
    throw createHttpError(404, 'User not found');
  }

  const count = await WebAuthnCredential.countDocuments({ user: userId });
  const hasPassword = Boolean(user.password);
  if (!hasPassword && count <= 1) {
    throw createHttpError(400, 'Cannot remove your last login method when no password is set');
  }

  const deleted = await WebAuthnCredential.findOneAndDelete({ _id: deviceId, user: userId });
  if (!deleted) {
    throw createHttpError(404, 'Device not found');
  }

  return { removed: true, remainingCount: Math.max(0, count - 1) };
};
