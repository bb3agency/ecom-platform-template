"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  fetchPublicStoreConfigClient,
  type PublicStoreConfig,
} from "@/lib/storefront-settings";

type RefreshStoreConfig = () => Promise<PublicStoreConfig>;

const StoreConfigContext = createContext<PublicStoreConfig | null>(null);
const RefreshStoreConfigContext = createContext<RefreshStoreConfig | null>(null);

export function StoreConfigProvider({
  config: initialConfig,
  children,
}: {
  config: PublicStoreConfig;
  children: ReactNode;
}) {
  const [config, setConfig] = useState(initialConfig);

  useEffect(() => {
    setConfig(initialConfig);
  }, [initialConfig]);

  const mountedRef = useRef(true);
  const refreshStoreConfig = useCallback<RefreshStoreConfig>(async () => {
    const next = await fetchPublicStoreConfigClient();
    if (mountedRef.current && next.configAvailable) {
      setConfig(next);
    }
    return next;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshStoreConfig();

    const onFocus = () => {
      void refreshStoreConfig();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshStoreConfig]);

  return (
    <RefreshStoreConfigContext.Provider value={refreshStoreConfig}>
      <StoreConfigContext.Provider value={config}>{children}</StoreConfigContext.Provider>
    </RefreshStoreConfigContext.Provider>
  );
}

/** Runtime storefront settings from GET /store/config (preferred over build-time env flags). */
export function useStoreConfig(): PublicStoreConfig {
  const config = useContext(StoreConfigContext);
  if (!config) {
    throw new Error("useStoreConfig must be used within StoreConfigProvider");
  }
  return config;
}

/**
 * Re-reads GET /store/config now, for the moments when a stale value would mislead the customer
 * (checkout, just before paying). Resolves to what the server said; `configAvailable: false`
 * means it could not be reached and the current settings were kept.
 */
export function useRefreshStoreConfig(): RefreshStoreConfig {
  const refresh = useContext(RefreshStoreConfigContext);
  if (!refresh) {
    throw new Error("useRefreshStoreConfig must be used within StoreConfigProvider");
  }
  return refresh;
}
