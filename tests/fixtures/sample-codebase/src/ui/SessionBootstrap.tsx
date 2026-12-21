import { useEffect, useState, type ReactNode } from "react";

import {
  restoreUserSession,
  type SessionRestorationDependencies,
} from "../auth/session-restoration.js";
import type { AuthSession } from "../auth/types.js";

export interface SessionBootstrapProps {
  readonly dependencies: SessionRestorationDependencies;
  readonly children: (session: AuthSession | null) => ReactNode;
}

/** Restore persisted authentication before rendering the application shell. */
export function SessionBootstrap({ dependencies, children }: SessionBootstrapProps) {
  const [state, setState] = useState<
    | { readonly phase: "loading" }
    | { readonly phase: "ready"; readonly session: AuthSession | null }
  >({ phase: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    void restoreUserSession(dependencies).then((session) => {
      if (!controller.signal.aborted) setState({ phase: "ready", session });
    });
    return () => controller.abort();
  }, [dependencies]);

  if (state.phase === "loading") return <p aria-live="polite">Restoring session…</p>;
  return <>{children(state.session)}</>;
}
