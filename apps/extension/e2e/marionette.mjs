// Zero-dependency driver for real Firefox over Marionette (the protocol geckodriver speaks to Firefox). Used by
// e2e/firefox.mjs because Playwright cannot open moz-extension:// pages: its patched Firefox (Juggler) and stock
// Firefox over WebDriver BiDi both leave extension contexts out (Mozilla bug 1755014). Marionette (WebDriver classic)
// can install a temporary add-on, open extension pages, switch to the approval windows the extension opens, run
// scripts, click and type, and take screenshots.
// Wire format: `<byte length>:<JSON>`; commands `[0, id, name, params]`, replies `[1, id, error, result]`.
// Extension pages run in Firefox's privileged extension process; Marionette drives them only with
// MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1, set here for this throw-away test profile only (Marionette listens on 127.0.0.1).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIREFOX_BIN = process.env.OMEGA_FIREFOX_BIN ?? '/Applications/Firefox.app/Contents/MacOS/firefox';

function prefsJs(prefs) {
  return Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n';
}

/** Start Firefox headless with a fresh throw-away profile and Marionette on `port`. */
export async function launchFirefox({ port, prefs = {}, headless = true, width = 1280, height = 900 }) {
  const profile = mkdtempSync(join(tmpdir(), 'omega-ff-'));
  writeFileSync(
    join(profile, 'user.js'),
    prefsJs({
      'marionette.port': port,
      'browser.shell.checkDefaultBrowser': false,
      'browser.startup.homepage_override.mstone': 'ignore',
      'browser.startup.page': 0,
      'datareporting.policy.dataSubmissionEnabled': false,
      'toolkit.telemetry.reportingpolicy.firstRun': false,
      'browser.aboutwelcome.enabled': false,
      'app.update.disabledForTesting': true,
      'extensions.update.enabled': false,
      'browser.sessionstore.resume_from_crash': false,
      'dom.disable_open_during_load': false,
      ...prefs,
    }),
  );
  const args = ['--marionette', '--no-remote', '--profile', profile, `--width=${width}`, `--height=${height}`, ...(headless ? ['--headless'] : []), 'about:blank'];
  const proc = spawn(FIREFOX_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: '1', MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-8000)));
  const exited = new Promise((r) => proc.on('exit', r));
  const end = Date.now() + 30_000;
  let m;
  for (;;) {
    try {
      m = await Marionette.connect(port);
      break;
    } catch (e) {
      if (proc.exitCode !== null || Date.now() > end) throw new Error(`Firefox/Marionette did not start: ${e.message}\n${stderr.slice(-1500)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const caps = await m.cmd('WebDriver:NewSession', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
  m.version = caps.capabilities?.browserVersion;
  m.close = async () => {
    await m.cmd('Marionette:Quit', { flags: ['eForceQuit'] }).catch(() => undefined);
    m.sock.destroy();
    const t = setTimeout(() => proc.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(t);
    rmSync(profile, { recursive: true, force: true });
  };
  m.stderr = () => stderr;
  return m;
}

export class Marionette {
  static connect(port) {
    return new Promise((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port });
      const m = new Marionette(sock);
      sock.once('error', reject);
      m._hello = resolve.bind(null, m);
    });
  }

  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    sock.on('data', (d) => this._data(d));
    sock.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('Marionette connection closed'));
      this.pending.clear();
    });
  }

  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const colon = this.buf.indexOf(0x3a);
      if (colon < 0) return;
      const len = Number(this.buf.subarray(0, colon).toString());
      if (this.buf.length < colon + 1 + len) return;
      const msg = JSON.parse(this.buf.subarray(colon + 1, colon + 1 + len).toString('utf8'));
      this.buf = this.buf.subarray(colon + 1 + len);
      if (!Array.isArray(msg)) {
        this._hello?.();
        this._hello = undefined;
        continue;
      }
      const [, id, error, result] = msg;
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      if (error) p.reject(Object.assign(new Error(`${p.name}: ${error.error}: ${error.message}`), { wd: error.error }));
      else p.resolve(result);
    }
  }

  cmd(name, params = {}) {
    const id = this.nextId++;
    const body = Buffer.from(JSON.stringify([0, id, name, params]), 'utf8');
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, name });
      this.sock.write(`${body.length}:`);
      this.sock.write(body);
    });
  }

  // ---- convenience
  async installTemporaryAddon(path) {
    const r = await this.cmd('Addon:Install', { path, temporary: true });
    return r?.value ?? r;
  }
  async go(url) {
    await this.cmd('WebDriver:Navigate', { url });
  }
  async url() {
    return (await this.cmd('WebDriver:GetCurrentURL')).value;
  }
  /** Run `fn(...args)` in the page; `fn` may return a promise. Page globals (chrome.*) via window.wrappedJSObject. */
  async eval(fn, ...args) {
    const script = `const done = arguments[arguments.length - 1]; const w = window.wrappedJSObject ?? window;
      Promise.resolve().then(() => (${fn.toString()})(w, ...Array.from(arguments).slice(0, -1)))
        .then((v) => done({ ok: true, v: v === undefined ? null : JSON.parse(JSON.stringify(v)) }), (e) => done({ ok: false, e: String(e && e.message || e) }));`;
    const r = (await this.cmd('WebDriver:ExecuteAsyncScript', { script, args, scriptTimeout: 120_000 })).value;
    if (!r?.ok) throw new Error(`page script failed: ${r?.e}`);
    return r.v;
  }
  async waitFor(fn, { timeout = 15_000, interval = 100, what = 'condition' } = {}, ...args) {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
      try {
        last = await this.eval(fn, ...args);
        if (last) return last;
      } catch (e) {
        last = e.message;
      }
      if (Date.now() > end) throw new Error(`timed out waiting for ${what} (${typeof last === 'string' ? last.slice(0, 160) : JSON.stringify(last)})`);
      await new Promise((r) => setTimeout(r, interval));
    }
  }
  async find(css, { timeout = 15_000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      try {
        const r = await this.cmd('WebDriver:FindElement', { using: 'css selector', value: css });
        return r.value ?? r;
      } catch (e) {
        if (Date.now() > end) throw new Error(`element not found: ${css}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  async findAll(css) {
    const r = await this.cmd('WebDriver:FindElements', { using: 'css selector', value: css });
    return r.value ?? r;
  }
  elId(el) {
    return el['element-6066-11e4-a52f-4f8a8ad2d8d3'] ?? el.ELEMENT ?? Object.values(el)[0];
  }
  async click(css, opts) {
    const el = await this.find(css, opts);
    await this.waitFor((w, sel) => { const e = w.document.querySelector(sel); return !!e && !e.disabled && e.getAttribute('aria-disabled') !== 'true'; }, { what: `${css} enabled`, ...(opts ?? {}) }, css);
    await this.cmd('WebDriver:ElementClick', { id: this.elId(el) });
  }
  async type(css, text, opts) {
    const el = await this.find(css, opts);
    await this.cmd('WebDriver:ElementClear', { id: this.elId(el) }).catch(() => undefined);
    await this.cmd('WebDriver:ElementSendKeys', { id: this.elId(el), text });
  }
  async text(css = 'body') {
    const el = await this.find(css);
    return (await this.cmd('WebDriver:GetElementText', { id: this.elId(el) })).value;
  }
  async screenshot() {
    return Buffer.from((await this.cmd('WebDriver:TakeScreenshot', { full: false, hash: false })).value, 'base64');
  }
  async handles() {
    const r = await this.cmd('WebDriver:GetWindowHandles');
    return r.value ?? r;
  }
  async current() {
    return (await this.cmd('WebDriver:GetWindowHandle')).value;
  }
  async switchTo(handle) {
    await this.cmd('WebDriver:SwitchToWindow', { handle, focus: true });
  }
  async newTab() {
    const r = await this.cmd('WebDriver:NewWindow', { type: 'tab', focus: true });
    const h = (r.value ?? r).handle;
    await this.switchTo(h);
    return h;
  }
  async closeWindow() {
    await this.cmd('WebDriver:CloseWindow');
  }
  async setWindowRect(rect) {
    await this.cmd('WebDriver:SetWindowRect', rect).catch(() => undefined);
  }
  /**
   * Click "Allow" on Firefox's own extension permission prompt (the doorhanger permissions.request opens), from the
   * browser chrome. This is the user's click; nothing is granted behind the browser's back. Returns the prompt text.
   */
  async acceptPermissionPrompt({ timeout = 15_000 } = {}) {
    await this.cmd('Marionette:SetContext', { value: 'chrome' });
    try {
      const text = await this.waitFor((w) => {
        const n = w.document.getElementById('addon-webext-permissions-notification');
        if (!n || n.hidden || n.closest('panel')?.state !== 'open') return null;
        const t = n.textContent.replace(/\s+/g, ' ').trim();
        n.button.click();
        return t || 'prompt';
      }, { timeout, what: 'Firefox permission prompt' });
      return text;
    } finally {
      await this.cmd('Marionette:SetContext', { value: 'content' });
    }
  }

  /** Wait for a window handle not in `before`, switch to it and return it. */
  async waitForNewWindow(before, { timeout = 20_000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const now = await this.handles();
      const fresh = now.find((h) => !before.includes(h));
      if (fresh) {
        await this.switchTo(fresh);
        return fresh;
      }
      if (Date.now() > end) throw new Error('no new window opened');
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}
