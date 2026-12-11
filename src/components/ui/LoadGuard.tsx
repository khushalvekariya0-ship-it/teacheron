"use client";

import * as React from "react";
import { toast } from "./Toast";

interface Props {
  children: React.ReactNode;
  /** Whether the part is open; each new opening tries again. */
  open: boolean;
  /** Closes the part when its code can't be fetched. */
  onFail: () => void;
  /** The message's title, e.g. "Couldn't open search." */
  title: string;
  description?: string;
}

interface State {
  error: unknown;
  open: boolean;
}

/** Turbopack's name for a file that couldn't be fetched. The failure is kept until the page reloads. */
const isLoadError = (error: unknown) => error instanceof Error && error.name === "ChunkLoadError";

/**
 * Guards a part that loads the first time it opens (next/dynamic). If its code can't be fetched (the visitor
 * is offline, or a new release replaced the file), it closes and a message offers a reload, rather than
 * the error screen replacing the page. Other errors go up to the error screen as before.
 */
export class LoadGuard extends React.Component<Props, State> {
  state: State = { error: null, open: this.props.open };

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.open === state.open) return null;
    return props.open ? { open: true, error: null } : { open: false };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error };
  }

  componentDidCatch(error: unknown) {
    if (!isLoadError(error)) return;
    toast.error(this.props.title, {
      description: this.props.description ?? "Check your connection, then reload the page.",
      action: { label: "Reload", onClick: () => window.location.reload() },
    });
    this.props.onFail();
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (isLoadError(error)) return null;
    throw error;
  }
}
