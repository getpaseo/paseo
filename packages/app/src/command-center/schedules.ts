export function scheduleKeywords(language: string) {
  return [
    "schedules",
    "scheduled",
    "automation",
    "recurring",
    ...(language === "ko" ? ["일정"] : []),
  ];
}
