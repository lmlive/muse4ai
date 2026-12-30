import { describe, expect, it } from "vitest";
import { publicMuseText, readMuseChoices, readPendingWidgets } from "../src/shared/museChoices";
import { normaliseHistory } from "../src/shared/gateway/events";
import { HistoryResult } from "../src/shared/gateway/bridge";
import { autonomousFollowup } from "../src/shared/employee/tasks";
const widget = { kind: "option", widget_id: "widget-private", data: { options: ["Gentle spin", "Camera push-in", "Still image"] } };
const approvalWidget = { kind: "approval", widget_id: "w-secret-99", data: { title: "Allow Google Drive upload", action_token: "tok_secret" } };
describe("H53-04 verified Muse choices", () => {
 it("normalises the measured history payload and carries labels across the validated bridge without Muse ids", () => {
  const history = normaliseHistory({ result: { chat_events: [{ event_name: "message.user", display_text: "animate" }, { event_name: "message.assistant", display_text: "Pick one", display_text_ready: true, payload: { status: "completed", widgets: [widget, approvalWidget] } }] } });
  const parsed = HistoryResult.parse({ status: 200, history, reset: null });
  expect(parsed.history!.turns[0].choices).toEqual([{ options: widget.data.options }]);
  expect(parsed.history!.turns[0].pendingWidgets).toEqual([{ kind: "approval", title: "Allow Google Drive upload", count: 1 }]);
  expect(JSON.stringify(parsed.history!.turns[0].choices)).not.toContain("widget-private");
  expect(JSON.stringify(parsed.history!.turns[0].pendingWidgets)).not.toContain("w-secret-99");
  expect(JSON.stringify(parsed.history!.turns[0].pendingWidgets)).not.toContain("tok_secret");
 });
 it("does not invent choices from prose; rejects unsupported or oversized widgets", () => {
  expect(readMuseChoices("choose A or B?")).toEqual([]);
  expect(readMuseChoices([{ ...widget, kind: "code" }, { kind: "option", data: { options: [null] } }, { kind: "option", data: { options: ["a".repeat(2001)] } }])).toEqual([]);
  expect(readPendingWidgets([widget, { kind: "bad kind with spaces" }, { kind: "permission_request", data: { label: "Connector\nAccess" } }, { kind: "permission_request", data: { label: "Connector Access" } }])).toEqual([{ kind: "permission_request", title: "Connector Access", count: 2 }]);
  expect(publicMuseText("Pick one\n[[hatch_widget:widget-private]]")).toBe("Pick one");
 });
 it("H53-05 sends a scoped decision request, never assumes the first choice; off, budget, pending widgets and lost conversation stop", () => {
  const q = { enabled: true, count: 0, request: "A gentle animation", choices: [{ options: widget.data.options }], sameConversation: true };
  expect(autonomousFollowup(q)).toContain(q.request);
  expect(autonomousFollowup(q)).toContain(JSON.stringify(widget.data.options));
  expect(autonomousFollowup({ ...q, enabled: false })).toBeNull();
  expect(autonomousFollowup({ ...q, count: 6 })).toBeNull();
  expect(autonomousFollowup({ ...q, sameConversation: false })).toBeNull();
  expect(autonomousFollowup({ ...q, choices: [] })).toBeNull();
  expect(autonomousFollowup({ ...q, pendingWidgets: [{ kind: "approval", title: "Confirm", count: 1 }] })).toBeNull();
 });
});
