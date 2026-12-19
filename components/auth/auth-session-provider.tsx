"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { usePathname } from "@/i18n/navigation";

export type SessionUser = {
  email: string;
  name: string;
};

type AuthSessionValue = {
  user: SessionUser | null | undefined;
};

const AuthSessionContext = createContext<AuthSessionValue>({
  user: undefined,
});

export function AuthSessionProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const response = await fetch("/api/auth/get-session", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok) {
          if (!cancelled) setUser(null);
          return;
        }
        const data = (await response.json()) as {
          user?: { email?: string; name?: string } | null;
        } | null;
        const next = data?.user;
        if (!cancelled) {
          setUser(
            next?.email
              ? { email: next.email, name: next.name ?? "" }
              : null,
          );
        }
      } catch {
        if (!cancelled) setUser(null);
      }
    }

    void load();

    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [pathname]);

  const value = useMemo(() => ({ user }), [user]);

  return (
    <AuthSessionContext.Provider value={value}>
      {children}
    </AuthSessionContext.Provider>
  );
}

export function useAuthUser() {
  return useContext(AuthSessionContext).user;
}
