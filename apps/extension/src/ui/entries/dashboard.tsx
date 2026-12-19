import { mount } from './mount.tsx';
import { ExtensionApp } from '../App.tsx';
mount(<ExtensionApp surface="dashboard" />);
// E2E builds only: load the privacy module so the proving self-test hook exists (the minifier drops this in releases).
if (typeof __OMEGA_BUILD__ !== 'undefined' && __OMEGA_BUILD__.e2e) void import('../privacy/setup.ts').then((m) => m.installProveSelfTest());
