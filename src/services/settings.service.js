import User from '../models/User.model.js';
import { createNotification } from './notification.service.js';

export const updateSettings = async (userId, settingsData) => {

  const {
    defaultCurrency,
    reportFrequency,
    notificationPreferences,
    requireFingerprintForSensitiveActions
  } = settingsData;

  const user = await User.findById(userId);
  if (!user) {
    throw new Error('User not found');
  }

  const currencyChanged = defaultCurrency !== undefined && user.defaultCurrency !== defaultCurrency;

  if (defaultCurrency !== undefined) user.defaultCurrency = defaultCurrency;
  if (reportFrequency !== undefined) user.reportFrequency = reportFrequency;
  if (notificationPreferences !== undefined) user.notificationPreferences = notificationPreferences;
  if (requireFingerprintForSensitiveActions !== undefined) {
    user.requireFingerprintForSensitiveActions = Boolean(requireFingerprintForSensitiveActions);
  }

  await user.save();

  if (currencyChanged) {
    await createNotification(
      userId,
      'currency-changed',
      `Default currency updated to ${defaultCurrency}. From now on, expenses will be recorded in ${defaultCurrency} unless you mention a different currency explicitly.`
    );
  }

  // Convert to object and delete password
  const userObj = user.toObject();
  delete userObj.password;

  return userObj;
};
