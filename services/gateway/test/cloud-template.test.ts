import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudTextRequest } from "../src/cloudApi.js";

test("the default Graph version is a current one, not the version Meta is retiring", () => {
  const {url} = cloudTextRequest({ phoneNumberId: "123", to: "201000000000", text: "hi", accessToken: "t" });
  assert.match(url, /\/v2[6-9]\.\d\//);
});
