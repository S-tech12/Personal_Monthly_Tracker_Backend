import crypto from 'crypto';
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
const MAX_DEVICES_PER_USER = 5;
const DISALLOWED_TRANSPORTS = new Set(['usb', 'nfc', 'ble', 'smart-card']);

const createHttpError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

export const getRpConfig = () => {
  const isProd = process.env.NODE_ENV === 'production';
  const rpID = isProd
    ? process.env.WEBAUTHN_RP_ID || process.env.WEBAUTHN_RP_ID_PROD || 'localhost'
    : process.env.WEBAUTHN_RP_ID || process.env.WEBAUTHN_RP_ID_DEV || 'localhost';

  const rpName = process.env.WEBAUTHN_RP_NAME || 'Spendly';

  const rawOrigins = isProd
    ? process.env.WEBAUTHN_ORIGIN ||
      process.env.WEBAUTHN_ORIGIN_PROD ||
      process.env.CLIENT_URL ||
      'https://localhost:5173'
    : process.env.WEBAUTHN_ORIGIN ||
      process.env.WEBAUTHN_ORIGIN_DEV ||
      process.env.CLIENT_URL ||
      'http://localhost:5173';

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

export const logWebAuthnConfig = () => {
  const { rpID, rpName, expectedOrigin } = getRpConfig();
  console.log(
    `[WebAuthn] Config loaded: rpName="${rpName}", rpID="${rpID}", origin=${JSON.stringify(expectedOrigin)}`
  );
};

const verifyUserCurrentPassword = async (userId, currentPassword) => {
  if (!currentPassword || typeof currentPassword !== 'string') {
    throw createHttpError(400, 'Current password is required.');
  }
  const user = await User.findById(userId);
  if (!user) {
    throw createHttpError(404, 'User not found');
  }
  const isMatch = await user.comparePassword(currentPassword);
  if (!isMatch) {
    throw createHttpError(401, 'Incorrect current password.');
  }
  return user;
};

const ensureWebAuthnUserHandle = async (user) => {
  let handle = user.webauthnUserId;
  if (!handle) {
    handle = crypto.randomBytes(32).toString('base64url');
    await User.updateOne({ _id: user._id }, { $set: { webauthnUserId: handle } });
    user.webauthnUserId = handle;
  }
  return Uint8Array.from(Buffer.from(handle, 'base64url'));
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

export const createRegistrationOptions = async (user, currentPassword) => {
  const verifiedUser = await verifyUserCurrentPassword(user._id, currentPassword);
  const { rpID, rpName } = getRpConfig();
  const existingCreds = await WebAuthnCredential.find({ user: verifiedUser._id }).lean();

  if (existingCreds.length >= MAX_DEVICES_PER_USER) {
    throw createHttpError(
      400,
      `Maximum of ${MAX_DEVICES_PER_USER} fingerprint devices allowed. Please remove an existing device first.`
    );
  }

  const userID = await ensureWebAuthnUserHandle(verifiedUser);

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: verifiedUser.email,
    userDisplayName: verifiedUser.name || verifiedUser.email,
    userID,
    attestationType: 'none',
    excludeCredentials: existingCreds.map((c) => ({
      id: c.credentialId,
      transports: c.transports
    })),
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required'
    }
  });

  await WebAuthnChallenge.create({
    challenge: options.challenge,
    type: 'registration',
    userId: verifiedUser._id,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS)
  });

  return options;
};

export const verifyAndSaveRegistration = async (userId, response, deviceName, currentPassword) => {
  await verifyUserCurrentPassword(userId, currentPassword);
  const { rpID, expectedOrigin } = getRpConfig();
  const clientChallenge = extractClientChallenge(response);

  const challengeDoc = await WebAuthnChallenge.findOneAndDelete({
    challenge: clientChallenge,
    type: 'registration',
    userId,
    expiresAt: { $gt: new Date() }
  });

  if (!challengeDoc) {
    throw createHttpError(400, 'Registration challenge is invalid, expired, or already used');
  }

  const currentCount = await WebAuthnCredential.countDocuments({ user: userId });
  if (currentCount >= MAX_DEVICES_PER_USER) {
    throw createHttpError(
      400,
      `Maximum of ${MAX_DEVICES_PER_USER} fingerprint devices allowed. Please remove an existing device first.`
    );
  }

  if (response?.authenticatorAttachment && response.authenticatorAttachment !== 'platform') {
    throw createHttpError(
      400,
      'Only built-in device fingerprint (platform authenticator) is allowed. Security keys and cross-device passkeys are not permitted.'
    );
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
  const rawTransports = Array.isArray(response?.response?.transports) && response.response.transports.length > 0
    ? response.response.transports
    : Array.isArray(credential.transports)
      ? credential.transports
      : [];

  const hasDisallowedTransport = rawTransports.some((t) => DISALLOWED_TRANSPORTS.has(t));
  if (hasDisallowedTransport || (rawTransports.length > 0 && !rawTransports.includes('internal'))) {
    throw createHttpError(
      400,
      'Only built-in device fingerprint (internal transport) is allowed. Security keys and cross-device passkeys are not permitted.'
    );
  }

  const transports = ['internal'];

  const cleanName =
    typeof deviceName === 'string' && deviceName.trim()
      ? deviceName.trim().slice(0, 100)
      : 'My Device';

  const saved = await WebAuthnCredential.create({
    user: userId,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64'),
    counter: credential.counter || 0,
    transports,
    deviceName: cleanName,
    lastUsedAt: new Date()
  });

  return {
    id: String(saved._id),
    deviceName: saved.deviceName,
    transports: saved.transports,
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
    if (!user) {
      throw createHttpError(404, 'No account found for this email.');
    }
    const creds = await WebAuthnCredential.find({ user: user._id }).lean();
    if (creds.length === 0) {
      throw createHttpError(
        400,
        'No fingerprint passkey is registered for this account. Please sign in with your password and enable fingerprint in Settings.'
      );
    }
    allowCredentials = creds.map((c) => ({
      id: c.credentialId,
      transports: ['internal']
    }));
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

  const challengeDoc = await WebAuthnChallenge.findOneAndDelete({
    challenge: clientChallenge,
    type: 'authentication',
    expiresAt: { $gt: new Date() }
  });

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
    transports: c.transports || ['internal'],
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt
  }));
};

export const removeUserDevice = async (userId, deviceId, currentPassword) => {
  if (!mongoose.Types.ObjectId.isValid(deviceId)) {
    throw createHttpError(400, 'Invalid device ID');
  }

  const user = await verifyUserCurrentPassword(userId, currentPassword);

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
