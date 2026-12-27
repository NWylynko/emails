import assert from "node:assert/strict";
import { test } from "node:test";

test("throwaway: fails on purpose", () => assert.equal(1, 2));
