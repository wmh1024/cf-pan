import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, onUnauthorized, tokenStore } from "@/lib/api";
import type { PublicInfo, User } from "@/lib/types";

interface AuthState {
  info: PublicInfo | undefined;
  user: User | null;
  loading: boolean;
  isAdmin: boolean;
  /** Store the token returned by login/setup and load the user. */
  signIn: (token: string, user: User) => void;
  signOut: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export const infoKey = ["public", "info"] as const;
const meKey = ["auth", "me"] as const;

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const navigate = useNavigate();

  const info = useQuery({ queryKey: infoKey, queryFn: api.info, staleTime: Infinity });
  const me = useQuery({
    queryKey: meKey,
    queryFn: async () => {
      try {
        return (await api.auth.me()).user;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    enabled: info.data?.initialized === true,
    staleTime: Infinity,
  });

  const signIn = useCallback(
    (token: string, user: User) => {
      tokenStore.set(token);
      qc.setQueryData(meKey, user);
      void qc.invalidateQueries({ queryKey: infoKey });
    },
    [qc],
  );

  const signOut = useCallback(() => {
    tokenStore.clear();
    qc.clear();
    navigate("/login");
  }, [qc, navigate]);

  useEffect(() => {
    onUnauthorized(() => {
      tokenStore.clear();
      qc.setQueryData(meKey, null);
      void qc.invalidateQueries({ queryKey: meKey });
      navigate("/login");
    });
    return () => onUnauthorized(null);
  }, [qc, navigate]);

  const user = me.data ?? null;
  const value = useMemo<AuthState>(
    () => ({
      info: info.data,
      user,
      loading: info.isPending || (info.data?.initialized === true && me.isPending),
      isAdmin: user?.role === "admin",
      signIn,
      signOut,
    }),
    [info.data, info.isPending, me.isPending, user, signIn, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
