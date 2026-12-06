import express from 'express';
import * as authController from '../controllers/auth.controller.js';
import * as webauthnController from '../controllers/webauthn.controller.js';
import { protect } from '../middlewares/auth.middleware.js';
import {
  webAuthnAuthRateLimiter,
  webAuthnGeneralRateLimiter
} from '../middlewares/rateLimiter.middleware.js';

const router = express.Router();

router.post('/signup', authController.signup);
router.post('/verify-signup-otp', authController.verifySignupOtp);
router.post('/login', authController.login);
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);
router.get('/me', protect, authController.getCurrentUser);
router.post('/forgot-password', authController.forgotPassword);
router.post('/reset-password', authController.resetPassword);
router.patch('/update-password', protect, authController.updatePassword);
router.delete('/delete-account', protect, authController.deleteAccount);

// WebAuthn / Fingerprint Passkey Routes
router.post('/webauthn/register/options', webAuthnGeneralRateLimiter, protect, webauthnController.getRegisterOptions);
router.post('/webauthn/register/verify', webAuthnGeneralRateLimiter, protect, webauthnController.verifyRegister);
router.post('/webauthn/authenticate/options', webAuthnAuthRateLimiter, webauthnController.getAuthenticateOptions);
router.post('/webauthn/authenticate/verify', webAuthnAuthRateLimiter, webauthnController.verifyAuthenticate);
router.get('/webauthn/devices', webAuthnGeneralRateLimiter, protect, webauthnController.listDevices);
router.delete('/webauthn/devices/:id', webAuthnGeneralRateLimiter, protect, webauthnController.removeDevice);

export default router;
