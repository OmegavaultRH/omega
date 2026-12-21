/**
 * Maximum network fee for the built-in wallet, shown BEFORE approval (red team EXT-10). The worker fills gas and fees
 * from the network after approval, so the user approves a ceiling instead: the quoted gas × maxFeePerGas plus 20 %
 * headroom for the base fee moving in the seconds between quote and signing. On OP Stack chains (Base) the data fee the
 * protocol adds for posting the transaction to Ethereum is part of the ceiling. The same number is sent as
 * `maxFeeWei`; the worker refuses to sign anything above it.
 */
import { useCallback, useEffect, useState } from 'react';
import { send } from './client.ts';

export interface FeeCap {
  status: 'loading' | 'ok' | 'error';
  capWei?: bigint;
  /** OP Stack chains (Base): the data fee inside capWei (with the same 20 % headroom); 0 elsewhere. */
  dataFeeWei?: bigint;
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
    send<{ maxFeeWei: string; dataFeeWei?: string }>('wallet.feeQuote' as never, JSON.parse(key) as never)
      .then((q) => live && setSt({ status: 'ok', capWei: (BigInt(q.maxFeeWei) * 12n) / 10n, dataFeeWei: (BigInt(q.dataFeeWei ?? '0') * 12n) / 10n }))
      .catch((e: Error) => live && setSt({ status: 'error', error: e.message }));
    return () => {
      live = false;
    };
  }, [key, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...st, reload };
}
