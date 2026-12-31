/** Strip HTTP(S) userinfo from URLs embedded in command arguments or diagnostics. */
export function redactHttpUrlUserinfo(value: string): string {
  return value.replace(/\b(https?:\/\/)[^/\s?#]*@/gi, "$1");
}
