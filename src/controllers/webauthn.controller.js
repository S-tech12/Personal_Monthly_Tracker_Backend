import * as webauthnService from '../services/webauthn.service.js';
import * as authService from '../services/auth.service.js';
import { apiResponse } from '../utils/apiResponse.js';

export const getRegisterOptions = async (req, res, next) => {
  try {
    const { currentPassword } = req.body || {};
    const options = await webauthnService.createRegistrationOptions(req.user, currentPassword);
    return apiResponse(res, 200, 'Registration options generated', options);
  } catch (error) {
    next(error);
  }
};

export const verifyRegister = async (req, res, next) => {
  try {
    const { response, deviceName, currentPassword } = req.body || {};
    const device = await webauthnService.verifyAndSaveRegistration(
      req.user._id,
      response,
      deviceName,
      currentPassword
    );
    return apiResponse(res, 201, 'Fingerprint registered for this device', { device });
  } catch (error) {
    next(error);
  }
};

export const getAuthenticateOptions = async (req, res, next) => {
  try {
    const { email } = req.body || {};
    const options = await webauthnService.createAuthenticationOptions(email);
    return apiResponse(res, 200, 'Authentication options generated', options);
  } catch (error) {
    next(error);
  }
};

export const verifyAuthenticate = async (req, res, next) => {
  try {
    const { response } = req.body || {};
    const { token, refreshToken, user } =
      await webauthnService.verifyAuthenticationAndIssueSession(response);

    const isProd = process.env.NODE_ENV === 'production';

    res.cookie('token', token, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      maxAge: authService.ACCESS_TOKEN_MAX_AGE_MS
    });

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      maxAge: authService.REFRESH_TOKEN_MAX_AGE_MS,
      path: '/api/auth'
    });

    return apiResponse(res, 200, 'Fingerprint login successful', { user });
  } catch (error) {
    next(error);
  }
};

export const listDevices = async (req, res, next) => {
  try {
    const devices = await webauthnService.listUserDevices(req.user._id);
    return apiResponse(res, 200, 'Registered devices retrieved', { devices });
  } catch (error) {
    next(error);
  }
};

export const removeDevice = async (req, res, next) => {
  try {
    const { currentPassword } = req.body || {};
    const result = await webauthnService.removeUserDevice(
      req.user._id,
      req.params.id,
      currentPassword
    );
    return apiResponse(res, 200, 'Device removed successfully', result);
  } catch (error) {
    next(error);
  }
};
