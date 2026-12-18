import { useEffect } from 'react';
import { navigate } from '../lib/router.ts';

/** /privacy moved into Help (owner decision 2026-12-17): old links open the Privacy guide. */
export default function PrivacyMoved() {
  useEffect(() => navigate('/help/privacy', { replace: true }), []);
  return null;
}
