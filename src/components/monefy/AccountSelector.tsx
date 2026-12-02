import { useId, useRef, useState, type KeyboardEvent } from "react";

import type { Account } from "@/lib/monefy-store";
import { Icon } from "./icons";

type AccountSelectorProps = {
  accounts: Account[];
  selectedId: string;
  currency: string;
  onSelect: (accountId: string) => void;
};

export function AccountSelector({
  accounts,
  selectedId,
  currency,
  onSelect,
}: AccountSelectorProps) {
  const [open, setOpen] = useState(false);
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedAccount = accounts.find((account) => account.id === selectedId);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && open) {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div
      className="relative flex h-full w-full items-center justify-center"
      onKeyDown={handleKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label="Choose account"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        onClick={() => setOpen((isOpen) => !isOpen)}
        className="absolute inset-0 flex h-full w-full flex-col items-center justify-center px-1"
      >
        <Icon
          name={selectedAccount?.icon ?? "banknote"}
          color="currentColor"
          size={40}
          strokeWidth={1.5}
        />
        <span className="mt-1 max-w-full truncate text-lg">
          {selectedAccount?.name ?? "Account"}
        </span>
        <span className="text-sm">{currency}</span>
      </button>
      {open && (
        <>
          <button
            type="button"
            aria-label="Close account list"
            className="fixed inset-0 z-20 cursor-default bg-black/30"
            onClick={() => setOpen(false)}
          />
          <div
            id={listboxId}
            role="listbox"
            aria-label="Accounts"
            className="absolute left-0 top-0 z-30 max-h-[70dvh] min-w-48 w-[min(50vw,23rem)] overflow-y-auto rounded-sm bg-[oklch(0.73_0.1_152)] text-white shadow-2xl"
          >
            {accounts.map((account) => (
              <button
                key={account.id}
                type="button"
                role="option"
                aria-selected={account.id === selectedId}
                onClick={() => {
                  onSelect(account.id);
                  setOpen(false);
                }}
                className={`flex min-h-16 w-full items-center gap-3 px-3 py-2 text-left hover:bg-black/10 ${account.id === selectedId ? "bg-black/10" : ""}`}
              >
                <Icon name={account.icon} color="currentColor" size={38} strokeWidth={1.5} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-lg leading-tight">{account.name}</span>
                  <span className="block text-sm opacity-80">{currency}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
