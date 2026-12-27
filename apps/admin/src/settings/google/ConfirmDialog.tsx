import { useEffect, useId, useRef, type ReactNode } from "react";

/** Asks before doing something. Escape and Cancel both leave everything as it was. */
export function ConfirmDialog({ title, confirm, busyLabel, busy, onConfirm, onCancel, children }: {
  title: string;
  confirm: string;
  busyLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog
      aria-describedby={`${id}-body`}
      aria-labelledby={id}
      className="google-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      ref={dialog}
    >
      <h3 id={id}>{title}</h3>
      <div className="google-dialog-body" id={`${id}-body`}>{children}</div>
      <div className="google-buttons">
        <button className="home-primary" disabled={busy} onClick={onConfirm} type="button">{busy ? busyLabel : confirm}</button>
        <button className="home-secondary" disabled={busy} onClick={onCancel} type="button">Cancel</button>
      </div>
    </dialog>
  );
}
