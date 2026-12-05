'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from './api';

/** Load one API resource; `reload` fetches it again without clearing what is on screen. */
export function useLoad<T>(path: string | null): { data: T | undefined; error: string | undefined; loading: boolean; reload: () => Promise<void>; setData: (next: T) => void } {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(path !== null);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (path === null) return;
    const request = ++latest.current;
    setLoading(true);
    try {
      const next = await api<T>(path);
      // A slower, older answer must not overwrite a newer one.
      if (request === latest.current) {
        setData(next);
        setError(undefined);
      }
    } catch (err) {
      if (request === latest.current) setError(errorText(err));
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}
