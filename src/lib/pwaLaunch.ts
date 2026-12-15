const INVITE_LAUNCH_TOKEN_KEY = 'mahfooz-homes.invite-launch-token';

/** True when the app is running as an installed home-screen app. */
export function isStandaloneLaunch(): boolean {
  const displayStandalone = window.matchMedia('(display-mode: standalone)').matches;
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return displayStandalone || iosStandalone;
}

export function saveInviteLaunchToken(token: string): void {
  try {
    localStorage.setItem(INVITE_LAUNCH_TOKEN_KEY, token);
  } catch {
    // Storage can be unavailable; the app still opens the link normally.
  }
}

export function loadInviteLaunchToken(): string | null {
  try {
    return localStorage.getItem(INVITE_LAUNCH_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}
