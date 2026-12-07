import { describe, expect, it } from "vitest";
import { appCommit, appVersion, appVersionLine } from "./version";

describe("appVersionLine", () => {
  it("joins version and commit from the build constants", () => {
    expect(appVersionLine()).toBe("aidevbridge 0.0.0-test (test)");
  });
});

describe("appVersion/appCommit", () => {
  it("return the build constants one by one", () => {
    expect(appVersion()).toBe("0.0.0-test");
    expect(appCommit()).toBe("test");
  });
});
