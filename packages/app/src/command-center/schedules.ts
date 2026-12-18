export function scheduleKeywords(language: string) {
  const keywords = ["schedules", "scheduled", "automation", "recurring"];
  if (language === "ko") {
    keywords.push("일정");
  }
  return keywords;
}
