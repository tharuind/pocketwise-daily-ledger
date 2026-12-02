import { useId, useMemo, useState, type ChangeEvent, type KeyboardEvent } from "react";

type NoteAutocompleteProps = {
  notes: string[];
  value: string;
  onChange: (value: string) => void;
};

function getSuggestions(notes: string[], query: string): string[] {
  const search = query.trim().toLocaleLowerCase();
  if (!search) return [];

  const seen = new Set<string>();
  return notes.filter((note) => {
    const normalized = note.trim().toLocaleLowerCase();
    if (!normalized || !normalized.includes(search) || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

export function NoteAutocomplete({ notes, value, onChange }: NoteAutocompleteProps) {
  const listboxId = useId();
  const [activeIndex, setActiveIndex] = useState(-1);
  const suggestions = useMemo(() => getSuggestions(notes, value), [notes, value]);

  const choose = (note: string) => {
    onChange(note);
    setActiveIndex(-1);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    setActiveIndex(-1);
    onChange(event.target.value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && suggestions.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % suggestions.length);
    } else if (event.key === "ArrowUp" && suggestions.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index <= 0 ? suggestions.length - 1 : index - 1));
    } else if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      const selected = suggestions[activeIndex];
      if (selected) choose(selected);
    } else if (event.key === "Escape") {
      setActiveIndex(-1);
    }
  };

  return (
    <div className="relative min-w-0 flex-1">
      <input
        aria-label="Note"
        aria-autocomplete="list"
        aria-expanded={suggestions.length > 0}
        aria-controls={listboxId}
        aria-activedescendant={activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined}
        role="combobox"
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder="Note"
        className="mb-2 ml-3 w-full bg-transparent text-xl text-foreground outline-none placeholder:text-foreground sm:text-2xl"
      />
      {suggestions.length > 0 && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Matching saved notes"
          className="absolute left-3 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-md border border-foreground/20 bg-drawer py-1 text-base shadow-2xl"
        >
          {suggestions.map((note, index) => (
            <button
              type="button"
              id={`${listboxId}-option-${index}`}
              key={note.toLocaleLowerCase()}
              role="option"
              aria-selected={index === activeIndex}
              className={`block w-full px-3 py-2 text-left ${index === activeIndex ? "bg-section" : "hover:bg-section"}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(note)}
            >
              {note}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
