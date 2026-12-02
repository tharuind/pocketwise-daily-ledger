import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { defaultState } from "@/lib/monefy-store";
import { AccountSelector } from "./AccountSelector";

describe("AccountSelector", () => {
  it("opens a styled account list and selects an account", () => {
    const accounts = defaultState().accounts;
    const onSelect = vi.fn();

    render(
      <div className="relative h-32 w-64">
        <AccountSelector
          accounts={accounts}
          selectedId={accounts[0]!.id}
          currency="LKR"
          onSelect={onSelect}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Choose account" }));

    const accountList = screen.getByRole("listbox", { name: "Accounts" });
    expect(accountList).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(accounts.length);

    fireEvent.click(screen.getByRole("option", { name: /Payment card LKR/ }));

    expect(onSelect).toHaveBeenCalledWith(accounts[1]!.id);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
