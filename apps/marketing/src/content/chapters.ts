export interface Chapter { id: string; no: string; title: string; href: string; kind: string; short: string }

/** The site's table of contents. Home chapters are anchors; the Lab, Proof and Trust also have full routes. */
export const CHAPTERS: Chapter[] = [
  { id: 'arrival', no: '001', title: 'Arrival', href: '/#arrival', kind: 'Home', short: 'Arrival' },
  { id: 'mechanics', no: '002', title: 'Protect · Privatize · Verify', href: '/#mechanics', kind: 'Five rooms', short: 'Mechanics' },
  { id: 'lab', no: '003', title: 'Privacy Lab', href: '/lab', kind: 'Sandbox', short: 'Lab' },
  { id: 'showroom', no: '004', title: 'Products', href: '/#showroom', kind: 'Showroom', short: 'Products' },
  { id: 'proof', no: '005', title: 'Proof Machine', href: '/proof', kind: '40 · 50 · 10', short: 'Proof' },
  { id: 'trust', no: '006', title: 'Trust & docs', href: '/trust', kind: 'Ledger', short: 'Trust' },
];
