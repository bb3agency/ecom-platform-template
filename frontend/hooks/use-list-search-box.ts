"use client";

import { useCallback, useEffect, useState } from "react";

interface ListSearchBox {
  input: string;
  setInput: (input: string) => void;
  /** Search for what is in the box now. */
  submit: () => void;
}

/**
 * The text of a list's search box beside the `search` filter it feeds. Typing reaches the
 * filter after `delayMs` without a keystroke or when the admin turns to something else, or
 * only on `submit()` when no delay is given.
 * When the filter changes from outside (a link such as `?search=Asha`, Back) the box follows.
 */
export function useListSearchBox(search: string, onSearch: (search: string) => void, delayMs?: number): ListSearchBox {
  const [input, setInput] = useState(search);
  const [seen, setSeen] = useState(search);
  /** What this box sent last; its return must not undo letters typed since. */
  const [sent, setSent] = useState<string | null>(null);
  if (seen !== search) {
    setSeen(search);
    setSent(null);
    if (sent !== search) setInput(search);
  }

  const next = input.trim();
  const submit = useCallback(() => {
    if (next === search) return;
    setSent(next);
    onSearch(next);
  }, [next, search, onSearch]);

  useEffect(() => {
    if (delayMs === undefined || next === search) return;
    const id = window.setTimeout(submit, delayMs);
    // Whoever turns to something else has finished typing. This also puts the search into the
    // address before a clicked link starts: written later, it would call that navigation off.
    document.addEventListener("pointerdown", submit, true);
    document.addEventListener("focusout", submit, true);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("pointerdown", submit, true);
      document.removeEventListener("focusout", submit, true);
    };
  }, [delayMs, next, search, submit]);

  return { input, setInput, submit };
}
