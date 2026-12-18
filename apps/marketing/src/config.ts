/**
 * Runtime configuration. Every value can be overridden at build time with a VITE_ variable.
 * Domain: omegavault.tech (founder, 2026-12-14). Hosts: site omegavault.tech · app app.omegavault.tech ·
 * docs docs.omegavault.tech · API api.omegavault.tech · relayer relay.omegavault.tech (see infra/domains.md).
 */
export const SITE_URL: string = (import.meta.env.VITE_SITE_URL as string | undefined) ?? 'https://omegavault.tech';
export const SITE_URL_IS_PLACEHOLDER = false;
/** Where "Open the app" goes. In local development the web app runs on :3200. */
export const APP_URL: string = (import.meta.env.VITE_APP_URL as string | undefined) ?? 'http://localhost:3200';
/** Public transparency API (services/api). Production: https://api.omegavault.tech/v1 (set by infra/vercel/deploy.sh); local dev runs on :3500. */
export const API_URL: string = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://127.0.0.1:3500/v1';
/** Public docs portal (apps/docs). */
export const DOCS_URL: string = (import.meta.env.VITE_DOCS_URL as string | undefined) ?? 'https://docs.omegavault.tech';
/** Official community channels. Anything else claiming to be Omega is not. */
export const TELEGRAM_URL = 'https://t.me/omegavault';
export const X_URL = 'https://x.com/OmegaVault_';
/** The public source repository. */
export const GITHUB_URL = 'https://github.com/OmegavaultRH/omega';
/** Disclosure channel and contact: the official Telegram unless set at build time. */
export const DISCLOSURE_CHANNEL: string | null = (import.meta.env.VITE_DISCLOSURE_CHANNEL as string | undefined) ?? TELEGRAM_URL;
export const CONTACT: string | null = (import.meta.env.VITE_CONTACT as string | undefined) ?? TELEGRAM_URL;
