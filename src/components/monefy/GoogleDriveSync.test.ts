import { describe, expect, it } from "vitest";

import { defaultState, type State } from "@/lib/monefy-store";
import { makeBackup, parseBackup, restoreWithLocalPasscode } from "./GoogleDriveSync";

describe("Google Drive backup compatibility", () => {
  it("exports and restores full ledger state while leaving the passcode on this device", () => {
    const state = defaultState();
    state.settings.passcode = "2468";
    state.records.push({ id: "drive-record", type: "expense", amount: 18, categoryId: state.categories[0]!.id, accountId: state.accounts[0]!.id, date: "2026-01-01T00:00:00.000Z", note: "backup note" });
    (state as State & { futureField?: string }).futureField = "preserved";

    const backup = makeBackup(state);
    expect(backup.state.settings.passcode).toBe("");
    const downloaded = parseBackup(JSON.parse(JSON.stringify(backup)) as unknown);
    expect(downloaded.records[0]?.note).toBe("backup note");
    expect((downloaded as State & { futureField?: string }).futureField).toBe("preserved");
    expect(restoreWithLocalPasscode(downloaded, "2468").settings.passcode).toBe("2468");
  });

  it("continues to reject files outside the existing backup format", () => {
    expect(() => parseBackup({ schemaVersion: 99, state: defaultState() })).toThrow("valid Pocketwise backup");
  });
});
