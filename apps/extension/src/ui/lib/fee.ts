/**
 * Maximum network fee for the built-in wallet, shown BEFORE approval (red team EXT-10). The worker fills gas and fees
 * from the network after approval, so the user approves a ceiling instead: the quoted gas × maxFeePerGas plus 20 %
 * headroom for the base fee moving in the seconds between quote and signing. The same number is sent as
 * `maxFeeWei`; the worker refuses to sign anything above it.
 */
import { useCallback, useEffect, useState } from 'react';
import { send } from './client.ts';

export interface FeeCap {
  status: 'loading' | 'ok' | 'error';
  capWei?: bigint;
  error?: string;
  reload: () => void;
}

export function useFeeCap(query: { jobId: string } | { requestId: string } | null): FeeCap {
  const [n, setN] = useState(0);
  const [st, setSt] = useState<Omit<FeeCap, 'reload'>>({ status: 'loading' });
  const key = query ? JSON.stringify(query) : null;
  useEffect(() => {
    if (!key) return;
    let live = true;
    setSt({ status: 'loading' });
    send<{ maxFeeWei: string }>('wallet.feeQuote' as never, JSON.parse(key) as never)
      .then((q) => live && setSt({ status: 'ok', capWei: (BigInt(q.maxFeeWei) * 12n) / 10n }))
      .catch((e: Error) => live && setSt({ status: 'error', error: e.message }));
    return () => {
      live = false;
    };
  }, [key, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...st, reload };
}
