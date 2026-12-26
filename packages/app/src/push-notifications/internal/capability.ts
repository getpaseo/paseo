export function resolveSupportsPushNotifications(platformOs: string, isFdroid: boolean): boolean {
  return (platformOs === "ios" || platformOs === "android") && !isFdroid;
}
