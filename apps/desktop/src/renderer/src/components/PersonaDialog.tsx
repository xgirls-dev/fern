import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PencilSimpleIcon as Pencil } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { TrashIcon as Trash2 } from "@phosphor-icons/react/dist/csr/Trash";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import {
  deleteCustomPersona,
  isPersonaSlugTaken,
  loadChatPersonas,
  normalizePersonaSlug,
  saveCustomPersona,
  type ChatPersona,
} from "../lib/chatPersonas";
import { Button, ErrorMessage, IconButton, InlineConfirmation, Input, Textarea } from "./ui/controls";
import "./ShortcutSheet.css";

interface PersonaDialogProps {
  onApply: (persona: ChatPersona) => void;
  onChange?: () => void;
  onClose: () => void;
}

export function PersonaDialog({ onApply, onChange, onClose }: PersonaDialogProps) {
  const [personas, setPersonas] = useState<ChatPersona[]>(() => loadChatPersonas());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameInputRef.current?.focus();
    return () => {
      previousFocus?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const effectiveSlug = normalizePersonaSlug(slug.trim() || name.trim());
  const slugConflict = (name.trim().length > 0 || slug.trim().length > 0) && isPersonaSlugTaken(effectiveSlug, editingId ?? undefined);
  const canCreate = name.trim().length > 0 && systemPrompt.trim().length > 0 && !slugConflict;

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setSlug("");
    setDescription("");
    setSystemPrompt("");
    setFormError(null);
  };

  const startEditing = (persona: ChatPersona) => {
    setEditingId(persona.builtIn ? null : persona.id);
    setName(persona.builtIn ? `${persona.name} (Copy)` : persona.name);
    setSlug(persona.builtIn ? `${persona.slug}-custom` : persona.slug);
    setDescription(persona.description);
    setSystemPrompt(persona.systemPrompt);
    setFormError(null);
    requestAnimationFrame(() => nameInputRef.current?.focus());
  };

  const handleCreate = (applyImmediately: boolean) => {
    if (!canCreate) {
      if (slugConflict) {
        setFormError(`Slash slug "/persona:${effectiveSlug}" is already in use. Choose a unique slug.`);
      }
      return;
    }
    try {
      const next = saveCustomPersona(
        {
          name: name.trim(),
          slug: effectiveSlug,
          description: description.trim() || "Custom persona",
          systemPrompt: systemPrompt.trim(),
        },
        editingId ?? undefined,
      );
      setPersonas(next);
      onChange?.();
      const saved = editingId
        ? next.find((p) => p.id === editingId) ?? next[next.length - 1]
        : next[next.length - 1];
      resetForm();
      if (applyImmediately && saved) {
        onApply(saved);
        onClose();
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not save persona.");
    }
  };

  return createPortal(
    <div
      className="shortcut-sheet-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="shortcut-sheet persona-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="persona-dialog-title"
      >
        <div className="shortcut-sheet-header">
          <div>
            <h2 id="persona-dialog-title" className="project-settings-title">Chat Personas</h2>
            <p className="shortcut-sheet-subtitle">
              Apply a built-in persona or save your own reusable <code>/persona:slug</code> prompts.
            </p>
          </div>
          <IconButton aria-label="Close personas" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </IconButton>
        </div>

        <div className="persona-list" role="list" aria-label="Available personas">
          {personas.map((persona) => (
            <div key={persona.id} className="persona-row" role="listitem">
              <div className="persona-row-copy">
                <div className="persona-row-title">
                  <strong>{persona.name}</strong>
                  <span className="persona-slug">/persona:{persona.slug}</span>
                </div>
                <span className="persona-row-desc">{persona.description}</span>
              </div>
              <div className="persona-row-actions">
                {deletingId === persona.id ? (
                  <InlineConfirmation
                    confirmLabel="Delete"
                    label={`Confirm deleting persona ${persona.name}`}
                    onCancel={() => setDeletingId(null)}
                    onConfirm={() => {
                      if (editingId === persona.id) resetForm();
                      setDeletingId(null);
                      setPersonas(deleteCustomPersona(persona.id));
                      onChange?.();
                    }}
                  >
                    Delete {persona.name}?
                  </InlineConfirmation>
                ) : (
                  <>
                    <Button
                      variant="secondary"
                      className="ui-button--sm"
                      onClick={() => {
                        onApply(persona);
                        onClose();
                      }}
                    >
                      Apply
                    </Button>
                    <IconButton
                      aria-label={persona.builtIn ? `Duplicate and customize ${persona.name}` : `Edit persona ${persona.name}`}
                      title={persona.builtIn ? "Inspect & customize copy" : "Edit persona"}
                      onClick={() => startEditing(persona)}
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </IconButton>
                    {!persona.builtIn && (
                      <IconButton
                        aria-label={`Delete persona ${persona.name}`}
                        onClick={() => setDeletingId(persona.id)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </IconButton>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>

        <form
          className="persona-form"
          onSubmit={(event) => {
            event.preventDefault();
            handleCreate(true);
          }}
        >
          <div className="persona-row-title">
            <h3 className="persona-form-heading">
              {editingId ? "Edit custom persona" : "New custom persona"}
            </h3>
            {editingId && (
              <Button type="button" variant="ghost" className="ui-button--sm" onClick={resetForm}>
                Cancel edit
              </Button>
            )}
          </div>
          <div className="persona-form-row">
            <div className="field">
              <label htmlFor="persona-name">Name</label>
              <Input
                ref={nameInputRef}
                id="persona-name"
                placeholder="e.g. Rust Reviewer"
                value={name}
                maxLength={48}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setFormError(null);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="persona-slug">Slash slug</label>
              <Input
                id="persona-slug"
                placeholder="e.g. rust"
                value={slug}
                maxLength={32}
                onChange={(event) => {
                  setSlug(event.currentTarget.value);
                  setFormError(null);
                }}
              />
            </div>
          </div>
          {(slugConflict || formError) && (
            <ErrorMessage>
              {formError ?? `Slash slug "/persona:${effectiveSlug}" is already in use. Choose a unique slug.`}
            </ErrorMessage>
          )}
          <div className="field">
            <label htmlFor="persona-desc">Short description</label>
            <Input
              id="persona-desc"
              placeholder="Lifetimes, zero-copy patterns, idiomatic Rust review"
              value={description}
              maxLength={100}
              onChange={(event) => setDescription(event.currentTarget.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="persona-prompt">System prompt</label>
            <Textarea
              id="persona-prompt"
              rows={3}
              maxLength={10_000}
              placeholder="Instructions injected as this chat's system prompt…"
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.currentTarget.value)}
            />
          </div>
          <div className="project-settings-actions">
            <Button
              type="button"
              variant="secondary"
              disabled={!canCreate}
              onClick={() => handleCreate(false)}
            >
              {editingId ? "Update persona" : "Save persona"}
            </Button>
            <Button type="submit" variant="primary" disabled={!canCreate}>
              {editingId ? "Update & apply" : "Save & apply"}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
