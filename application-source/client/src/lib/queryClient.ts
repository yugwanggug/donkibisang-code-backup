import { QueryClient, QueryFunction } from "@tanstack/react-query";

const ADMIN_AUTH_QUERY_KEY = ["/api/auth/admin-me"] as const;
const ADMIN_USERS_PATH = "/api/admin/users";

function isSensitiveAdminMemberQuery(query: { queryKey: readonly unknown[] }) {
  const path = query.queryKey[0];
  return typeof path === "string" && (path === ADMIN_USERS_PATH || path.startsWith(`${ADMIN_USERS_PATH}/`));
}

export async function clearAdminSessionCache(options: { cancelAdminAuthQuery?: boolean } = {}) {
  const cancellations = [queryClient.cancelQueries({ predicate: isSensitiveAdminMemberQuery })];
  if (options.cancelAdminAuthQuery !== false) {
    cancellations.push(queryClient.cancelQueries({ queryKey: [...ADMIN_AUTH_QUERY_KEY], exact: true }));
  }
  await Promise.all(cancellations);
  queryClient.setQueryData(ADMIN_AUTH_QUERY_KEY, null);
  queryClient.removeQueries({ predicate: isSensitiveAdminMemberQuery });
}

function isAdminAuthPath(path: string) {
  return path === "/api/auth/admin-me";
}

function isAdminEndpoint(path: string) {
  return path === "/api/admin" || path.startsWith("/api/admin/");
}

function isAdminAuthInvalid(data: unknown) {
  const user = (data as { user?: { isAdmin?: boolean; isFrozen?: boolean } } | null)?.user;
  return !user?.isAdmin || !!user.isFrozen;
}

async function clearOnAdminAuthorizationFailure(path: string, status: number) {
  if ((status === 401 || status === 403) && (isAdminAuthPath(path) || isAdminEndpoint(path))) {
    await clearAdminSessionCache({ cancelAdminAuthQuery: !isAdminAuthPath(path) });
  }
}

async function throwIfResNotOk(res: Response, requestUrl?: string) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    const path = new URL(requestUrl || res.url || "", typeof window === "undefined" ? "http://localhost" : window.location.origin).pathname;
    await clearOnAdminAuthorizationFailure(path, res.status);
    if ((res.status === 401 || res.status === 403) && typeof window !== "undefined" && window.location.pathname.startsWith("/admin") && (isAdminAuthPath(path) || isAdminEndpoint(path))) {
      window.location.href = "/admin/login";
      throw new Error("세션이 만료되었습니다. 다시 로그인해주세요.");
    }
    throw new Error(`${res.status}: ${text}`);
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(url, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  });

  await throwIfResNotOk(res, url);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey, signal }) => {
    const path = queryKey.join("/") as string;
    const adminAuthPath = isAdminAuthPath(path);
    const adminEndpoint = isAdminEndpoint(path);
    const res = await fetch(path, {
      credentials: "include",
      signal,
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      if (adminAuthPath || adminEndpoint) {
        await clearOnAdminAuthorizationFailure(path, res.status);
      }
      return null;
    }

    await throwIfResNotOk(res, path);
    const data = await res.json();
    if (adminAuthPath && isAdminAuthInvalid(data)) {
      await clearAdminSessionCache({ cancelAdminAuthQuery: false });
      return null;
    }
    return data;
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
