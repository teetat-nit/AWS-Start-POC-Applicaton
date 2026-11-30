import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError, api, hasPermission, type Me, type Session } from '../lib/api';

const ME_KEY = ['auth', 'me'] as const;

/** Current user with permissions, or null when signed out. */
export function useCurrentUser() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async (): Promise<Me | null> => {
      try {
        return await api.me();
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) return null;
        throw err;
      }
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** `can('sales.orders.approve')` for showing or hiding UI. The backend still enforces every check. */
export function usePermissions() {
  const { data } = useCurrentUser();
  const permissions = data?.permissions ?? [];
  return { permissions, can: (permission: string) => hasPermission(permissions, permission) };
}

export function useAuthProviders() {
  return useQuery({ queryKey: ['auth', 'providers'], queryFn: api.providers, staleTime: Infinity });
}

/** Show the user immediately, then load the full profile (roles, groups). */
function onSignedIn(qc: QueryClient, session: Session): void {
  qc.setQueryData<Me>(ME_KEY, { ...session.user, permissions: session.permissions, roleIds: [], groupIds: [] });
  void qc.invalidateQueries({ queryKey: ME_KEY });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: api.login, onSuccess: (session) => onSignedIn(qc, session) });
}

export function useRegister() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: api.register, onSuccess: (session) => onSignedIn(qc, session) });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      qc.setQueryData(ME_KEY, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
    },
  });
}
