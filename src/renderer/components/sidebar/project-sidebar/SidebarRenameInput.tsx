import { useEffect, useRef, useState } from 'react';

export interface SidebarRenameInputProps {
  name: string;
  /** The row's own text style, so the name does not move as it turns into a field. */
  textClass: string;
  onRename: (name: string) => void;
  onCancel: () => void;
}

/** The field a group, project or board name turns into when it is renamed in place. */
export function SidebarRenameInput({ name, textClass, onRename, onCancel }: SidebarRenameInputProps) {
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const submit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== name) onRename(trimmed);
    else onCancel();
  };

  return (
    <input
      ref={inputRef}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={submit}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        // The key that ends an IME composition is the composition's.
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') submit();
        if (event.key === 'Escape') onCancel();
      }}
      className={`flex-1 min-w-0 bg-transparent border-b border-accent text-fg outline-none px-0.5 ${textClass}`}
    />
  );
}
