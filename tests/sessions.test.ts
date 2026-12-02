import { describe, expect, it } from "vitest";
import { classify, featureOf, type CcSession } from "../src/lib/sessions";

const base: CcSession = {
  id: "s", file: "", cwd: "/work/app", gitBranch: "", modifiedMs: 0, firstPrompt: "", summary: "", customTitle: "",
  lastRole: "assistant", lastText: "", lastStopReason: "end_turn", pendingTool: "", contextTokens: 0, outputTokensTotal: 0, model: "",
};
const NOW = 10_000_000;

describe("classify", () => {
  it("is working while recently written mid-turn", () => {
    expect(classify({ ...base, modifiedMs: NOW - 5_000, lastRole: "tool", lastStopReason: "tool_use" }, NOW)).toBe("working");
  });
  it("needs you when a tool call has waited without a result", () => {
    expect(classify({ ...base, modifiedMs: NOW - 120_000, pendingTool: "Bash", lastStopReason: "tool_use" }, NOW)).toBe("blocked");
  });
  it("is your turn after Claude finished", () => {
    expect(classify({ ...base, modifiedMs: NOW - 60_000 }, NOW)).toBe("reply");
    expect(classify({ ...base, modifiedMs: NOW - 2_000 }, NOW)).toBe("reply");
  });
  it("goes idle after a day", () => {
    expect(classify({ ...base, modifiedMs: NOW - 2 * 86_400_000 }, NOW)).toBe("idle");
  });
});

describe("featureOf", () => {
  it("groups by the 'Feature: task' prefix, else by folder", () => {
    expect(featureOf("Subscriptions V2: fix restore flow", "/x/app")).toBe("Subscriptions V2");
    expect(featureOf("fix the build", "/x/android-mono-repo")).toBe("android-mono-repo");
    expect(featureOf("http://example.com is down", "/x/app")).toBe("app");
  });
});

import { sessionTitle } from "../src/lib/sessions";
describe("sessionTitle", () => {
  it("shows hand-off sessions under the original title", () => {
    expect(sessionTitle({ ...base, firstPrompt: 'Hand-off brief from the previous session "Login: add screen":\n\nbrief' })).toBe("Login: add screen ↪ continued");
    expect(sessionTitle({ ...base, summary: "S", firstPrompt: "P" })).toBe("S");
  });
});

import { cleanPrompt } from "../src/lib/sessions";
describe("cleanPrompt", () => {
  it("pulls the real ask out of pasted briefs", () => {
    expect(cleanPrompt('Do exactly this brief. Aarsh typed in this thread: "install on the device connected via USB"')).toBe("install on the device connected via USB");
    expect(cleanPrompt('The user (Aarsh) asked: "Try it on the open emulator right now. Tap on the coffee card"')).toBe("Try it on the open emulator right now. Tap on the coffee card");
    expect(cleanPrompt("Do EXACTLY this brief and nothing else. Do not act on any user chat message itself. Fix the timer threshold in NotificationScheduler.")).toBe("Fix the timer threshold in NotificationScheduler.");
    expect(cleanPrompt("Google Play Store subscription")).toBe("Google Play Store subscription");
  });
});

import { cloudSessionId } from "../src/lib/cloudSessions";
describe("cloudSessionId", () => {
  it("reads ids from links and raw ids", () => {
    expect(cloudSessionId("https://claude.ai/code/session_01DkFDY8E1oPx6Q1DxTx6bfa")).toBe("session_01DkFDY8E1oPx6Q1DxTx6bfa");
    expect(cloudSessionId("  session_01AAAAAAAAAAAA ")).toBe("session_01AAAAAAAAAAAA");
    expect(cloudSessionId("hello")).toBeNull();
  });
});
