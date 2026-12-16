import { describe, expect, it } from "vitest";
import { readBrowserLoginRequest } from ".";

const valid = {
  requestId: "request-1",
  browserId: "browser-1",
  host: "httpbin.org:443",
  realm: "Fake Realm",
  url: "https://httpbin.org/basic-auth/user/pass",
};

describe("readBrowserLoginRequest", () => {
  it("accepts a complete request, including an empty realm", () => {
    expect(readBrowserLoginRequest(valid)).toEqual(valid);
    expect(readBrowserLoginRequest({ ...valid, realm: "" })).toEqual({ ...valid, realm: "" });
  });

  it("drops fields it does not know", () => {
    expect(readBrowserLoginRequest({ ...valid, extra: true })).toEqual(valid);
  });

  it("rejects anything missing an id or a text field", () => {
    expect(readBrowserLoginRequest(null)).toBeNull();
    expect(readBrowserLoginRequest("request")).toBeNull();
    expect(readBrowserLoginRequest({ ...valid, requestId: "" })).toBeNull();
    expect(readBrowserLoginRequest({ ...valid, browserId: 7 })).toBeNull();
    expect(readBrowserLoginRequest({ ...valid, url: undefined })).toBeNull();
  });
});
