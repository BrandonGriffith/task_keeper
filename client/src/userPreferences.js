const userEmailVisibilityKey = 'task_keeper_user_email_visible';

export function readUserEmailVisibility(getStorage = () => window.localStorage) {
  try {
    return getStorage().getItem(userEmailVisibilityKey) !== 'false';
  } catch (error) {
    console.error('Could not read saved email visibility preference.', error);
    return true;
  }
}

export function saveUserEmailVisibility(visible, getStorage = () => window.localStorage) {
  try {
    getStorage().setItem(userEmailVisibilityKey, String(visible));
  } catch (error) {
    console.error('Could not save email visibility preference.', error);
  }
}
