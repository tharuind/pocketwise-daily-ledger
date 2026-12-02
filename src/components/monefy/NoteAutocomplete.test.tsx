import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { NoteAutocomplete } from "./NoteAutocomplete";

describe("NoteAutocomplete", () => {
  it("suggests saved notes containing the typed text regardless of case", () => {
    render(
      <NoteAutocomplete notes={["Bus fare", "BUN bakery", "Rent"]} value="b" onChange={vi.fn()} />,
    );

    expect(screen.getByRole("option", { name: "Bus fare" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "BUN bakery" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Rent" })).not.toBeInTheDocument();
  });

  it("narrows suggestions as more letters are typed", () => {
    const onChange = vi.fn();
    render(
      <NoteAutocomplete
        notes={["Bus fare", "BUN bakery", "Lunch"]}
        value="bun"
        onChange={onChange}
      />,
    );

    expect(screen.getByRole("option", { name: "BUN bakery" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Bus fare" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "BUN bakery" }));
    expect(onChange).toHaveBeenCalledWith("BUN bakery");
  });

  it("does not show suggestions for an empty query and deduplicates notes ignoring case", () => {
    const { rerender } = render(
      <NoteAutocomplete notes={["Bus fare", "bus FARE", ""]} value="" onChange={vi.fn()} />,
    );

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    rerender(
      <NoteAutocomplete notes={["Bus fare", "bus FARE", ""]} value="b" onChange={vi.fn()} />,
    );

    expect(screen.getAllByRole("option")).toHaveLength(1);
  });
});
